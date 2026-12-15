// 消耗统计、预算护栏监控、峰谷状态与预算应急调节开放接口。

import { createHash } from 'node:crypto'
import { dirname, join } from 'node:path'

const ALLOWED_RANGES = new Set(['today', 'yesterday', '7', '30', 'month', 'all'])
const EFFORTS = new Set(['', 'low', 'high', 'max'])

function safeLib(api, override, key) {
  if (override) return override
  try { return api?.lib?.(key) || null } catch { return null }
}

function clampInt(val, fallback, min, max) {
  const n = Number(val)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, Math.round(n)))
}

function normalizeFallbackModel(raw) {
  const fb = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const provider = typeof fb.provider === 'string' ? fb.provider.trim().slice(0, 120) : ''
  const model = typeof fb.model === 'string' ? fb.model.trim().slice(0, 200) : ''
  const effort = typeof fb.reasoningEffort === 'string' && EFFORTS.has(fb.reasoningEffort.trim())
    ? fb.reasoningEffort.trim()
    : 'low'
  return provider && model
    ? { provider, model, reasoningEffort: effort || 'low' }
    : { provider: '', model: '', reasoningEffort: 'low' }
}

/** 规范化后的预算配置视图（仅含白名单安全字段）。 */
export function budgetConfigView(cfg = {}) {
  const raw = cfg?.budget && typeof cfg.budget === 'object' ? cfg.budget : {}
  const monthlyRaw = Number(raw.monthlyUSD)
  const monthlyUSD = Number.isFinite(monthlyRaw) && monthlyRaw > 0
    ? Math.max(1, Math.min(100000, Math.round(monthlyRaw * 100) / 100))
    : 100
  const warnPct = clampInt(raw.warnPct, 80, 10, 99)
  let hardPct = clampInt(raw.hardPct, 95, 20, 100)
  if (hardPct <= warnPct) hardPct = Math.min(100, warnPct + 1)
  return {
    enabled: raw.enabled === true,
    monthlyUSD,
    window: raw.window === 'rolling30' ? 'rolling30' : 'calendar',
    warnPct,
    hardPct,
    fallbackModel: normalizeFallbackModel(raw.fallbackModel),
    pauseBackgroundAtHard: raw.pauseBackgroundAtHard !== false,
    blockChatAtHard: raw.blockChatAtHard === true,
    notifyOwner: raw.notifyOwner !== false,
  }
}

/** 计算预算与峰谷开关的乐观锁版本号。 */
export function computeBudgetRev(cfg = {}) {
  const payload = {
    budget: budgetConfigView(cfg),
    offPeak: Boolean(cfg?.cost?.offPeak),
  }
  return 'sha1:' + createHash('sha1').update(JSON.stringify(payload)).digest('hex').slice(0, 16)
}

function chatLabelOf(key, ownerQQ = '') {
  const s = String(key || '')
  if (s.startsWith('private:')) {
    const id = s.slice(8)
    if (ownerQQ && id === String(ownerQQ)) return '主人私聊'
    return id ? `私聊 ${id.slice(-4)}` : '私聊'
  }
  if (s.startsWith('group:')) {
    const id = s.slice(6)
    return id ? `群 ${id.slice(-4)}` : '群聊'
  }
  return s || '未知会话'
}

/** 对 usageReport 中的会话标识补全脱敏可读标签，不改动原对象。 */
export function sanitizeUsageReport(report, cfg = {}) {
  if (!report || typeof report !== 'object') return report
  const ownerQQ = String(cfg?.ownerQQ || '')
  const cur = report.current
  if (!cur || !Array.isArray(cur.byChat)) return report
  return {
    ...report,
    current: {
      ...cur,
      byChat: cur.byChat.map((row) => ({
        ...row,
        label: row.label || chatLabelOf(row.key, ownerQQ),
      })),
    },
  }
}

export function mountUsageRoutes(kit, api, {
  dataRoot,
  usageLib,
  budgetLib,
  fxLib,
  offpeakLib,
  now = Date.now,
} = {}) {
  const { open, openWrite, readBody, query } = kit
  const rootDir = dataRoot || dirname(dirname(api.dataDir()))
  const cfgOf = () => api.config?.() || {}

  const getUsageLib = () => safeLib(api, usageLib, 'core/usage.js')
  const getBudgetLib = () => safeLib(api, budgetLib, 'core/budget.js')
  const getFxLib = () => safeLib(api, fxLib, 'core/usage-fx.js')
  const getOffpeakLib = () => safeLib(api, offpeakLib, 'core/offpeak.js')

  let fxGetter = null
  let cachedFx = null
  const getFx = async (refresh = false) => {
    const lib = getFxLib()
    if (!fxGetter && typeof lib?.createUsageFx === 'function') {
      fxGetter = lib.createUsageFx({ file: join(rootDir, 'usage-fx.json') })
    }
    if (typeof fxGetter !== 'function') return cachedFx
    try {
      cachedFx = await fxGetter(Boolean(refresh))
    } catch {}
    return cachedFx
  }

  const offPeakSnapshot = (cfg, at = now()) => {
    const enabled = Boolean(cfg?.cost?.offPeak)
    const holidays = Array.isArray(cfg?.cost?.offPeakHolidays) ? cfg.cost.offPeakHolidays : []
    const lib = getOffpeakLib()
    if (!lib) return { enabled, isPeak: false, deferred: false, nextChange: null }
    try {
      const peak = Boolean(lib.isPeak?.(at, { holidays }))
      const next = typeof lib.nextChange === 'function' ? lib.nextChange(at, { holidays }) : null
      const deferred = typeof lib.shouldDeferBackground === 'function'
        ? Boolean(lib.shouldDeferBackground(cfg, at))
        : (enabled && peak)
      return { enabled, isPeak: peak, deferred, nextChange: next }
    } catch {
      return { enabled, isPeak: false, deferred: false, nextChange: null }
    }
  }

  const buildReport = (range, at = now()) => {
    const lib = getUsageLib()
    if (typeof lib?.usageReport !== 'function') return null
    try { return lib.usageReport({ range, now: at }) } catch { return null }
  }

  const fallbackEvaluateBudget = (cfg, report, at) => {
    const view = budgetConfigView(cfg)
    const rangeKey = view.window === 'rolling30' ? 'last30' : 'month'
    const totals = report?.ranges?.[rangeKey] || report?.current || null
    const spentUSD = typeof totals?.officialUSD === 'number' ? totals.officialUSD : 0
    const pct = view.monthlyUSD > 0 ? (spentUSD / view.monthlyUSD) * 100 : 0
    const level = !view.enabled ? 'off' : pct >= view.hardPct ? 'hard' : pct >= view.warnPct ? 'warn' : 'ok'
    const hasFb = Boolean(view.fallbackModel.provider && view.fallbackModel.model)
    return {
      enabled: view.enabled,
      window: view.window,
      periodKey: new Date(at).toISOString().slice(0, view.window === 'rolling30' ? 10 : 7),
      monthlyUSD: view.monthlyUSD,
      spentUSD,
      pct,
      warnPct: view.warnPct,
      hardPct: view.hardPct,
      level,
      degradeModel: view.enabled && (level === 'warn' || level === 'hard') && hasFb,
      pauseBackground: view.enabled && level === 'hard' && view.pauseBackgroundAtHard,
      blockChat: view.enabled && level === 'hard' && view.blockChatAtHard,
      fallbackModel: hasFb ? view.fallbackModel : null,
      source: typeof totals?.officialUSD === 'number' ? 'official' : 'none',
      missingCalls: totals?.officialMissing || 0,
    }
  }

  const evaluateBudgetState = (cfg = cfgOf(), { at = now(), fx = cachedFx } = {}) => {
    const bCfg = budgetConfigView(cfg)
    const range = bCfg.window === 'rolling30' ? '30' : 'month'
    const report = buildReport(range, at)
    const lib = getBudgetLib()
    const st = typeof lib?.evaluateBudget === 'function'
      ? lib.evaluateBudget(cfg, report, { fx, now: at })
      : fallbackEvaluateBudget(cfg, report, at)
    const actions = []
    if (st.degradeModel && st.fallbackModel) {
      actions.push(`已切换兜底模型 ${st.fallbackModel.provider}/${st.fallbackModel.model}`)
    }
    if (st.pauseBackground) actions.push('已暂停非必要后台任务')
    if (st.blockChat) actions.push('已暂停新对话回复')
    return { ...st, actions }
  }

  const getBudgetSummary = (at = now()) => {
    const st = evaluateBudgetState(cfgOf(), { at, fx: cachedFx })
    return {
      enabled: st.enabled,
      level: st.level,
      window: st.window,
      spentUSD: st.spentUSD,
      monthlyUSD: st.monthlyUSD,
      pct: st.pct,
      warnPct: st.warnPct,
      hardPct: st.hardPct,
      degradeModel: st.degradeModel,
      pauseBackground: st.pauseBackground,
      blockChat: st.blockChat,
      fallbackModel: st.fallbackModel,
      missingCalls: st.missingCalls,
    }
  }

  const listAvailableModels = async () => {
    if (typeof api?.core?.listModels !== 'function') return []
    try {
      const list = await api.core.listModels()
      return Array.isArray(list) ? list : []
    } catch {
      return []
    }
  }

  open('/usage', async (req) => {
    const q = query(req)
    const rawRange = String(q.range || '7')
    const range = ALLOWED_RANGES.has(rawRange) ? rawRange : '7'
    const refreshFx = q.fx === 'refresh' || q.fx === '1'
    const at = now()
    const cfg = cfgOf()
    const fx = await getFx(refreshFx)
    const report = buildReport(range, at)
    const budget = evaluateBudgetState(cfg, { at, fx })
    const config = budgetConfigView(cfg)
    const offPeak = offPeakSnapshot(cfg, at)
    const rev = computeBudgetRev(cfg)
    if (!report) {
      return {
        ok: true,
        fx,
        budget,
        config,
        offPeak,
        rev,
        range,
        currency: cfg?.usage?.pricing?.currency || '元',
        ranges: {},
        current: null,
      }
    }
    return {
      ok: true,
      fx,
      budget,
      config,
      offPeak,
      rev,
      ...sanitizeUsageReport(report, cfg),
    }
  })

  open('/budget', async () => {
    const at = now()
    const cfg = cfgOf()
    const fx = await getFx(false)
    return {
      ok: true,
      budget: evaluateBudgetState(cfg, { at, fx }),
      config: budgetConfigView(cfg),
      offPeak: offPeakSnapshot(cfg, at),
      rev: computeBudgetRev(cfg),
    }
  })

  openWrite('/budget/patch', async (req) => {
    const b = await readBody(req)
    if (!b || typeof b !== 'object' || Array.isArray(b)) {
      return { ok: false, code: 400, message: '请求体必须是 JSON 对象' }
    }
    const at = now()
    const cfg = cfgOf()
    const fx = await getFx(false)
    const curRev = computeBudgetRev(cfg)
    if (b.rev !== undefined && b.rev !== null && String(b.rev) !== '' && String(b.rev) !== curRev) {
      return {
        ok: false,
        code: 409,
        message: '预算配置已被修改，请刷新后再试',
        rev: curRev,
        budget: evaluateBudgetState(cfg, { at, fx }),
        config: budgetConfigView(cfg),
      }
    }

    const PATCH_KEYS = [
      'enabled', 'monthlyUSD', 'window', 'warnPct', 'hardPct',
      'pauseBackgroundAtHard', 'blockChatAtHard', 'notifyOwner', 'fallbackModel', 'offPeak',
    ]
    const hasAny = PATCH_KEYS.some((k) => Object.hasOwn(b, k))
    if (!hasAny) {
      return { ok: false, code: 400, message: '缺少要更新的预算字段' }
    }

    const nextBudget = budgetConfigView(cfg)
    let nextOffPeak = Boolean(cfg?.cost?.offPeak)

    for (const k of ['enabled', 'pauseBackgroundAtHard', 'blockChatAtHard', 'notifyOwner']) {
      if (Object.hasOwn(b, k)) {
        if (typeof b[k] !== 'boolean') return { ok: false, code: 400, message: `${k} 必须是布尔值` }
        nextBudget[k] = b[k]
      }
    }
    if (Object.hasOwn(b, 'offPeak')) {
      if (typeof b.offPeak !== 'boolean') return { ok: false, code: 400, message: 'offPeak 必须是布尔值' }
      nextOffPeak = b.offPeak
    }
    if (Object.hasOwn(b, 'monthlyUSD')) {
      const m = Number(b.monthlyUSD)
      if (!Number.isFinite(m) || m < 1 || m > 100000) {
        return { ok: false, code: 400, message: 'monthlyUSD 必须在 1 到 100000 之间' }
      }
      nextBudget.monthlyUSD = Math.round(m * 100) / 100
    }
    if (Object.hasOwn(b, 'window')) {
      if (b.window !== 'calendar' && b.window !== 'rolling30') {
        return { ok: false, code: 400, message: 'window 仅支持 calendar 或 rolling30' }
      }
      nextBudget.window = b.window
    }
    if (Object.hasOwn(b, 'warnPct')) {
      const w = Number(b.warnPct)
      if (!Number.isInteger(w) || w < 10 || w > 99) {
        return { ok: false, code: 400, message: 'warnPct 必须是 10 到 99 的整数' }
      }
      nextBudget.warnPct = w
    }
    if (Object.hasOwn(b, 'hardPct')) {
      const h = Number(b.hardPct)
      if (!Number.isInteger(h) || h < 20 || h > 100) {
        return { ok: false, code: 400, message: 'hardPct 必须是 20 到 100 的整数' }
      }
      nextBudget.hardPct = h
    }
    if (nextBudget.hardPct <= nextBudget.warnPct) {
      return { ok: false, code: 400, message: '硬熔断线必须大于预警线' }
    }
    if (Object.hasOwn(b, 'fallbackModel')) {
      const rawFb = b.fallbackModel
      if (rawFb === null) {
        nextBudget.fallbackModel = { provider: '', model: '', reasoningEffort: 'low' }
      } else if (typeof rawFb === 'object' && !Array.isArray(rawFb)) {
        const provider = typeof rawFb.provider === 'string' ? rawFb.provider.trim().slice(0, 120) : ''
        const model = typeof rawFb.model === 'string' ? rawFb.model.trim().slice(0, 200) : ''
        if (!provider && !model) {
          nextBudget.fallbackModel = { provider: '', model: '', reasoningEffort: 'low' }
        } else if (!provider || !model) {
          return { ok: false, code: 400, message: '兜底模型必须同时指定 provider 与 model' }
        } else {
          const effortRaw = rawFb.reasoningEffort === undefined ? 'low' : rawFb.reasoningEffort
          if (typeof effortRaw !== 'string' || !EFFORTS.has(effortRaw.trim())) {
            return { ok: false, code: 400, message: '兜底模型思考强度仅支持 low / high / max' }
          }
          const available = await listAvailableModels()
          if (available.length > 0 && !available.some((m) => m.provider === provider && m.model === model)) {
            return { ok: false, code: 400, message: `兜底模型不可用：${provider}/${model}` }
          }
          nextBudget.fallbackModel = { provider, model, reasoningEffort: effortRaw.trim() || 'low' }
        }
      } else {
        return { ok: false, code: 400, message: 'fallbackModel 格式不正确' }
      }
    }

    if (typeof api.setConfig !== 'function') {
      return { ok: false, code: 500, message: '当前宿主不支持修改配置' }
    }

    const updatedCfg = api.setConfig((cur) => {
      const base = cur && typeof cur === 'object' ? cur : {}
      const next = {
        ...base,
        budget: { ...(base.budget || {}), ...nextBudget },
      }
      if (Object.hasOwn(b, 'offPeak')) {
        next.cost = { ...(base.cost || {}), offPeak: nextOffPeak }
      }
      return next
    }) || cfgOf()

    api.log?.info?.(`手机端更新预算护栏：enabled=${nextBudget.enabled} monthlyUSD=${nextBudget.monthlyUSD} warn=${nextBudget.warnPct}% hard=${nextBudget.hardPct}%`)

    return {
      ok: true,
      rev: computeBudgetRev(updatedCfg),
      budget: evaluateBudgetState(updatedCfg, { at, fx }),
      config: budgetConfigView(updatedCfg),
      offPeak: offPeakSnapshot(updatedCfg, at),
      message: '预算护栏已更新',
    }
  }, { max: 15, bucket: 'budget:patch' })

  return {
    getBudgetSummary,
    getBudgetState: (at = now()) => evaluateBudgetState(cfgOf(), { at, fx: cachedFx }),
    getFx,
  }
}
