// Magpie 网关聚合监控与模型级启停接口：仅访问本机回环网关、受控非敏感文件与白名单 CLI 子命令。

import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { listMagpieReferencedSlots } from './models.mjs'

const execFileAsync = promisify(execFile)

export const DEFAULT_MAGPIE_GATEWAY_URL = 'http://127.0.0.1:3425'
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])
const PROVIDER_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/
const MODEL_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:@/-]{0,159}$/
const REQUEST_ID_RE = /^[a-zA-Z0-9._:-]{1,80}$/
const ALLOWED_RANGES = new Set(['24h', '7d', '30d'])

const CACHE_TTL_MS = 2000
const SUMMARY_TTL_MS = 15_000
const SUMMARY_TIMEOUT_MS = 1500
const READ_TIMEOUT_MS = 4000
const REFRESH_TIMEOUT_MS = 12_000
const CLI_TIMEOUT_MS = 10_000
const RING_THROTTLE_MS = 5 * 60_000
const RING_FORCE_THROTTLE_MS = 10_000
const RING_MAX_AGE_MS = 45 * 86_400_000
const RING_MAX_POINTS = 2000
const RING_MAX_SERIES = 64
const IDEM_TTL_MS = 5 * 60_000
const IDEM_MAX_ENTRIES = 128

const hasControlChars = (s) => /[\x00-\x1f\x7f]/.test(s)
const isObj = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v))
const round2 = (n) => Math.round(n * 100) / 100
const clamp = (n, min, max) => Math.max(min, Math.min(max, n))

function finiteOrNull(v) {
  if (v === null || v === undefined || v === '') return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

function isoOrNull(v) {
  if (typeof v !== 'string') return null
  const s = v.trim()
  if (!s) return null
  const ms = Date.parse(s)
  return Number.isFinite(ms) ? s : null
}

/** 脱敏账号显示名：邮箱对本地名打码，非邮箱用户名保留截断后的安全文本。 */
export function maskAccountLabel(raw) {
  const s = String(raw || '').replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 80)
  if (!s) return ''
  const m = /^([^@\s]{1,64})@([^@\s]+)$/.exec(s)
  if (!m) return s
  const local = m[1]
  const keep = local.length <= 2 ? local.slice(0, 1) : local.slice(0, 2)
  return `${keep}***@${m[2]}`
}

function sanitizeErrorText(raw) {
  if (typeof raw !== 'string') return null
  const cleaned = raw
    .replace(/[\x00-\x1f\x7f]/g, ' ')
    .replace(/Bearer\s+[^\s]+/gi, 'Bearer ***')
    .replace(/\b(?:sk|rk|pk|gh[pou])-[A-Za-z0-9._-]{6,}/gi, '***')
    .replace(/\beyJ[A-Za-z0-9._-]{10,}/g, '***')
    .replace(/https?:\/\/[^\s]+/gi, '[url]')
    .trim()
    .slice(0, 160)
  return cleaned || null
}

/** 校验并归一化 magpieGatewayUrl：留空关闭，非 http(s) / 含认证信息 / 非回环地址一律拒绝防 SSRF。 */
export function parseLoopbackMagpieUrl(raw) {
  const s = String(raw || '').trim()
  if (!s) return { configured: false, url: '' }
  let parsed
  try {
    parsed = new URL(s)
  } catch {
    return { configured: false, invalid: true, url: '' }
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { configured: false, invalid: true, url: '' }
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    return { configured: false, invalid: true, url: '' }
  }
  const host = String(parsed.hostname || '').toLowerCase()
  if (!LOOPBACK_HOSTS.has(host)) {
    return { configured: false, invalid: true, url: '' }
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, '')
  return { configured: true, url: `${parsed.origin}${cleanPath}` }
}

/** 校验可选的 magpieBin 路径：禁止控制字符、空白与 shell 元字符注入。 */
export function validateMagpieBin(raw) {
  const s = String(raw || '').trim()
  if (!s) return { configured: false, bin: '' }
  if (
    s.length > 260
    || hasControlChars(s)
    || /\s|[;|&$`><!?'"*{}[\]()]/.test(s)
    || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(s)
  ) {
    return { configured: false, invalid: true, bin: '' }
  }
  return { configured: true, bin: s }
}

function readJsonSafe(file, fallback) {
  try {
    if (!file || !existsSync(file)) return fallback
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

function writeJsonAtomic(file, data) {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8')
  renameSync(tmp, file)
}

function projectPluginModel(m) {
  if (!isObj(m) || typeof m.id !== 'string' || !m.id.trim()) return null
  const inputs = Array.isArray(m.inputs) ? m.inputs.map((x) => String(x)) : []
  const variants = Array.isArray(m.variants) ? m.variants.map((x) => String(x)).filter(Boolean) : []
  return {
    id: m.id.trim(),
    name: typeof m.name === 'string' && m.name.trim() ? m.name.trim() : m.id.trim(),
    free: typeof m.free === 'boolean' ? m.free : null,
    rate: finiteOrNull(m.rate),
    rateWas: finiteOrNull(m.rateWas),
    reasoning: typeof m.reasoning === 'boolean' ? m.reasoning : (variants.length > 0 ? true : null),
    reasoningLevels: variants,
    vision: typeof m.image === 'boolean' ? m.image : (inputs.length ? inputs.includes('image') : null),
    contextLength: finiteOrNull(m.context),
    maxOutputTokens: finiteOrNull(m.output),
    fast: Boolean(m.fast),
  }
}

/** 仅读取 ~/.config/magpie 下非敏感文件（绝对不触碰 plugin-auth / logins / caller-keys / salt）。 */
function loadSafeDiskState(magpieDir) {
  const empty = {
    hasFiles: false,
    version: null,
    startedAt: null,
    providers: [],
    pluginProviders: new Map(),
    quotas: [],
    quotaHistory: [],
  }
  if (!magpieDir || !existsSync(magpieDir)) return empty

  const gw = readJsonSafe(join(magpieDir, 'gateway.json'), null)
  const provRaw = readJsonSafe(join(magpieDir, 'providers.json'), null)
  const pluginProvRaw = readJsonSafe(join(magpieDir, 'plugin-providers.json'), null)
  const quotasRaw = readJsonSafe(join(magpieDir, 'quotas.json'), null)
  const qhRaw = readJsonSafe(join(magpieDir, 'quota-history.json'), null)

  const hasFiles = Boolean(gw || provRaw || pluginProvRaw || quotasRaw || qhRaw)

  const providers = Array.isArray(provRaw?.providers)
    ? provRaw.providers
      .filter((p) => isObj(p) && typeof p.id === 'string' && p.id.trim())
      .map((p) => ({
        id: p.id.trim(),
        name: typeof p.name === 'string' && p.name.trim() ? p.name.trim() : p.id.trim(),
        models: Array.isArray(p.models) ? p.models.map((x) => String(x).trim()).filter(Boolean) : null,
        pickedFrom: Array.isArray(p.pickedFrom) ? p.pickedFrom.map((x) => String(x).trim()).filter(Boolean) : [],
        disabled: Boolean(p.disabled),
      }))
    : []

  const pluginProviders = new Map()
  if (Array.isArray(pluginProvRaw)) {
    for (const p of pluginProvRaw) {
      if (!isObj(p) || typeof p.id !== 'string' || !p.id.trim()) continue
      const models = new Map()
      for (const rawM of (Array.isArray(p.models) ? p.models : [])) {
        const projected = projectPluginModel(rawM)
        if (projected) models.set(projected.id, projected)
      }
      pluginProviders.set(p.id.trim(), {
        id: p.id.trim(),
        name: typeof p.name === 'string' && p.name.trim() ? p.name.trim() : p.id.trim(),
        signedIn: Boolean(p.signedIn),
        models,
      })
    }
  }

  const quotas = []
  if (isObj(quotasRaw)) {
    for (const entry of Object.values(quotasRaw)) {
      if (isObj(entry?.quota)) quotas.push(entry.quota)
    }
  }

  const quotaHistory = []
  if (isObj(qhRaw)) {
    for (const [key, linesObj] of Object.entries(qhRaw)) {
      const sep = key.indexOf('|')
      if (sep <= 0 || !isObj(linesObj)) continue
      const provider = key.slice(0, sep)
      const user = key.slice(sep + 1)
      const lines = Object.entries(linesObj)
        .filter(([, pts]) => Array.isArray(pts))
        .map(([name, pts]) => ({ name, points: pts }))
      quotaHistory.push({ provider, user, lines })
    }
  }

  return {
    hasFiles,
    version: typeof gw?.version === 'string' ? gw.version : null,
    startedAt: isoOrNull(gw?.started),
    providers,
    pluginProviders,
    quotas,
    quotaHistory,
  }
}

function normalizeWindow(w, nowMs) {
  if (!isObj(w)) return null
  const name = typeof w.name === 'string' && w.name.trim() ? w.name.trim() : 'Quota'
  const rawUsed = finiteOrNull(w.used)
  const rawRem = finiteOrNull(w.remaining)
  const usedPct = rawUsed !== null
    ? round2(clamp(rawUsed, 0, 100))
    : (rawRem !== null ? round2(clamp(100 - rawRem, 0, 100)) : null)
  const remainingPct = rawRem !== null
    ? round2(clamp(rawRem, 0, 100))
    : (usedPct !== null ? round2(clamp(100 - usedPct, 0, 100)) : null)

  const usedAmount = finiteOrNull(w.amount) !== null ? round2(finiteOrNull(w.amount)) : null
  const limitAmount = finiteOrNull(w.limit) !== null ? round2(finiteOrNull(w.limit)) : null
  const rawBalance = finiteOrNull(w.balance)
  const remainingAmount = limitAmount !== null && usedAmount !== null
    ? round2(Math.max(0, limitAmount - usedAmount))
    : (rawBalance !== null ? round2(rawBalance) : null)

  const resetsAt = isoOrNull(w.resetsAt)
  const resetInSec = resetsAt ? Math.max(0, Math.round((Date.parse(resetsAt) - nowMs) / 1000)) : null
  const runsOutAt = isoOrNull(w.runsOutAt)
  const runsOut = finiteOrNull(w.runsOut) !== null ? round2(finiteOrNull(w.runsOut)) : null
  const unit = typeof w.unit === 'string' && w.unit.trim() ? w.unit.trim() : null
  const holdsWhy = typeof w.holdsWhy === 'string' && w.holdsWhy.trim() ? w.holdsWhy.trim() : null
  const spendWhy = typeof w.spendWhy === 'string' && w.spendWhy.trim() ? w.spendWhy.trim() : null
  const error = sanitizeErrorText(w.error)
  const exhausted = remainingPct !== null && remainingPct <= 0
  const cooldown = Boolean(
    w.cooldown === true
    || w.cooldownUntil
    || (holdsWhy && /^(cooldown|limit|rate|cap|429|paused|exhausted)/i.test(holdsWhy)),
  )

  return {
    name,
    usedPct,
    remainingPct,
    usedAmount,
    remainingAmount,
    limitAmount,
    unit,
    resetsAt,
    resetInSec,
    runsOutAt,
    runsOut,
    free: typeof w.free === 'boolean' ? w.free : null,
    holdsWhy,
    spendWhy,
    cooldown,
    exhausted,
    error,
  }
}

function accountStatusOf({ on, error, windows, minRemainingPct }) {
  if (on === false) return { status: 'off', reason: '账号已停用' }
  if (error || windows.some((w) => w.error)) {
    return { status: 'error', reason: error || windows.find((w) => w.error)?.error || '读取异常' }
  }
  const cdWin = windows.find((w) => w.cooldown)
  if (cdWin) {
    return { status: 'cooldown', reason: cdWin.holdsWhy || '冷却或限流中' }
  }
  if (windows.some((w) => w.exhausted) || (minRemainingPct !== null && minRemainingPct <= 0)) {
    return { status: 'exhausted', reason: '额度已耗尽' }
  }
  if (minRemainingPct !== null && minRemainingPct <= 20) {
    return { status: 'low', reason: '额度偏低' }
  }
  if (windows.length > 0) return { status: 'ok', reason: null }
  return { status: 'unknown', reason: null }
}

function normalizeAccount(raw, accMetaMap, usageByAccount, nowMs) {
  const provider = String(raw?.provider || '').trim()
  if (!provider) return null
  const rawUser = String(raw?.user || raw?.label || raw?.account || '').trim()
  const accountLabel = maskAccountLabel(rawUser) || '默认账号'
  const pin = typeof raw?.pin === 'string' && raw.pin.trim() ? raw.pin.trim() : `${provider}/${accountLabel}`
  const meta = accMetaMap.get(pin) || accMetaMap.get(`${provider}/${rawUser}`) || null
  const on = meta ? meta.on !== false : true

  const windows = (Array.isArray(raw?.windows) ? raw.windows : [])
    .map((w) => normalizeWindow(w, nowMs))
    .filter(Boolean)

  const remList = windows.map((w) => w.remainingPct).filter((v) => v !== null)
  const minRemainingPct = remList.length ? Math.min(...remList) : null
  const accError = sanitizeErrorText(raw?.error)
  const { status, reason } = accountStatusOf({ on, error: accError, windows, minRemainingPct })

  const usageKey = `${provider}@${rawUser}`
  const u = usageByAccount.get(usageKey) || null

  return {
    id: pin,
    provider,
    providerName: String(raw?.name || meta?.providerName || provider).trim(),
    accountLabel,
    kind: typeof raw?.kind === 'string' && raw.kind.trim() ? raw.kind.trim() : (meta?.kind || null),
    plan: typeof raw?.plan === 'string' && raw.plan.trim() ? raw.plan.trim() : (meta?.plan || null),
    on,
    isLastServed: Boolean(raw?.last),
    readAt: isoOrNull(raw?.readAt),
    lastServedAt: isoOrNull(raw?.lastServedAt),
    status,
    statusReason: reason,
    minRemainingPct,
    windows,
    usage7d: u ? {
      calls: u.calls,
      errors: u.errors,
      credits: u.credits,
      costUSD: u.costUSD,
    } : null,
  }
}

function aggregateUsageBreakdowns(rawUsage) {
  const byModel = new Map()
  const byAccount = new Map()

  for (const row of (Array.isArray(rawUsage?.models) ? rawUsage.models : [])) {
    const provider = String(row?.provider || '').trim()
    const model = String(row?.model || '').trim()
    if (!provider || !model) continue
    const key = `${provider}/${model}`
    const prev = byModel.get(key) || { calls: 0, errors: 0, credits: 0, costUSD: 0, hasCredits: false, hasCost: false }
    prev.calls += Number(row.calls) || 0
    prev.errors += Number(row.errors) || 0
    if (finiteOrNull(row.credits) !== null) {
      prev.credits += Number(row.credits)
      prev.hasCredits = true
    }
    if (finiteOrNull(row.cost) !== null) {
      prev.costUSD += Number(row.cost)
      prev.hasCost = true
    }
    byModel.set(key, prev)
  }

  for (const row of (Array.isArray(rawUsage?.accounts) ? rawUsage.accounts : [])) {
    const provider = String(row?.provider || '').trim()
    const account = String(row?.account || '').trim()
    if (!provider || !account) continue
    const key = `${provider}@${account}`
    byAccount.set(key, {
      calls: Number(row.calls) || 0,
      errors: Number(row.errors) || 0,
      credits: finiteOrNull(row.credits) !== null ? round2(Number(row.credits)) : null,
      costUSD: finiteOrNull(row.cost) !== null ? Math.round(Number(row.cost) * 10000) / 10000 : null,
    })
  }

  const normalizedModels = new Map()
  for (const [k, v] of byModel.entries()) {
    normalizedModels.set(k, {
      calls: v.calls,
      errors: v.errors,
      credits: v.hasCredits ? round2(v.credits) : null,
      costUSD: v.hasCost ? Math.round(v.costUSD * 10000) / 10000 : null,
    })
  }

  return { byModel: normalizedModels, byAccount }
}

function buildModelsAndProviders({
  liveModels,
  liveModelsOk,
  diskState,
  accounts,
  usageByModel,
  cfg,
  api,
}) {
  const slotRefs = listMagpieReferencedSlots(cfg, api)
  const slotsByModel = new Map()
  for (const ref of slotRefs) {
    const list = slotsByModel.get(ref.modelId) || []
    list.push({ slotId: ref.slotId, label: ref.label, critical: Boolean(ref.critical) })
    slotsByModel.set(ref.modelId, list)
  }

  const liveById = new Map()
  const liveActiveIds = new Set()
  const activeProviders = new Set()

  for (const m of (Array.isArray(liveModels) ? liveModels : [])) {
    if (!isObj(m) || typeof m.id !== 'string' || !m.id.includes('/')) continue
    const fullId = m.id.trim()
    const slash = fullId.indexOf('/')
    const provider = String(m.owned_by || fullId.slice(0, slash)).trim()
    const shortId = fullId.slice(slash + 1).trim()
    if (!provider || !shortId) continue
    const canonicalId = `${provider}/${shortId}`
    liveActiveIds.add(canonicalId)
    activeProviders.add(provider)
    const inputs = Array.isArray(m.modalities?.input) ? m.modalities.input.map(String) : []
    const levels = Array.isArray(m.reasoning_levels)
      ? m.reasoning_levels.map(String).filter(Boolean)
      : (Array.isArray(m.supported_reasoning_levels)
        ? m.supported_reasoning_levels.map((x) => String(x?.effort || '')).filter(Boolean)
        : [])
    liveById.set(canonicalId, {
      modelId: canonicalId,
      provider,
      model: shortId,
      displayName: typeof m.display_name === 'string' && m.display_name.trim() ? m.display_name.trim() : shortId,
      free: typeof m.free === 'boolean' ? m.free : null,
      rate: finiteOrNull(m.rate),
      rateWas: finiteOrNull(m.rateWas),
      reasoning: typeof m.reasoning === 'boolean' ? m.reasoning : (levels.length > 0 ? true : null),
      reasoningLevels: levels,
      vision: inputs.length ? inputs.includes('image') : null,
      contextLength: finiteOrNull(m.context_length ?? m.context_window),
      maxOutputTokens: finiteOrNull(m.max_output_tokens),
      fast: Boolean(m.fast),
    })
  }

  const diskProvById = new Map(diskState.providers.map((p) => [p.id, p]))
  for (const p of diskState.providers) activeProviders.add(p.id)
  for (const acc of accounts) activeProviders.add(acc.provider)
  for (const [id, pp] of diskState.pluginProviders.entries()) {
    if (pp.signedIn) activeProviders.add(id)
  }

  const models = []
  const seenModels = new Set()

  for (const provId of [...activeProviders].sort()) {
    const provDisk = diskProvById.get(provId) || null
    const plugProv = diskState.pluginProviders.get(provId) || null
    const explicitModels = Array.isArray(provDisk?.models) ? provDisk.models : null
    const isAllMode = explicitModels === null || explicitModels.includes('all')
    const isNoneMode = Array.isArray(explicitModels) && (explicitModels.length === 0 || explicitModels.includes('none'))
    const diskEnabledSet = new Set(isAllMode || isNoneMode ? [] : explicitModels)

    const shortIds = new Set()
    for (const liveItem of liveById.values()) {
      if (liveItem.provider === provId) shortIds.add(liveItem.model)
    }
    if (explicitModels) {
      for (const s of explicitModels) {
        if (s !== 'all' && s !== 'none') shortIds.add(s)
      }
    }
    for (const s of (provDisk?.pickedFrom || [])) shortIds.add(s)
    if (plugProv) {
      for (const s of plugProv.models.keys()) shortIds.add(s)
    }
    for (const ref of slotRefs) {
      if (ref.modelId.startsWith(`${provId}/`)) {
        shortIds.add(ref.modelId.slice(provId.length + 1))
      }
    }

    for (const shortId of shortIds) {
      if (!shortId || !MODEL_NAME_RE.test(shortId)) continue
      const modelId = `${provId}/${shortId}`
      if (seenModels.has(modelId)) continue
      seenModels.add(modelId)

      const live = liveById.get(modelId) || null
      const plug = plugProv?.models.get(shortId) || null

      let enabled
      if (liveModelsOk) {
        enabled = liveActiveIds.has(modelId)
      } else if (provDisk?.disabled || isNoneMode) {
        enabled = false
      } else if (isAllMode) {
        enabled = Boolean(provDisk || plugProv?.signedIn)
      } else {
        enabled = diskEnabledSet.has(shortId)
      }

      const refs = slotsByModel.get(modelId) || []
      const inUse = refs.length > 0
      const hasCritical = refs.some((r) => r.critical)
      const disableReason = !inUse
        ? null
        : hasCritical
          ? `正被核心槽位「${refs.find((r) => r.critical).label}」引用，禁止直接停用`
          : `正被「${refs[0].label}」等 ${refs.length} 个槽位引用（需传 force: true 才可停用）`

      models.push({
        modelId,
        provider: provId,
        model: shortId,
        displayName: live?.displayName || plug?.name || shortId,
        enabled,
        free: live?.free ?? plug?.free ?? null,
        rate: live?.rate ?? plug?.rate ?? null,
        rateWas: live?.rateWas ?? plug?.rateWas ?? null,
        reasoning: live?.reasoning ?? plug?.reasoning ?? null,
        reasoningLevels: live?.reasoningLevels?.length ? live.reasoningLevels : (plug?.reasoningLevels || []),
        vision: live?.vision ?? plug?.vision ?? null,
        contextLength: live?.contextLength ?? plug?.contextLength ?? null,
        maxOutputTokens: live?.maxOutputTokens ?? plug?.maxOutputTokens ?? null,
        fast: live?.fast ?? plug?.fast ?? false,
        inUse,
        canDisable: !inUse,
        disableReason,
        referencedBySlots: refs.map((r) => ({ slotId: r.slotId, label: r.label })),
        usage7d: usageByModel.get(modelId) || null,
      })
    }
  }

  models.sort((a, b) => {
    if (a.enabled !== b.enabled) return a.enabled ? -1 : 1
    if (a.inUse !== b.inUse) return a.inUse ? -1 : 1
    return a.modelId.localeCompare(b.modelId)
  })

  const providers = [...activeProviders].sort().map((provId) => {
    const provAccounts = accounts.filter((a) => a.provider === provId)
    const provModels = models.filter((m) => m.provider === provId)
    const provDisk = diskProvById.get(provId) || null
    const plugProv = diskState.pluginProviders.get(provId) || null
    const remPcts = provAccounts.map((a) => a.minRemainingPct).filter((v) => v !== null)
    const minRemainingPct = remPcts.length ? Math.min(...remPcts) : null

    let status = 'unknown'
    if (provAccounts.some((a) => a.status === 'error')) status = 'error'
    else if (provAccounts.some((a) => a.status === 'cooldown')) status = 'cooldown'
    else if (provAccounts.some((a) => a.status === 'exhausted')) status = 'exhausted'
    else if (provAccounts.some((a) => a.status === 'low')) status = 'low'
    else if (provAccounts.some((a) => a.status === 'ok')) status = 'ok'
    else if (provAccounts.length && provAccounts.every((a) => a.status === 'off')) status = 'off'

    return {
      id: provId,
      name: provAccounts[0]?.providerName || plugProv?.name || provDisk?.name || provId,
      kind: provAccounts[0]?.kind || (plugProv ? 'subscription' : null),
      signedIn: plugProv ? plugProv.signedIn : (provAccounts.length > 0 ? true : null),
      accountCount: provAccounts.length,
      enabledModelCount: provModels.filter((m) => m.enabled).length,
      totalModelCount: provModels.length,
      minRemainingPct,
      status,
    }
  })

  const revPairs = models
    .map((m) => [m.modelId, m.enabled])
    .sort((a, b) => a[0].localeCompare(b[0]))
  const rev = 'sha1:' + createHash('sha1').update(JSON.stringify(revPairs)).digest('hex').slice(0, 16)

  return { providers, models, rev }
}

function normalizeSeriesPoints(rawPoints) {
  const out = []
  for (const p of (Array.isArray(rawPoints) ? rawPoints : [])) {
    const at = isoOrNull(p?.at)
    const left = finiteOrNull(p?.left ?? p?.remainingPct)
    if (!at || left === null) continue
    const remainingPct = round2(clamp(left, 0, 100))
    const usedPct = round2(clamp(100 - remainingPct, 0, 100))
    out.push({
      at,
      atMs: Date.parse(at),
      remainingPct,
      usedPct,
      resetsAt: isoOrNull(p?.resetsAt),
      source: p?.source === 'local-ring' ? 'local-ring' : 'magpie',
    })
  }
  out.sort((a, b) => a.atMs - b.atMs)
  return out
}

function mergePointLists(magpiePts, localPts) {
  const combined = [...magpiePts, ...localPts].sort((a, b) => a.atMs - b.atMs)
  const deduped = []
  for (const pt of combined) {
    const prev = deduped[deduped.length - 1]
    if (
      prev
      && Math.abs(pt.atMs - prev.atMs) < 5000
      && Math.abs(pt.remainingPct - prev.remainingPct) < 0.01
      && pt.resetsAt === prev.resetsAt
    ) {
      if (prev.source !== 'magpie' && pt.source === 'magpie') prev.source = 'magpie'
      continue
    }
    deduped.push(pt)
  }
  return deduped
}

function countResets(pts, baseline) {
  let resets = 0
  let prev = baseline || null
  for (const pt of pts) {
    if (prev) {
      const resetChanged = prev.resetsAt && pt.resetsAt && pt.resetsAt !== prev.resetsAt
      const jumpedUp = pt.remainingPct - prev.remainingPct >= 5
      if (resetChanged || jumpedUp) resets++
    }
    prev = pt
  }
  return resets
}

function projectPoint(pt, includeSource = true) {
  if (!pt) return null
  const out = {
    at: pt.at,
    remainingPct: pt.remainingPct,
    usedPct: pt.usedPct,
    resetsAt: pt.resetsAt,
  }
  if (includeSource) out.source = pt.source
  return out
}

/** 挂载 Magpie 额度趋势与模型级开关开放路由。 */
export function mountMagpieRoutes(kit, api, {
  dataRoot,
  settings,
  getConfig,
  fetchImpl,
  execFileImpl,
  magpieDir,
  magpieBin,
  gatewayKey,
  now,
} = {}) {
  const { open, openWrite, readBody, query } = kit
  const settingOf = () => (typeof settings === 'function' ? settings() : api?.settings?.()) || {}
  const configOf = () => (typeof getConfig === 'function' ? getConfig() : api?.config?.()) || {}
  const fetchFn = typeof fetchImpl === 'function' ? fetchImpl : (...args) => globalThis.fetch(...args)
  const execFn = typeof execFileImpl === 'function'
    ? execFileImpl
    : (bin, args, opts) => execFileAsync(bin, args, opts)
  const nowFn = typeof now === 'function' ? now : () => Date.now()

  const resolveMagpieDir = () => {
    if (magpieDir !== undefined) return magpieDir ? String(magpieDir) : ''
    if (process.env.NODE_TEST_CONTEXT) return ''
    return join(homedir(), '.config', 'magpie')
  }

  const resolveHistoryFile = () => {
    if (typeof api?.dataDir === 'function') return api.dataDir('magpie-history.json')
    return join(dataRoot || process.cwd(), 'modules-data', 'mobile-console', 'magpie-history.json')
  }

  const resolveGateway = () => {
    const raw = settingOf().magpieGatewayUrl
    return parseLoopbackMagpieUrl(raw === undefined ? DEFAULT_MAGPIE_GATEWAY_URL : raw)
  }

  const resolveCliBin = () => {
    if (typeof magpieBin === 'string' && magpieBin.trim()) {
      return validateMagpieBin(magpieBin)
    }
    const configured = String(settingOf().magpieBin || '').trim()
    if (configured) return validateMagpieBin(configured)
    if (typeof execFileImpl === 'function') return { configured: true, bin: 'magpie' }
    const localBin = join(homedir(), '.local', 'bin', 'magpie')
    if (existsSync(localBin)) return { configured: true, bin: localBin }
    return { configured: true, bin: 'magpie' }
  }

  const checkCliReady = () => {
    const resolved = resolveCliBin()
    if (!resolved.configured || resolved.invalid) return false
    if (typeof execFileImpl === 'function') return true
    if (resolved.bin === 'magpie') {
      const pathDirs = String(process.env.PATH || '').split(process.platform === 'win32' ? ';' : ':').filter(Boolean)
      const names = process.platform === 'win32' ? ['magpie.exe', 'magpie.cmd', 'magpie'] : ['magpie']
      return pathDirs.some((d) => names.some((n) => existsSync(join(d, n))))
    }
    return existsSync(resolved.bin)
  }

  const moduleOffBody = (ep) => ({
    ok: false,
    moduleOff: true,
    message: ep?.invalid
      ? 'Magpie 网关地址非本机回环地址或格式非法，已拒绝请求'
      : '未配置本机 Magpie 网关地址（magpieGatewayUrl）',
  })

  const fetchGatewayJson = async (baseUrl, subpath, { method = 'GET', body, timeoutMs = READ_TIMEOUT_MS } = {}) => {
    const sendOnce = async (withAuth) => {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), timeoutMs)
      const headers = { accept: 'application/json' }
      const key = String(gatewayKey ?? process.env.MAGPIE_GATEWAY_KEY ?? '').trim()
      if (withAuth && key) headers.authorization = `Bearer ${key}`
      const init = { method, headers, signal: controller.signal }
      if (body !== undefined) {
        headers['content-type'] = 'application/json'
        init.body = JSON.stringify(body)
      }
      try {
        const res = await fetchFn(`${baseUrl}${subpath}`, init)
        let data = null
        try {
          data = await res.json()
        } catch {
          return { ok: false, offline: false, code: 502, httpStatus: res.status, message: 'Magpie 网关返回非 JSON 响应' }
        }
        return { ok: res.ok, offline: false, httpStatus: res.status, data }
      } catch (err) {
        if (err?.name === 'AbortError') {
          return { ok: false, offline: true, timeout: true, code: 504, message: 'Magpie 网关请求超时' }
        }
        return { ok: false, offline: true, timeout: false, code: 502, message: '无法连接本机 Magpie 网关' }
      } finally {
        clearTimeout(timer)
      }
    }

    const first = await sendOnce(false)
    if (!first.offline && (first.httpStatus === 401 || first.httpStatus === 403)) {
      const key = String(gatewayKey ?? process.env.MAGPIE_GATEWAY_KEY ?? '').trim()
      if (key) return sendOnce(true)
    }
    return first
  }

  // 2 秒只读缓震缓存 + 15 秒总览轻量摘要缓存
  let overviewCache = null
  let summaryCache = null
  const idemCache = new Map()
  let toggleQueue = Promise.resolve()

  const invalidateCaches = () => {
    overviewCache = null
    summaryCache = null
  }

  const recordRingHistory = (accounts, atMs, { force = false } = {}) => {
    if (!Array.isArray(accounts) || !accounts.length) return
    const file = resolveHistoryFile()
    const raw = readJsonSafe(file, { version: 1, series: {} })
    const series = isObj(raw?.series) ? { ...raw.series } : {}
    const atIso = new Date(atMs).toISOString()
    let dirty = false

    for (const acc of accounts) {
      for (const win of (acc.windows || [])) {
        if (win.remainingPct === null) continue
        const key = `${acc.provider}|${acc.accountLabel}|${win.name}`
        const existing = Array.isArray(series[key]) ? series[key].filter((p) => {
          const ms = Date.parse(p?.at)
          return Number.isFinite(ms) && atMs - ms <= RING_MAX_AGE_MS
        }) : []
        const last = existing[existing.length - 1]
        const lastMs = last ? Date.parse(last.at) : 0
        const minGap = force ? RING_FORCE_THROTTLE_MS : RING_THROTTLE_MS
        const changed = !last
          || Math.abs(Number(last.left) - win.remainingPct) >= 0.05
          || (last.resetsAt || null) !== (win.resetsAt || null)
        if (!last || changed || atMs - lastMs >= minGap) {
          if (last && atMs - lastMs < 5000 && !changed) continue
          existing.push({
            at: atIso,
            left: win.remainingPct,
            resetsAt: win.resetsAt || null,
          })
          series[key] = existing.slice(-RING_MAX_POINTS)
          dirty = true
        }
      }
    }

    if (!dirty) return
    const entries = Object.entries(series)
    if (entries.length > RING_MAX_SERIES) {
      entries.sort((a, b) => {
        const ta = Date.parse(a[1]?.[a[1].length - 1]?.at || 0) || 0
        const tb = Date.parse(b[1]?.[b[1].length - 1]?.at || 0) || 0
        return tb - ta
      })
    }
    try {
      writeJsonAtomic(file, {
        version: 1,
        series: Object.fromEntries(entries.slice(0, RING_MAX_SERIES)),
      })
    } catch {}
  }

  const collectOverview = async ({ bypassCache = false, recordHistory = true } = {}) => {
    const ep = resolveGateway()
    if (!ep.configured) return moduleOffBody(ep)

    const atMs = nowFn()
    if (!bypassCache && overviewCache && overviewCache.url === ep.url && atMs - overviewCache.at < CACHE_TTL_MS) {
      return overviewCache.data
    }

    const disk = loadSafeDiskState(resolveMagpieDir())
    const [quotasRes, accountsRes, modelsRes, usage7dRes, usageTodayRes] = await Promise.all([
      fetchGatewayJson(ep.url, '/v1/magpie/quotas'),
      fetchGatewayJson(ep.url, '/v1/magpie/accounts'),
      fetchGatewayJson(ep.url, '/v1/models'),
      fetchGatewayJson(ep.url, '/v1/magpie/usage?period=7d'),
      fetchGatewayJson(ep.url, '/v1/magpie/usage?period=today'),
    ])

    const gatewayOnline = [quotasRes, accountsRes, modelsRes].some((r) => !r.offline && r.ok)
    const liveModelsOk = !modelsRes.offline && modelsRes.ok && Array.isArray(modelsRes.data?.data)
    const liveQuotasOk = !quotasRes.offline && quotasRes.ok && Array.isArray(quotasRes.data?.data)

    if (!gatewayOnline && !disk.hasFiles) {
      return {
        ok: true,
        available: false,
        gatewayOnline: false,
        degraded: false,
        reason: quotasRes.timeout ? 'gateway_timeout' : 'not_installed',
        version: null,
        startedAt: null,
        fetchedAt: atMs,
        rev: 'sha1:0000000000000000',
        cliReady: checkCliReady(),
        summary: {
          providerCount: 0,
          accountCount: 0,
          healthyAccountCount: 0,
          cooldownAccountCount: 0,
          lowQuotaCount: 0,
          minRemainingPct: null,
          enabledModelCount: 0,
          totalModelCount: 0,
          todayCredits: null,
          todayCalls: null,
        },
        providers: [],
        accounts: [],
        models: [],
      }
    }

    const accMetaMap = new Map()
    if (!accountsRes.offline && accountsRes.ok && Array.isArray(accountsRes.data?.data)) {
      for (const a of accountsRes.data.data) {
        if (!isObj(a)) continue
        if (a.pin) accMetaMap.set(String(a.pin), a)
        if (a.provider && a.user) accMetaMap.set(`${a.provider}/${a.user}`, a)
      }
    }

    const usage7d = !usage7dRes.offline && usage7dRes.ok ? usage7dRes.data : null
    const usageToday = !usageTodayRes.offline && usageTodayRes.ok ? usageTodayRes.data : null
    const { byModel: usageByModel, byAccount: usageByAccount } = aggregateUsageBreakdowns(usage7d)

    const rawQuotas = liveQuotasOk ? quotasRes.data.data : disk.quotas
    const accounts = rawQuotas
      .map((q) => normalizeAccount(q, accMetaMap, usageByAccount, atMs))
      .filter(Boolean)

    const { providers, models, rev } = buildModelsAndProviders({
      liveModels: liveModelsOk ? modelsRes.data.data : [],
      liveModelsOk,
      diskState: disk,
      accounts,
      usageByModel,
      cfg: configOf(),
      api,
    })

    if (gatewayOnline && recordHistory) {
      recordRingHistory(accounts, atMs, { force: false })
    }

    const activeRem = accounts
      .filter((a) => a.on && a.minRemainingPct !== null)
      .map((a) => a.minRemainingPct)
    const minRemainingPct = activeRem.length ? Math.min(...activeRem) : null
    const cooldownAccountCount = accounts.filter((a) => ['cooldown', 'exhausted', 'error'].includes(a.status)).length
    const lowQuotaCount = accounts.filter((a) => a.on && a.minRemainingPct !== null && a.minRemainingPct <= 20).length
    const healthyAccountCount = accounts.filter((a) => a.status === 'ok').length

    const payload = {
      ok: true,
      available: gatewayOnline,
      gatewayOnline,
      degraded: !gatewayOnline && disk.hasFiles,
      reason: gatewayOnline ? null : (quotasRes.timeout ? 'gateway_timeout' : 'gateway_offline'),
      version: disk.version,
      startedAt: disk.startedAt,
      fetchedAt: atMs,
      rev,
      cliReady: checkCliReady(),
      summary: {
        providerCount: providers.length,
        accountCount: accounts.length,
        healthyAccountCount,
        cooldownAccountCount,
        lowQuotaCount,
        minRemainingPct,
        enabledModelCount: models.filter((m) => m.enabled).length,
        totalModelCount: models.length,
        todayCredits: usageToday && finiteOrNull(usageToday.credits) !== null ? round2(Number(usageToday.credits)) : null,
        todayCalls: usageToday && finiteOrNull(usageToday.calls) !== null ? Number(usageToday.calls) : null,
      },
      providers,
      accounts,
      models,
    }

    if (gatewayOnline) {
      overviewCache = { url: ep.url, at: atMs, data: payload }
    }
    return payload
  }

  open('/magpie/overview', async () => collectOverview(), { max: 60, bucket: 'magpie:overview' })

  open('/magpie/history', async (req) => {
    const ep = resolveGateway()
    if (!ep.configured) return moduleOffBody(ep)

    const q = query(req)
    const range = q.range === undefined || q.range === '' ? '7d' : String(q.range).trim()
    if (!ALLOWED_RANGES.has(range)) {
      return { ok: false, code: 400, message: 'range 仅支持 24h、7d 或 30d' }
    }
    const rawProv = q.provider === undefined ? '' : String(q.provider).trim()
    if (rawProv && !PROVIDER_RE.test(rawProv)) {
      return { ok: false, code: 400, message: 'provider 参数格式不合法' }
    }
    const providerFilter = rawProv || null

    const atMs = nowFn()
    const windowMs = range === '24h' ? 86_400_000 : range === '7d' ? 7 * 86_400_000 : 30 * 86_400_000
    const sinceMs = atMs - windowMs
    const daysParam = range === '24h' ? 2 : range === '7d' ? 7 : 30
    const usagePeriod = range === '24h' ? 'today' : range

    const qs = new URLSearchParams({ days: String(daysParam) })
    if (providerFilter) qs.set('provider', providerFilter)

    const [histRes, usageRes, quotasRes] = await Promise.all([
      fetchGatewayJson(ep.url, `/v1/magpie/quotas/history?${qs.toString()}`),
      fetchGatewayJson(ep.url, `/v1/magpie/usage?period=${usagePeriod}`),
      fetchGatewayJson(ep.url, '/v1/magpie/quotas'),
    ])

    const disk = loadSafeDiskState(resolveMagpieDir())
    const gatewayOnline = [!histRes.offline && histRes.ok, !usageRes.offline && usageRes.ok, !quotasRes.offline && quotasRes.ok].some(Boolean)

    if (!quotasRes.offline && quotasRes.ok && Array.isArray(quotasRes.data?.data)) {
      const normalizedAccs = quotasRes.data.data
        .map((item) => normalizeAccount(item, new Map(), new Map(), atMs))
        .filter(Boolean)
      recordRingHistory(normalizedAccs, atMs, { force: false })
    }

    const localRaw = readJsonSafe(resolveHistoryFile(), { version: 1, series: {} })
    const localSeriesObj = isObj(localRaw?.series) ? localRaw.series : {}

    const magpieRawList = (!histRes.offline && histRes.ok && Array.isArray(histRes.data?.data))
      ? histRes.data.data
      : disk.quotaHistory

    const bucketsMap = new Map() // seriesId -> { provider, accountLabel, windowName, magpiePts, localPts }

    for (const item of magpieRawList) {
      const prov = String(item?.provider || '').trim()
      if (!prov || (providerFilter && prov !== providerFilter)) continue
      const accountLabel = maskAccountLabel(item?.user || item?.label || item?.account) || '默认账号'
      for (const line of (Array.isArray(item?.lines) ? item.lines : [])) {
        const windowName = String(line?.name || '').trim() || 'Quota'
        const id = `${prov}|${accountLabel}|${windowName}`
        const slot = bucketsMap.get(id) || { provider: prov, accountLabel, windowName, magpiePts: [], localPts: [] }
        slot.magpiePts.push(...normalizeSeriesPoints(line?.points))
        bucketsMap.set(id, slot)
      }
    }

    for (const [key, pts] of Object.entries(localSeriesObj)) {
      const parts = key.split('|')
      if (parts.length < 3) continue
      const [prov, accLabel, ...rest] = parts
      const windowName = rest.join('|')
      if (!prov || (providerFilter && prov !== providerFilter)) continue
      const maskedAcc = maskAccountLabel(accLabel) || '默认账号'
      const id = `${prov}|${maskedAcc}|${windowName}`
      const slot = bucketsMap.get(id) || { provider: prov, accountLabel: maskedAcc, windowName, magpiePts: [], localPts: [] }
      slot.localPts.push(...normalizeSeriesPoints((Array.isArray(pts) ? pts : []).map((p) => ({ ...p, source: 'local-ring' }))))
      bucketsMap.set(id, slot)
    }

    const series = []
    for (const [id, entry] of bucketsMap.entries()) {
      const merged = mergePointLists(entry.magpiePts, entry.localPts)
      if (!merged.length) continue
      const before = merged.filter((p) => p.atMs < sinceMs)
      const baseline = before.length ? before[before.length - 1] : null
      const inWindow = merged.filter((p) => p.atMs >= sinceMs && p.atMs <= atMs)

      const hasMagpie = entry.magpiePts.length > 0
      const hasLocal = entry.localPts.length > 0
      const source = hasMagpie && hasLocal ? 'merged' : (hasMagpie ? 'magpie' : 'local-ring')

      const rems = inWindow.map((p) => p.remainingPct)
      const latestPt = inWindow[inWindow.length - 1] || baseline
      const startPt = baseline || inWindow[0] || null
      const latestRemainingPct = latestPt ? latestPt.remainingPct : null
      const startRemainingPct = startPt ? startPt.remainingPct : null
      const deltaPct = latestRemainingPct !== null && startRemainingPct !== null
        ? round2(latestRemainingPct - startRemainingPct)
        : null

      series.push({
        id,
        provider: entry.provider,
        accountLabel: entry.accountLabel,
        windowName: entry.windowName,
        source,
        baseline: projectPoint(baseline, false),
        points: inWindow.map((p) => projectPoint(p, true)),
        summary: {
          latestRemainingPct,
          startRemainingPct,
          deltaPct,
          minRemainingPct: rems.length ? Math.min(...rems) : null,
          maxRemainingPct: rems.length ? Math.max(...rems) : null,
          pointCount: inWindow.length,
          resetCount: countResets(inWindow, baseline),
        },
      })
    }

    series.sort((a, b) => a.id.localeCompare(b.id))

    const u = !usageRes.offline && usageRes.ok && isObj(usageRes.data) ? usageRes.data : null
    const consumption = u ? {
      scope: 'gateway',
      period: u.period || usagePeriod,
      bucket: u.bucket === 'hour' ? 'hour' : 'day',
      totals: {
        calls: Number(u.calls) || 0,
        errors: Number(u.errors) || 0,
        credits: finiteOrNull(u.credits) !== null ? round2(Number(u.credits)) : null,
        costUSD: finiteOrNull(u.cost) !== null ? Math.round(Number(u.cost) * 10000) / 10000 : null,
        inputTokens: Number(u.input) || 0,
        outputTokens: Number(u.output) || 0,
        cacheReadTokens: Number(u.cache_read) || 0,
      },
      buckets: (Array.isArray(u.series) ? u.series : []).map((b) => ({
        time: String(b.time || ''),
        label: String(b.label || ''),
        calls: Number(b.calls) || 0,
        errors: Number(b.errors) || 0,
        credits: finiteOrNull(b.credits) !== null ? round2(Number(b.credits)) : null,
        costUSD: finiteOrNull(b.cost) !== null ? Math.round(Number(b.cost) * 10000) / 10000 : null,
      })),
      byModel: (() => {
        const grouped = aggregateUsageBreakdowns(u).byModel
        return [...grouped.entries()]
          .map(([modelId, stats]) => {
            const idx = modelId.indexOf('/')
            return {
              modelId,
              provider: modelId.slice(0, idx),
              model: modelId.slice(idx + 1),
              ...stats,
            }
          })
          .filter((row) => !providerFilter || row.provider === providerFilter)
          .sort((a, b) => b.calls - a.calls)
      })(),
    } : null

    const available = gatewayOnline || series.length > 0
    return {
      ok: true,
      available,
      gatewayOnline,
      degraded: !gatewayOnline && series.length > 0,
      range,
      provider: providerFilter,
      since: new Date(sinceMs).toISOString(),
      until: new Date(atMs).toISOString(),
      samplingNote: 'Magpie 仅在额度读数变化时落盘采样，并由扩展端补充轻量环形观测快照；无变化时段请结合 baseline 衔接展示，勿将空点视作 0',
      series,
      consumption,
    }
  }, { max: 30, bucket: 'magpie:history' })

  openWrite('/magpie/quota/refresh', async (req) => {
    const ep = resolveGateway()
    if (!ep.configured) return moduleOffBody(ep)

    const b = await readBody(req)
    if (b && !isObj(b)) return { ok: false, code: 400, message: '请求体必须是 JSON 对象' }
    const rawProv = b?.provider === undefined ? '' : String(b.provider).trim()
    if (rawProv && !PROVIDER_RE.test(rawProv)) {
      return { ok: false, code: 400, message: 'provider 参数格式不合法' }
    }

    const subpath = rawProv
      ? `/v1/magpie/quotas/refresh?${new URLSearchParams({ provider: rawProv }).toString()}`
      : '/v1/magpie/quotas/refresh'
    const refreshRes = await fetchGatewayJson(ep.url, subpath, {
      method: 'POST',
      timeoutMs: REFRESH_TIMEOUT_MS,
    })

    if (refreshRes.offline || !refreshRes.ok) {
      return {
        ok: false,
        code: refreshRes.code || 502,
        message: refreshRes.message || '刷新 Magpie 额度失败',
      }
    }

    invalidateCaches()
    const snapshot = await collectOverview({ bypassCache: true, recordHistory: false })
    const atMs = nowFn()
    if (snapshot?.ok && snapshot.gatewayOnline) {
      recordRingHistory(snapshot.accounts, atMs, { force: true })
    }
    return {
      ...snapshot,
      refreshedAt: atMs,
      cooldownSec: 30,
    }
  }, { max: 6, bucket: 'magpie:refresh', rateMessage: '刷新额度太频繁，请稍后再试' })

  openWrite('/magpie/model/toggle', async (req) => {
    const ep = resolveGateway()
    if (!ep.configured) return moduleOffBody(ep)

    const b = await readBody(req)
    if (!isObj(b)) return { ok: false, code: 400, message: '请求体必须是 JSON 对象' }
    if (typeof b.enabled !== 'boolean') {
      return { ok: false, code: 400, message: 'enabled 必须是布尔值' }
    }
    const enabled = b.enabled
    const force = b.force === true

    const rawModelId = b.modelId === undefined ? '' : String(b.modelId).trim()
    const rawProv = b.provider === undefined ? '' : String(b.provider).trim()
    const rawModel = b.model === undefined ? '' : String(b.model).trim()

    let provider = rawProv
    let model = rawModel
    if (rawModelId) {
      if (hasControlChars(rawModelId) || /\s/.test(rawModelId)) {
        return { ok: false, code: 400, message: 'modelId 包含非法字符' }
      }
      const slash = rawModelId.indexOf('/')
      if (slash <= 0 || slash === rawModelId.length - 1) {
        return { ok: false, code: 400, message: 'modelId 格式必须为 <provider>/<model>' }
      }
      const parsedProv = rawModelId.slice(0, slash)
      const parsedModel = rawModelId.slice(slash + 1)
      if ((rawProv && rawProv !== parsedProv) || (rawModel && rawModel !== parsedModel)) {
        return { ok: false, code: 400, message: 'modelId 与 provider/model 参数不一致' }
      }
      provider = parsedProv
      model = parsedModel
    }

    if (!provider || !model || !PROVIDER_RE.test(provider) || !MODEL_NAME_RE.test(model) || model.includes('..')) {
      return { ok: false, code: 400, message: 'provider 或 model 参数格式不合法' }
    }
    const modelId = `${provider}/${model}`

    let requestId = ''
    if (b.requestId !== undefined && b.requestId !== null && b.requestId !== '') {
      if (typeof b.requestId !== 'string' || !REQUEST_ID_RE.test(b.requestId)) {
        return { ok: false, code: 400, message: 'requestId 格式不合法' }
      }
      requestId = b.requestId
      const cached = idemCache.get(requestId)
      if (cached) {
        if (nowFn() - cached.at > IDEM_TTL_MS) {
          idemCache.delete(requestId)
        } else if (cached.fingerprint !== `${modelId}|${enabled}|${force}`) {
          return { ok: false, code: 400, message: '同一 requestId 不允许复用于不同的切换参数' }
        } else {
          return { ...cached.response, idempotentReplay: true }
        }
      }
    }

    const binCheck = resolveCliBin()
    if (!binCheck.configured || binCheck.invalid) {
      return { ok: false, code: 500, message: 'Magpie CLI 路径配置不合法' }
    }

    const runMutation = async () => {
      if (requestId) {
        const cached = idemCache.get(requestId)
        if (cached) {
          if (nowFn() - cached.at > IDEM_TTL_MS) {
            idemCache.delete(requestId)
          } else if (cached.fingerprint !== `${modelId}|${enabled}|${force}`) {
            return { ok: false, code: 400, message: '同一 requestId 不允许复用于不同的切换参数' }
          } else {
            return { ...cached.response, idempotentReplay: true }
          }
        }
      }
      const before = await collectOverview({ bypassCache: true, recordHistory: false })
      if (!before.ok) return before
      if (!before.gatewayOnline) {
        return { ok: false, code: 502, message: 'Magpie 网关当前离线，暂不支持切换模型开关' }
      }

      if (b.rev !== undefined && b.rev !== null && String(b.rev) !== '' && String(b.rev) !== before.rev) {
        return { ok: false, code: 409, message: 'Magpie 模型状态已变化，请刷新后再试', rev: before.rev }
      }

      const target = before.models.find((m) => m.modelId === modelId)
      if (!target) {
        return { ok: false, code: 404, message: `Magpie 目录中未找到模型：${modelId}` }
      }

      const prevEnabled = Boolean(target.enabled)
      if (!enabled && target.inUse) {
        const hasCritical = target.disableReason?.includes('禁止直接停用')
        if (hasCritical) {
          return {
            ok: false,
            code: 400,
            reason: 'core_slot_in_use',
            canForce: false,
            referencedBySlots: target.referencedBySlots,
            message: target.disableReason,
          }
        }
        if (!force) {
          return {
            ok: false,
            code: 400,
            reason: 'model_in_use',
            canForce: true,
            referencedBySlots: target.referencedBySlots,
            message: target.disableReason,
          }
        }
      }

      if (prevEnabled === enabled) {
        const resp = {
          ok: true,
          modelId,
          provider,
          model,
          enabled,
          prevEnabled,
          changed: false,
          rev: before.rev,
          referencedBySlots: target.referencedBySlots,
          message: enabled ? `${modelId} 当前已处于启用状态` : `${modelId} 当前已处于停用状态`,
        }
        if (requestId) saveIdem(requestId, `${modelId}|${enabled}|${force}`, resp)
        return resp
      }

      const arg = `${enabled ? '+' : '-'}${model}`
      try {
        await execFn(binCheck.bin, ['provider', 'models', provider, arg], {
          timeout: CLI_TIMEOUT_MS,
          windowsHide: true,
        })
      } catch (err) {
        const msg = sanitizeErrorText(err?.stderr || err?.message) || '执行 Magpie 模型切换命令失败'
        return { ok: false, code: 502, message: msg }
      }

      invalidateCaches()
      const after = await collectOverview({ bypassCache: true, recordHistory: false })
      const updated = after.models?.find((m) => m.modelId === modelId)
      const actualEnabled = updated ? Boolean(updated.enabled) : enabled
      const resp = {
        ok: true,
        modelId,
        provider,
        model,
        enabled: actualEnabled,
        prevEnabled,
        changed: actualEnabled !== prevEnabled,
        rev: after.rev || before.rev,
        referencedBySlots: updated?.referencedBySlots || target.referencedBySlots,
        message: actualEnabled ? `已启用模型 ${modelId}` : `已停用模型 ${modelId}`,
      }
      api.log?.info?.(`手机端切换 Magpie 模型：${modelId} ${prevEnabled} -> ${actualEnabled}`)
      if (requestId) saveIdem(requestId, `${modelId}|${enabled}|${force}`, resp)
      return resp
    }

    const saveIdem = (id, fingerprint, response) => {
      if (idemCache.has(id)) idemCache.delete(id)
      while (idemCache.size >= IDEM_MAX_ENTRIES) {
        const oldest = idemCache.keys().next().value
        if (oldest === undefined) break
        idemCache.delete(oldest)
      }
      idemCache.set(id, { at: nowFn(), fingerprint, response })
    }

    const task = toggleQueue.then(runMutation, runMutation)
    toggleQueue = task.catch(() => {})
    return task
  }, { max: 20, bucket: 'magpie:model-toggle' })

  const shouldProbeInOverview = () => {
    if (!process.env.NODE_TEST_CONTEXT) return true
    if (typeof fetchImpl === 'function' || magpieDir !== undefined) return true
    const rawSettings = api?.settings?.() || {}
    const rawCfg = configOf()?.ext?.['mobile-console'] || {}
    return Object.hasOwn(rawSettings, 'magpieGatewayUrl') || Object.hasOwn(rawCfg, 'magpieGatewayUrl')
  }

  const getSummary = async () => {
    if (!shouldProbeInOverview()) return undefined
    const ep = resolveGateway()
    if (!ep.configured) return undefined
    const atMs = nowFn()
    if (summaryCache && summaryCache.url === ep.url && atMs - summaryCache.at < SUMMARY_TTL_MS) {
      return summaryCache.data
    }

    const [quotasRes, modelsRes] = await Promise.all([
      fetchGatewayJson(ep.url, '/v1/magpie/quotas', { timeoutMs: SUMMARY_TIMEOUT_MS }),
      fetchGatewayJson(ep.url, '/v1/models', { timeoutMs: SUMMARY_TIMEOUT_MS }),
    ])
    const gatewayOnline = [!quotasRes.offline && quotasRes.ok, !modelsRes.offline && modelsRes.ok].some(Boolean)
    const disk = loadSafeDiskState(resolveMagpieDir())
    if (!gatewayOnline) {
      const offlineSummary = {
        available: false,
        healthy: false,
        gatewayOnline: false,
        accountCount: disk.quotas.length,
        lowQuotaCount: 0,
        cooldownAccountCount: 0,
        minRemainingPct: null,
        enabledModelCount: 0,
        totalModelCount: 0,
        fetchedAt: null,
      }
      summaryCache = { url: ep.url, at: atMs, data: offlineSummary }
      return offlineSummary
    }

    const rawQuotas = Array.isArray(quotasRes.data?.data) ? quotasRes.data.data : []
    const accounts = rawQuotas.map((q) => normalizeAccount(q, new Map(), new Map(), atMs)).filter(Boolean)
    const activeRem = accounts.filter((a) => a.on && a.minRemainingPct !== null).map((a) => a.minRemainingPct)
    const minRemainingPct = activeRem.length ? Math.min(...activeRem) : null
    const cooldownAccountCount = accounts.filter((a) => ['cooldown', 'exhausted', 'error'].includes(a.status)).length
    const lowQuotaCount = accounts.filter((a) => a.on && a.minRemainingPct !== null && a.minRemainingPct <= 20).length
    const enabledModelCount = Array.isArray(modelsRes.data?.data) ? modelsRes.data.data.length : 0

    let totalModelCount = enabledModelCount
    const provModels = new Set(Array.isArray(modelsRes.data?.data) ? modelsRes.data.data.map((m) => m.id) : [])
    for (const p of disk.providers) {
      for (const s of (p.pickedFrom || [])) provModels.add(`${p.id}/${s}`)
      for (const s of (p.models || [])) {
        if (s !== 'all' && s !== 'none') provModels.add(`${p.id}/${s}`)
      }
    }
    if (provModels.size > totalModelCount) totalModelCount = provModels.size

    const data = {
      available: true,
      healthy: cooldownAccountCount === 0,
      gatewayOnline: true,
      accountCount: accounts.length,
      lowQuotaCount,
      cooldownAccountCount,
      minRemainingPct,
      enabledModelCount,
      totalModelCount,
      fetchedAt: atMs,
    }
    summaryCache = { url: ep.url, at: atMs, data }
    return data
  }

  const getState = () => {
    const ep = resolveGateway()
    if (ep.configured) return 'configured'
    return ep.invalid ? 'invalid' : 'off'
  }

  return {
    isConfigured: () => resolveGateway().configured,
    getState,
    getSummary,
    clearCache: invalidateCaches,
  }
}
