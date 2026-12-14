// 月预算护栏与熔断：结合 usage 统计与官方参考价/渠道报价，支持预警自动降级模型、硬阈值暂停后台任务与可选阻断聊天。
import { dataDir, readJson, writeJson } from './store.js'
import { beijingDayKey } from './offpeak.js'

export const BUDGET_PAUSED = 'AURABOT_BUDGET_PAUSED'
export const isBudgetPaused = (error) => error?.code === BUDGET_PAUSED

const FALLBACK_RATES = { EUR: 1, CNY: 7.3388, USD: 1.0990 }
const CURRENCY_ALIASES = { 元: 'CNY', RMB: 'CNY', CNY: 'CNY', 人民币: 'CNY', USD: 'USD', 美元: 'USD', EUR: 'EUR', 欧元: 'EUR' }

/** 按窗口生成周期标识：自然月按北京时间 YYYY-MM，滚动 30 天按当日 YYYY-MM-DD（每天至多提醒一次）。 */
export function periodKeyOf(window, now = Date.now()) {
  const day = beijingDayKey(now)
  return window === 'rolling30' ? day : day.slice(0, 7)
}

function currencyCodeOf(currency) {
  const raw = String(currency || '').trim()
  return CURRENCY_ALIASES[raw] || CURRENCY_ALIASES[raw.toUpperCase()] || raw.toUpperCase() || 'CNY'
}

function toUSD(amount, currency, fx) {
  if (!Number.isFinite(amount) || amount < 0) return 0
  const code = currencyCodeOf(currency)
  if (code === 'USD') return amount
  const rates = fx?.rates && Number.isFinite(fx.rates.USD) && fx.rates.USD > 0 ? fx.rates : FALLBACK_RATES
  const unit = rates[code]
  if (!Number.isFinite(unit) || unit <= 0) return amount * FALLBACK_RATES.USD / FALLBACK_RATES.CNY
  return amount * rates.USD / unit
}

/** 从 usage 汇总行里折算已消费美元金额，优先完整官方参考价，其次完整自定义价，再其次部分报价。 */
export function spendUSDOf(totals, { pricingCurrency = '元', fx = null } = {}) {
  if (!totals || typeof totals !== 'object') return { spentUSD: 0, source: 'none', missingCalls: 0 }
  if (typeof totals.officialUSD === 'number' && !totals.officialMissing) {
    return { spentUSD: totals.officialUSD, source: 'official', missingCalls: 0 }
  }
  if (typeof totals.cost === 'number') {
    return { spentUSD: toUSD(totals.cost, pricingCurrency, fx), source: 'custom', missingCalls: 0 }
  }
  if (typeof totals.officialUSD === 'number') {
    return { spentUSD: totals.officialUSD, source: 'official-partial', missingCalls: totals.officialMissing || 0 }
  }
  if (typeof totals.pricedCost === 'number') {
    return { spentUSD: toUSD(totals.pricedCost, pricingCurrency, fx), source: 'custom-partial', missingCalls: totals.unpricedCalls || 0 }
  }
  return { spentUSD: 0, source: 'none', missingCalls: totals.runs || 0 }
}

/** 纯计算当前预算状态与动作开关。 */
export function evaluateBudget(cfg, report, { fx = null, now = Date.now() } = {}) {
  const raw = cfg?.budget && typeof cfg.budget === 'object' ? cfg.budget : {}
  const enabled = raw.enabled === true
  const monthlyUSD = Number.isFinite(Number(raw.monthlyUSD)) && Number(raw.monthlyUSD) > 0 ? Number(raw.monthlyUSD) : 100
  const window = raw.window === 'rolling30' ? 'rolling30' : 'calendar'
  const warnPct = Number.isFinite(Number(raw.warnPct)) ? Number(raw.warnPct) : 80
  const hardPct = Number.isFinite(Number(raw.hardPct)) ? Number(raw.hardPct) : 95
  const fb = raw.fallbackModel && typeof raw.fallbackModel === 'object' ? raw.fallbackModel : {}
  const fbProvider = typeof fb.provider === 'string' ? fb.provider.trim() : ''
  const fbModel = typeof fb.model === 'string' ? fb.model.trim() : ''
  const fbEffort = typeof fb.reasoningEffort === 'string' ? fb.reasoningEffort.trim() : 'low'
  const hasFallback = Boolean(fbProvider && fbModel)
  const fallbackModel = hasFallback ? { provider: fbProvider, model: fbModel, reasoningEffort: fbEffort || 'low' } : null

  const rangeKey = window === 'rolling30' ? 'last30' : 'month'
  const totals = report?.ranges?.[rangeKey] || report?.current || null
  const pricingCurrency = report?.currency || cfg?.usage?.pricing?.currency || '元'
  const { spentUSD, source, missingCalls } = spendUSDOf(totals, { pricingCurrency, fx })
  const pct = monthlyUSD > 0 ? (spentUSD / monthlyUSD) * 100 : 0
  const level = !enabled ? 'off' : pct >= hardPct ? 'hard' : pct >= warnPct ? 'warn' : 'ok'

  return {
    enabled,
    window,
    periodKey: periodKeyOf(window, now),
    monthlyUSD,
    spentUSD,
    pct,
    warnPct,
    hardPct,
    level,
    degradeModel: enabled && (level === 'warn' || level === 'hard') && hasFallback,
    pauseBackground: enabled && level === 'hard' && raw.pauseBackgroundAtHard !== false,
    blockChat: enabled && level === 'hard' && raw.blockChatAtHard === true,
    fallbackModel,
    source,
    missingCalls,
  }
}

/** 创建带持久化去重提醒的运行时预算守卫。 */
export function createBudgetGuard({ getConfig, getReport, getFx = () => null, onNotify = null, log = null } = {}) {
  let state = null
  const file = () => dataDir('budget-state.json')
  const load = () => {
    if (!state) {
      const saved = readJson(file(), {})
      state = { warnPeriod: String(saved?.warnPeriod || ''), hardPeriod: String(saved?.hardPeriod || '') }
    }
    return state
  }
  const save = () => {
    if (!state) return
    try { writeJson(file(), state) } catch {}
  }

  function status(now = Date.now()) {
    const cfg = getConfig?.() || {}
    const window = cfg?.budget?.window === 'rolling30' ? 'rolling30' : 'calendar'
    const report = getReport ? getReport(window === 'rolling30' ? '30' : 'month', now) : null
    const fx = getFx ? getFx() : null
    return evaluateBudget(cfg, report, { fx, now })
  }

  function checkAndNotify(now = Date.now()) {
    const cfg = getConfig?.() || {}
    const st = status(now)
    if (!st.enabled) return st
    const s = load()
    // 调高预算后如果回到安全线以下至少 5%，清掉本周期旧提醒标记，后续再触线还能正常告警
    if (st.level === 'ok' && st.pct < Math.max(0, st.warnPct - 5)) {
      if (s.warnPeriod === st.periodKey || s.hardPeriod === st.periodKey) {
        if (s.warnPeriod === st.periodKey) s.warnPeriod = ''
        if (s.hardPeriod === st.periodKey) s.hardPeriod = ''
        save()
      }
      return st
    }
    if (cfg?.budget?.notifyOwner !== false && typeof onNotify === 'function') {
      if (st.level === 'hard' && s.hardPeriod !== st.periodKey) {
        s.hardPeriod = st.periodKey
        s.warnPeriod = st.periodKey
        save()
        Promise.resolve(onNotify(st)).catch((err) => log?.warn?.('预算熔断通知失败：', err?.message || err))
      } else if (st.level === 'warn' && s.warnPeriod !== st.periodKey) {
        s.warnPeriod = st.periodKey
        save()
        Promise.resolve(onNotify(st)).catch((err) => log?.warn?.('预算预警通知失败：', err?.message || err))
      }
    }
    return st
  }

  function syncConfig(now = Date.now()) {
    return checkAndNotify(now)
  }

  function overrideModel(sel, available = null, now = Date.now()) {
    const st = status(now)
    if (!st.degradeModel || !st.fallbackModel) return sel
    if (Array.isArray(available) && available.length > 0 && !available.some((m) => m.provider === st.fallbackModel.provider && m.model === st.fallbackModel.model)) {
      return sel
    }
    return {
      provider: st.fallbackModel.provider,
      model: st.fallbackModel.model,
      reasoningEffort: st.fallbackModel.reasoningEffort || 'low',
      budgetDegraded: true,
    }
  }

  const shouldPauseBackground = (now = Date.now()) => Boolean(status(now).pauseBackground)
  const shouldBlockChat = (now = Date.now()) => Boolean(status(now).blockChat)

  return { status, checkAndNotify, syncConfig, overrideModel, shouldPauseBackground, shouldBlockChat }
}
