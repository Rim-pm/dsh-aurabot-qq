// Muse 提醒面向 mobile-console 的开放路由反向挂载与总览轻量摘要。

import { CONTROL_ACTIONS, DEFAULT_BASE_URL, STYLE_MODES } from './constants.mjs'
import { formatScopeLabel, formatShanghaiHM, shanghaiCycleDate } from './format.mjs'

const OVERVIEW_TTL_MS = 2000
const OVERVIEW_TIMEOUT_MS = 2500
const SUMMARY_TTL_MS = 4000
const SUMMARY_TIMEOUT_MS = 1500
const REMINDERS_TIMEOUT_MS = 2500
const IDEM_TTL_MS = 60_000
const IDEM_MAX_ENTRIES = 128

const VALID_REMINDER_STATES = new Set(['pending', 'delivered', 'cancelled', 'expired'])
const ALLOWED_CONTROL_FIELDS = new Set([
  'action',
  'game',
  'scope',
  'reminderId',
  'delayMinutes',
  'timeOfDay',
  'remindAt',
  'reason',
  'requestId',
])
const SCOPE_RE = /^(?:all|(?:type|game|timed_subtask):.+)$/
const TIME_OF_DAY_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/
const ISO_OFFSET_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?(?:Z|[+-](?:[01]\d|2[0-3]):?[0-5]\d)$/i
const REQUEST_ID_RE = /^[a-zA-Z0-9._:-]{1,80}$/

const isPlainObject = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v))
const hasControlChars = (s) => /[\x00-\x1f\x7f]/.test(s)

function finiteOrNull(v) {
  if (v === null || v === undefined || v === '') return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

/** 脱敏并截断错误文本，防止回环地址或凭据外泄。 */
export function sanitizeErrorText(raw) {
  if (typeof raw !== 'string') return ''
  return raw
    .replace(/[\x00-\x1f\x7f]/g, ' ')
    .replace(/Bearer\s+[^\s]+/gi, 'Bearer ***')
    .replace(/https?:\/\/[^\s）)]+/gi, '[url]')
    .trim()
    .slice(0, 160)
}

function isTimeoutError(err) {
  return Boolean(
    err?.isTimeout
    || err?.name === 'AbortError'
    || /超时|timeout/i.test(String(err?.message || '')),
  )
}

function classifyOfflineMessage(err) {
  if (isTimeoutError(err)) return 'Muse 提醒本机服务响应超时'
  const msg = String(err?.message || '')
  if (/回环服务/.test(msg)) return 'Muse 提醒回环服务地址配置不合法'
  return sanitizeErrorText(msg) || '无法连接本机 Muse 提醒服务'
}

/** 与 oas-notify 保持同口径的目标脱敏摘要，绝不下发原始 QQ/群号与 baseUrl。 */
export function buildSettingsSummary(st = {}) {
  const style = STYLE_MODES.has(st?.style) ? st.style : 'persona'
  const rawTarget = String(st?.target || '').trim()
  if (rawTarget.startsWith('group:')) {
    const gid = rawTarget.slice('group:'.length).trim()
    return {
      style,
      targetKind: 'group',
      targetLabel: gid ? `群 ${gid.slice(-4)}` : '群',
    }
  }
  if (rawTarget.startsWith('private:') || /^\d{5,}$/.test(rawTarget)) {
    return {
      style,
      targetKind: 'private',
      targetLabel: '私聊',
    }
  }
  return {
    style,
    targetKind: 'private',
    targetLabel: '主人私聊',
  }
}

function readOptionalString(raw, fieldName, maxLen) {
  if (raw === undefined || raw === null || raw === '') return { ok: true, value: '' }
  if (typeof raw !== 'string' || hasControlChars(raw)) {
    return { ok: false, message: `${fieldName} 格式不合法` }
  }
  const s = raw.trim()
  if (!s) return { ok: false, message: `${fieldName} 不能为空白字符` }
  if (s.length > maxLen) {
    return { ok: false, message: `${fieldName} 长度不能超过 ${maxLen} 个字符` }
  }
  return { ok: true, value: s }
}

function validateControlBody(body) {
  if (!isPlainObject(body)) {
    return { ok: false, message: '请求体必须是 JSON 对象' }
  }
  for (const key of Object.keys(body)) {
    if (!ALLOWED_CONTROL_FIELDS.has(key)) {
      return { ok: false, message: `包含不支持的请求字段：${sanitizeErrorText(key) || 'unknown'}` }
    }
  }

  if (typeof body.action !== 'string' || hasControlChars(body.action)) {
    return { ok: false, message: 'action 格式不合法' }
  }
  const action = body.action.trim()
  if (!CONTROL_ACTIONS.has(action)) {
    return { ok: false, message: 'action 仅支持 snooze、mute_today、complete 或 resume' }
  }

  const gameRes = readOptionalString(body.game, 'game', 80)
  if (!gameRes.ok) return gameRes

  const scopeRes = readOptionalString(body.scope, 'scope', 128)
  if (!scopeRes.ok) return scopeRes
  if (scopeRes.value) {
    if (!SCOPE_RE.test(scopeRes.value)) {
      return { ok: false, message: 'scope 仅支持 all 或 type:/game:/timed_subtask: 前缀' }
    }
    if (scopeRes.value !== 'all' && !scopeRes.value.slice(scopeRes.value.indexOf(':') + 1).trim()) {
      return { ok: false, message: 'scope 目标不能为空' }
    }
  }

  const remIdRes = readOptionalString(body.reminderId, 'reminderId', 128)
  if (!remIdRes.ok) return remIdRes

  const reasonRes = readOptionalString(body.reason, 'reason', 120)
  if (!reasonRes.ok) return reasonRes
  const reason = reasonRes.value || `app_${action}`

  const reqIdRes = readOptionalString(body.requestId, 'requestId', 80)
  if (!reqIdRes.ok) return reqIdRes
  if (reqIdRes.value && !REQUEST_ID_RE.test(reqIdRes.value)) {
    return { ok: false, message: 'requestId 格式不合法' }
  }

  const hasDelay = body.delayMinutes !== undefined && body.delayMinutes !== null && body.delayMinutes !== ''
  const hasTod = body.timeOfDay !== undefined && body.timeOfDay !== null && body.timeOfDay !== ''
  const hasRemindAt = body.remindAt !== undefined && body.remindAt !== null && body.remindAt !== ''

  if (action !== 'snooze' && (hasDelay || hasTod || hasRemindAt)) {
    return { ok: false, message: '仅 snooze 动作支持 delayMinutes、timeOfDay 或 remindAt' }
  }

  let delayMinutes
  if (hasDelay) {
    if (typeof body.delayMinutes !== 'number' || !Number.isFinite(body.delayMinutes) || body.delayMinutes < 1 || body.delayMinutes > 720) {
      return { ok: false, message: 'delayMinutes 必须是 1..720 的有限数值' }
    }
    delayMinutes = body.delayMinutes
  }

  const todRes = readOptionalString(body.timeOfDay, 'timeOfDay', 16)
  if (!todRes.ok) return todRes
  if (todRes.value && !TIME_OF_DAY_RE.test(todRes.value)) {
    return { ok: false, message: 'timeOfDay 必须是 24 小时制 HH:MM 格式' }
  }

  const remindAtRes = readOptionalString(body.remindAt, 'remindAt', 64)
  if (!remindAtRes.ok) return remindAtRes
  if (remindAtRes.value) {
    if (!ISO_OFFSET_RE.test(remindAtRes.value) || !Number.isFinite(Date.parse(remindAtRes.value))) {
      return { ok: false, message: 'remindAt 必须是带时区偏移的 ISO 8601 时间' }
    }
  }

  const payload = {
    action,
    ...(gameRes.value ? { game: gameRes.value } : {}),
    ...(scopeRes.value ? { scope: scopeRes.value } : {}),
    ...(remIdRes.value ? { reminderId: remIdRes.value } : {}),
    ...(delayMinutes !== undefined ? { delayMinutes } : {}),
    ...(todRes.value ? { timeOfDay: todRes.value } : {}),
    ...(remindAtRes.value ? { remindAt: remindAtRes.value } : {}),
    reason,
  }
  const fingerprint = JSON.stringify({
    action,
    game: gameRes.value || '',
    scope: scopeRes.value || '',
    reminderId: remIdRes.value || '',
    delayMinutes: delayMinutes ?? null,
    timeOfDay: todRes.value || '',
    remindAt: remindAtRes.value || '',
    reason,
  })

  return {
    ok: true,
    payload,
    requestId: reqIdRes.value,
    fingerprint,
  }
}

function projectHealth(healthRaw, controls, pendingReminders) {
  const activeControlCount = finiteOrNull(healthRaw?.activeControlCount)
    ?? controls.filter((c) => c && c.status && c.status !== 'idle').length
  const activeSnoozeCount = finiteOrNull(healthRaw?.activeSnoozeCount)
    ?? controls.filter((c) => c && c.status === 'snoozed').length
  const pendingCount = finiteOrNull(healthRaw?.pendingCount) ?? pendingReminders.length
  return {
    pendingCount,
    activeSnoozeCount,
    activeControlCount,
    sseClients: finiteOrNull(healthRaw?.sseClients) ?? 0,
    uptimeSec: finiteOrNull(healthRaw?.uptimeSec) ?? 0,
  }
}

function activeControlsForCycle(controls, todayCycle, nowMs) {
  return (Array.isArray(controls) ? controls : []).filter((c) => {
    if (!c || !c.status || c.status === 'idle') return false
    if (c.status === 'snoozed') {
      const until = Date.parse(String(c.snoozeUntil || ''))
      return Number.isFinite(until) && until > nowMs
    }
    return !c.cycleDate || c.cycleDate === todayCycle
  })
}

function pickLatestGameSnapshot(unexpiredPending, lastReminder, todayCycle) {
  const candidates = []
  for (const r of unexpiredPending) {
    if (r?.type === 'game_unchecked' && r?.cycleDate === todayCycle) {
      candidates.push({ item: r, isPending: true })
    }
  }
  if (lastReminder?.type === 'game_unchecked' && lastReminder?.cycleDate === todayCycle) {
    candidates.push({ item: lastReminder, isPending: false })
  }
  if (!candidates.length) return null
  candidates.sort((a, b) => {
    const seqDiff = (Number(b.item.seq) || 0) - (Number(a.item.seq) || 0)
    if (seqDiff !== 0) return seqDiff
    if (a.isPending !== b.isPending) return a.isPending ? -1 : 1
    const ta = Date.parse(String(a.item.deliveredAt || a.item.createdAt || '')) || 0
    const tb = Date.parse(String(b.item.deliveredAt || b.item.createdAt || '')) || 0
    return tb - ta
  })
  return candidates[0].item
}

function computeSummaryState({
  online,
  sseConnected,
  todayCycle,
  pendingCountFromHealth,
  pendingList,
  controls,
  lastReminder,
  offlineMessage,
  nowMs,
}) {
  const unexpiredPending = (Array.isArray(pendingList) ? pendingList : []).filter((r) => {
    if (!r || (r.state && r.state !== 'pending')) return false
    const exp = Date.parse(String(r.expiresAt || ''))
    return !Number.isFinite(exp) || exp > nowMs
  })

  const activeCtrls = activeControlsForCycle(controls, todayCycle, nowMs)
  const snoozedCtrls = activeCtrls
    .filter((c) => c.status === 'snoozed')
    .sort((a, b) => Date.parse(String(a.snoozeUntil)) - Date.parse(String(b.snoozeUntil)))

  const snoozedCount = snoozedCtrls.length
  const activeControlCount = activeCtrls.length
  const nextSnoozeUntil = snoozedCtrls[0]?.snoozeUntil || null

  const snapshot = pickLatestGameSnapshot(unexpiredPending, lastReminder, todayCycle)
  const rawGames = []
  const seenGames = new Set()
  for (const g of (Array.isArray(snapshot?.data?.unchecked_games) ? snapshot.data.unchecked_games : [])) {
    const name = String(g || '').trim()
    if (!name || seenGames.has(name)) continue
    seenGames.add(name)
    rawGames.push(name)
  }

  const allOrTypeSuppressed = activeCtrls.some(
    (c) => (c.scope === 'all' || c.scope === 'type:game_unchecked') && (c.status === 'muted' || c.status === 'completed'),
  )
  const suppressedGames = new Set(
    activeCtrls
      .filter((c) => typeof c.scope === 'string' && c.scope.startsWith('game:') && (c.status === 'muted' || c.status === 'completed'))
      .map((c) => c.scope.slice(5)),
  )
  const uncheckedGames = allOrTypeSuppressed
    ? []
    : rawGames.filter((g) => !suppressedGames.has(g))

  const globalSnoozed = snoozedCtrls.some((c) => c.scope === 'all' || c.scope === 'type:game_unchecked')
  const snoozedGames = new Set(
    snoozedCtrls
      .filter((c) => typeof c.scope === 'string' && c.scope.startsWith('game:'))
      .map((c) => c.scope.slice(5)),
  )
  const unsnoozedUnchecked = globalSnoozed
    ? []
    : uncheckedGames.filter((g) => !snoozedGames.has(g))

  let activeAlert = null
  if (online && unexpiredPending.length > 0) {
    const p = [...unexpiredPending].sort((a, b) => (Number(b.seq) || 0) - (Number(a.seq) || 0))[0]
    activeAlert = {
      kind: 'pending',
      title: String(p.title || 'Muse 提醒'),
      body: String(p.body || ''),
      scope: String(p.scope || 'type:game_unchecked'),
      reminderId: String(p.reminderId || ''),
      trigger: String(p.trigger || 'muse_notify'),
    }
  } else if (unsnoozedUnchecked.length > 0 && snapshot) {
    activeAlert = {
      kind: 'unchecked',
      title: String(snapshot.title || '游戏每日还没打卡'),
      body: unsnoozedUnchecked.length < rawGames.length
        ? `${unsnoozedUnchecked.join('、')} 今天还没打卡。`
        : String(snapshot.body || `${unsnoozedUnchecked.join('、')} 今天还没打卡。`),
      scope: String(snapshot.scope || 'type:game_unchecked'),
      reminderId: snapshot.reminderId || null,
      trigger: String(snapshot.trigger || 'muse_notify'),
    }
  } else if (snoozedCtrls.length > 0) {
    const s = snoozedCtrls[0]
    const label = formatScopeLabel(s.scope)
    const hm = formatShanghaiHM(s.snoozeUntil, nowMs)
    activeAlert = {
      kind: 'snoozed',
      title: `${label}已推迟`,
      body: `已把${label}推迟到 ${hm || '指定时间'} 再提醒。`,
      scope: String(s.scope || 'type:game_unchecked'),
      reminderId: snapshot?.reminderId || lastReminder?.reminderId || null,
      trigger: 'muse_notify',
    }
  } else if (!online) {
    activeAlert = {
      kind: 'offline',
      title: 'Muse 提醒服务离线',
      body: offlineMessage || '本机 muse-notify 服务暂不可达，暂停实时提醒推送。',
      scope: 'all',
      reminderId: null,
      trigger: 'muse_notify',
    }
  }

  return {
    available: true,
    online,
    sseConnected: Boolean(sseConnected),
    cycleDate: todayCycle,
    pendingCount: online ? (pendingCountFromHealth ?? unexpiredPending.length) : 0,
    snoozedCount,
    activeControlCount,
    nextSnoozeUntil,
    uncheckedGames,
    activeAlert,
    updatedAt: nowMs,
  }
}

/** 构造 Muse 提醒手机控制台开放路由与总览轻量摘要控制器。 */
export function createMuseAppController({
  api,
  settings,
  store,
  client,
  consumer,
  now,
} = {}) {
  const getSettings = () => (typeof settings === 'function' ? settings() : settings) || {}
  const nowFn = typeof now === 'function' ? now : () => Date.now()
  const baseUrlKey = () => String(getSettings().baseUrl || DEFAULT_BASE_URL).trim()

  async function readBody(req) {
    if (typeof api?.core?.http?.body === 'function') {
      try {
        const parsed = await api.core.http.body(req)
        if (parsed !== undefined) return parsed
      } catch {}
    }
    if (req && req.body !== undefined) return req.body
    if (typeof req?.on !== 'function') return {}
    return new Promise((resolve) => {
      const chunks = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => {
        try {
          const text = Buffer.concat(chunks).toString('utf8').trim()
          resolve(text ? JSON.parse(text) : {})
        } catch {
          resolve(null)
        }
      })
      req.on('error', () => resolve({}))
    })
  }

  function query(req) {
    if (typeof api?.core?.http?.query === 'function') {
      try { return api.core.http.query(req) || {} } catch {}
    }
    if (req?.query && typeof req.query === 'object') return req.query
    try {
      const url = new URL(String(req?.url || ''), 'http://127.0.0.1')
      return Object.fromEntries(url.searchParams.entries())
    } catch {
      return {}
    }
  }

  let overviewCache = null
  let overviewInFlight = null
  let summaryCache = null
  let summaryInFlight = null
  const idemCache = new Map()
  const inFlightIdem = new Map()

  function invalidateCaches() {
    overviewCache = null
    summaryCache = null
  }

  function pruneIdem(atMs) {
    for (const [k, v] of idemCache.entries()) {
      if (atMs - v.at > IDEM_TTL_MS) idemCache.delete(k)
    }
  }

  function saveIdem(requestId, fingerprint, response, atMs) {
    if (idemCache.has(requestId)) idemCache.delete(requestId)
    while (idemCache.size >= IDEM_MAX_ENTRIES) {
      const oldest = idemCache.keys().next().value
      if (oldest === undefined) break
      idemCache.delete(oldest)
    }
    idemCache.set(requestId, { at: atMs, fingerprint, response })
  }

  async function fetchOverview() {
    const st = getSettings()
    const atMs = nowFn()
    if (st.enabled === false) {
      return {
        ok: true,
        moduleOff: true,
        reason: 'Muse 提醒消费已关闭',
        online: false,
        degraded: false,
        sseConnected: false,
        lastError: '',
        cycleDate: shanghaiCycleDate(atMs),
        health: null,
        controls: [],
        pendingReminders: [],
        lastReminder: null,
        updatedAt: atMs,
      }
    }

    const urlKey = baseUrlKey()
    if (overviewCache && overviewCache.url === urlKey && atMs - overviewCache.at < OVERVIEW_TTL_MS) {
      return overviewCache.data
    }
    if (overviewInFlight && overviewInFlight.url === urlKey) {
      return overviewInFlight.promise
    }

    const run = async () => {
      const rt = consumer.getRuntimeStatus()
      const settingsSummary = buildSettingsSummary(getSettings())
      const [healthRes, ctrlRes, pendingRes] = await Promise.allSettled([
        client.getHealth({ timeoutMs: OVERVIEW_TIMEOUT_MS }),
        client.getControls({ timeoutMs: OVERVIEW_TIMEOUT_MS }),
        client.getPending({ timeoutMs: OVERVIEW_TIMEOUT_MS }),
      ])
      const finishMs = nowFn()

      if (healthRes.status === 'fulfilled') {
        const healthRaw = healthRes.value || {}
        const controls = ctrlRes.status === 'fulfilled' && Array.isArray(ctrlRes.value?.controls)
          ? ctrlRes.value.controls
          : (Array.isArray(rt.activeControls) ? rt.activeControls : [])
        if (ctrlRes.status === 'fulfilled' && Array.isArray(ctrlRes.value?.controls)) {
          store.setControls(controls)
        }
        const pendingReminders = pendingRes.status === 'fulfilled' && Array.isArray(pendingRes.value?.reminders)
          ? pendingRes.value.reminders
          : []
        const payload = {
          ok: true,
          moduleOff: false,
          online: true,
          degraded: false,
          sseConnected: Boolean(rt.sseConnected),
          lastError: sanitizeErrorText(rt.lastError),
          cycleDate: String(healthRaw.cycleDate || ctrlRes.value?.cycleDate || pendingRes.value?.cycleDate || shanghaiCycleDate(finishMs)),
          health: projectHealth(healthRaw, controls, pendingReminders),
          controls,
          pendingReminders,
          lastReminder: rt.lastReminder || null,
          settingsSummary,
          updatedAt: finishMs,
        }
        overviewCache = { url: urlKey, at: finishMs, data: payload }
        return payload
      }

      const reason = healthRes.reason
      return {
        ok: true,
        moduleOff: false,
        online: false,
        degraded: true,
        message: classifyOfflineMessage(reason),
        sseConnected: Boolean(rt.sseConnected),
        lastError: sanitizeErrorText(rt.lastError || reason?.message || ''),
        cycleDate: shanghaiCycleDate(finishMs),
        health: null,
        controls: Array.isArray(rt.activeControls) ? rt.activeControls : [],
        pendingReminders: [],
        lastReminder: rt.lastReminder || null,
        settingsSummary,
        updatedAt: finishMs,
      }
    }

    const promise = run().finally(() => {
      if (overviewInFlight?.promise === promise) overviewInFlight = null
    })
    overviewInFlight = { url: urlKey, promise }
    return promise
  }

  async function getMobileSummary() {
    const st = getSettings()
    if (st.enabled === false) return undefined

    const atMs = nowFn()
    const urlKey = baseUrlKey()
    const rt = consumer.getRuntimeStatus()
    const cacheStateKey = `${urlKey}|${rt.lastReminder?.reminderId || ''}|${Boolean(rt.sseConnected)}`

    if (summaryCache && summaryCache.key === cacheStateKey && atMs - summaryCache.at < SUMMARY_TTL_MS) {
      return summaryCache.data
    }
    if (summaryInFlight && summaryInFlight.key === cacheStateKey) {
      return summaryInFlight.promise
    }

    const run = async () => {
      const freshRt = consumer.getRuntimeStatus()
      const [healthRes, ctrlRes] = await Promise.allSettled([
        client.getHealth({ timeoutMs: SUMMARY_TIMEOUT_MS }),
        client.getControls({ timeoutMs: SUMMARY_TIMEOUT_MS }),
      ])

      const online = healthRes.status === 'fulfilled'
      const healthRaw = online ? (healthRes.value || {}) : null
      let controls = Array.isArray(freshRt.activeControls) ? freshRt.activeControls : []
      if (ctrlRes.status === 'fulfilled' && Array.isArray(ctrlRes.value?.controls)) {
        controls = ctrlRes.value.controls
        store.setControls(controls)
      }

      let pendingList = []
      const pendingCountFromHealth = online ? finiteOrNull(healthRaw?.pendingCount) : 0
      if (online && (pendingCountFromHealth === null || pendingCountFromHealth > 0)) {
        const nowCheck = nowFn()
        if (overviewCache && overviewCache.url === urlKey && nowCheck - overviewCache.at < OVERVIEW_TTL_MS) {
          pendingList = Array.isArray(overviewCache.data?.pendingReminders) ? overviewCache.data.pendingReminders : []
        } else {
          try {
            const pRes = await client.getPending({ timeoutMs: SUMMARY_TIMEOUT_MS })
            pendingList = Array.isArray(pRes?.reminders) ? pRes.reminders : []
          } catch {}
        }
      }

      const finishMs = nowFn()
      const todayCycle = String(
        (online && healthRaw?.cycleDate)
        || (ctrlRes.status === 'fulfilled' && ctrlRes.value?.cycleDate)
        || shanghaiCycleDate(finishMs),
      )

      const summary = computeSummaryState({
        online,
        sseConnected: freshRt.sseConnected,
        todayCycle,
        pendingCountFromHealth,
        pendingList,
        controls,
        lastReminder: freshRt.lastReminder || null,
        offlineMessage: online ? '' : classifyOfflineMessage(healthRes.reason),
        nowMs: finishMs,
      })

      if (online) {
        summaryCache = { key: cacheStateKey, at: finishMs, data: summary }
      }
      return summary
    }

    const promise = run().finally(() => {
      if (summaryInFlight?.promise === promise) summaryInFlight = null
    })
    summaryInFlight = { key: cacheStateKey, promise }
    return promise
  }

  const defs = [
    {
      path: '/overview',
      opts: { max: 60, bucket: 'muse-notify:overview' },
      handler: () => fetchOverview(),
    },
    {
      path: '/reminders',
      opts: { max: 60, bucket: 'muse-notify:reminders' },
      handler: async (req) => {
        if (getSettings().enabled === false) {
          return { ok: false, moduleOff: true, message: 'Muse 提醒消费已关闭' }
        }
        const q = query(req)
        const rawState = q.state === undefined ? '' : String(q.state).trim()
        if (rawState && !VALID_REMINDER_STATES.has(rawState)) {
          return { ok: false, code: 400, message: 'state 仅支持 pending、delivered、cancelled 或 expired' }
        }
        const parsedLimit = q.limit !== undefined && q.limit !== '' ? Number(q.limit) : NaN
        const limit = Number.isFinite(parsedLimit) ? Math.min(100, Math.max(1, Math.trunc(parsedLimit))) : 30

        const rt = consumer.getRuntimeStatus()
        const recent = Array.isArray(rt.recentDelivered) ? rt.recentDelivered : []

        try {
          const res = await client.listReminders({
            state: rawState || undefined,
            limit,
            timeoutMs: REMINDERS_TIMEOUT_MS,
          })
          const byId = new Map(
            recent.filter((x) => x?.reminderId).map((x) => [String(x.reminderId), x]),
          )
          const rawItems = Array.isArray(res?.reminders) ? res.reminders : []
          const items = rawItems
            .filter((r) => !rawState || !r?.state || r.state === rawState)
            .slice(0, limit)
            .map((r) => {
              const hit = r?.reminderId ? byId.get(String(r.reminderId)) : null
              if (!hit) return r
              return {
                ...r,
                ...(hit.sentText ? { sentText: hit.sentText } : {}),
                ...(hit.style ? { style: hit.style } : {}),
              }
            })
          return { ok: true, online: true, degraded: false, items }
        } catch (err) {
          const items = recent
            .map((item) => ({ ...item, state: item?.state || 'delivered' }))
            .filter((item) => !rawState || item.state === rawState)
            .slice(0, limit)
          return {
            ok: true,
            online: false,
            degraded: true,
            message: classifyOfflineMessage(err),
            items,
          }
        }
      },
    },
    {
      path: '/control',
      opts: { write: true, json: true, max: 30, bucket: 'muse-notify:control' },
      handler: async (req) => {
        if (getSettings().enabled === false) {
          return { ok: false, moduleOff: true, message: 'Muse 提醒消费已关闭' }
        }
        const body = await readBody(req)
        const parsed = validateControlBody(body)
        if (!parsed.ok) {
          return { ok: false, code: 400, message: parsed.message }
        }

        const { payload, requestId, fingerprint } = parsed
        const atMs = nowFn()
        pruneIdem(atMs)

        if (requestId) {
          const running = inFlightIdem.get(requestId)
          if (running) {
            if (running.fingerprint !== fingerprint) {
              return { ok: false, code: 400, message: '同一 requestId 不允许复用于不同的控制参数' }
            }
            const res = await running.promise
            return res?.ok ? { ...res, idempotentReplay: true } : res
          }

          const cached = idemCache.get(requestId)
          if (cached) {
            if (cached.fingerprint !== fingerprint) {
              return { ok: false, code: 400, message: '同一 requestId 不允许复用于不同的控制参数' }
            }
            return { ...cached.response, idempotentReplay: true }
          }
        }

        const execControl = async () => {
          try {
            const r = await consumer.applyControl(payload)
            if (!r || r.ok === false) {
              return { ok: false, code: 400, message: sanitizeErrorText(r?.error || r?.message) || '控制参数不合法' }
            }
            invalidateCaches()
            const resp = {
              ok: true,
              action: payload.action,
              cycleDate: String(r.cycleDate || r.control?.cycleDate || shanghaiCycleDate(nowFn())),
              control: r.control || null,
              cancelledReminderIds: Array.isArray(r.cancelledReminderIds) ? r.cancelledReminderIds : [],
              message: String(r.message || ''),
              idempotentReplay: false,
            }
            if (requestId) saveIdem(requestId, fingerprint, resp, nowFn())
            return resp
          } catch (err) {
            if (err?.status === 404) {
              return { ok: false, code: 404, message: '未找到该条提醒或已过期' }
            }
            if (err?.status === 400) {
              const detail = err?.data?.error || err?.data?.message || err?.message
              return { ok: false, code: 400, message: sanitizeErrorText(detail) || '控制参数不合法' }
            }
            if (isTimeoutError(err)) {
              return { ok: false, code: 504, message: 'Muse 提醒本机服务响应超时' }
            }
            return { ok: false, code: 502, message: classifyOfflineMessage(err) }
          }
        }

        if (!requestId) return execControl()

        const promise = execControl().finally(() => {
          if (inFlightIdem.get(requestId)?.promise === promise) {
            inFlightIdem.delete(requestId)
          }
        })
        inFlightIdem.set(requestId, { fingerprint, promise })
        return promise
      },
    },
  ]

  return {
    defs,
    getMobileSummary,
    invalidateCaches,
  }
}

export function createMuseAppRouteDefs(deps) {
  return createMuseAppController(deps).defs
}

/** 将 Muse 提醒路由反向挂载到 mobile-console（处理乱序启动与销毁注销）。 */
export function mountMuseAppRoutes(api, deps = {}) {
  const ctrl = createMuseAppController({ api, ...deps })

  const attach = () => {
    const mc = api?.use?.('mobile-console')
    if (typeof mc?.registerNamespace !== 'function') return false
    mc.registerNamespace('muse-notify', ctrl.defs, { moduleId: 'muse-notify' })
    return true
  }

  const mounted = attach()
  api?.on?.('module/start', (id) => {
    if (id === 'mobile-console') attach()
  })
  api?.onDispose?.(() => {
    try { api?.use?.('mobile-console')?.unregisterNamespace?.('muse-notify') } catch {}
  })

  return {
    mounted,
    getMobileSummary: ctrl.getMobileSummary,
    invalidateCaches: ctrl.invalidateCaches,
  }
}
