// 面向 mobile-console 的开放路由反向挂载（/aurabot/api/ext/mobile-console/agy/*）与总览轻量摘要。

import { SESSION_GROUPS, STYLE_MODES, WATCH_MODES } from './constants.mjs'
import { buildSettingsSummary } from './format.mjs'
import {
  attachWatchFlags,
  computeCounts,
  computePollHintSec,
  isValidConversationId,
  isWorkstationOnline,
  sanitizeText,
} from './state-machine.mjs'

const IDEM_TTL_MS = 60_000
const IDEM_MAX_ENTRIES = 128
const REQUEST_ID_RE = /^[a-zA-Z0-9._:-]{1,80}$/
const TIME_HM_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/
const WATCH_ALLOWED_FIELDS = new Set(['conversationId', 'watched', 'mode', 'note', 'requestId'])
const SETTINGS_ALLOWED_FIELDS = new Set([
  'rev',
  'pushEnabled',
  'style',
  'quietFrom',
  'quietTo',
  'autoNotifyMinMinutes',
  'staleSeconds',
  'logProactive',
])

const isPlainObject = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v))

function sendJson(api, res, status, body) {
  if (typeof api?.core?.http?.send === 'function') {
    return api.core.http.send(res, status, body, 'application/json; charset=utf-8')
  }
  if (res) {
    res.statusCode = status
    res.setHeader?.('content-type', 'application/json; charset=utf-8')
    res.end?.(JSON.stringify(body))
  }
  return body
}

function readQuery(api, req) {
  if (typeof api?.core?.http?.query === 'function') {
    try { return api.core.http.query(req) || {} } catch {}
  }
  if (req?.query && typeof req.query === 'object') return req.query
  try {
    const u = new URL(String(req?.url || '/'), 'http://127.0.0.1')
    return Object.fromEntries(u.searchParams.entries())
  } catch {
    return {}
  }
}

async function readBody(api, req) {
  if (typeof api?.core?.http?.body === 'function') {
    try { return (await api.core.http.body(req)) || {} } catch {}
  }
  if (req?.body && typeof req.body === 'object') return req.body
  return {}
}

function buildHeadline({ online, counts, attentionSessions, watchedSessions }) {
  if (!online) return '工作站离线'
  if (attentionSessions.length > 0) {
    const first = attentionSessions[0]
    return first.state === 'stale' ? `${first.title} 疑似卡死` : `${first.title} 等你拍板`
  }
  if (counts.chatWait > 0) return `${counts.chatWait} 个会话正在 chat_wait`
  if (counts.running > 0) return `${counts.running} 个会话运行中`
  if (watchedSessions.length > 0) return `盯守 ${watchedSessions.length} 个会话`
  return null
}

export function mountAgyAppRoutes(api, {
  settings,
  config,
  store,
  patchSettings,
  now = () => Date.now(),
}) {
  const getSettings = () => (typeof settings === 'function' ? settings() : settings) || {}
  const getConfig = () => (typeof config === 'function' ? config() : config) || {}
  const nowFn = typeof now === 'function' ? now : () => Date.now()
  const idemCache = new Map() // requestId -> { fp, ts, status, payload }

  function pruneIdem(ts) {
    for (const [k, v] of idemCache.entries()) {
      if (ts - v.ts > IDEM_TTL_MS) idemCache.delete(k)
    }
    while (idemCache.size > IDEM_MAX_ENTRIES) {
      const oldest = idemCache.keys().next().value
      idemCache.delete(oldest)
    }
  }

  function buildOverviewPayload() {
    const st = getSettings()
    const cfg = getConfig()
    const ts = nowFn()
    const state = store.getState()
    const online = isWorkstationOnline(state, st, ts)
    const sessions = attachWatchFlags(state.sessions, state.watchlist)
    const counts = computeCounts(sessions, state.watchlist)
    const watchedSessions = sessions.filter((s) => s.watched)
    const attentionSessions = sessions.filter((s) => s.group === 'attention')
    return {
      ok: true,
      workstationOnline: online,
      ...(state.workstationId ? { workstationId: state.workstationId } : {}),
      lastHeartbeatAt: state.lastHeartbeatAt || 0,
      pollHintSec: computePollHintSec(state.watchlist, st),
      counts,
      watchedSessions,
      attentionSessions,
      recentEvents: state.events.slice(-10).reverse(),
      settings: buildSettingsSummary(st, cfg),
      rev: store.computeSettingsRev(st),
      updatedAt: state.updatedAt || ts,
    }
  }

  /** 提供给 mobile-console GET /overview 的轻量可选摘要。 */
  async function getMobileSummary() {
    const st = getSettings()
    if (st.enabled === false) return undefined
    const ts = nowFn()
    const state = store.getState()
    const online = isWorkstationOnline(state, st, ts)
    const sessions = attachWatchFlags(state.sessions, state.watchlist)
    const counts = computeCounts(sessions, state.watchlist)
    const watchedSessions = sessions.filter((s) => s.watched)
    const attentionSessions = sessions.filter((s) => s.group === 'attention')
    return {
      workstationOnline: online,
      lastHeartbeatAt: state.lastHeartbeatAt || 0,
      runningCount: counts.running,
      chatWaitCount: counts.chatWait,
      attentionCount: counts.attention,
      watchedCount: counts.watched,
      headline: buildHeadline({ online, counts, attentionSessions, watchedSessions }),
    }
  }

  const defs = [
    {
      path: '/overview',
      opts: { max: 60, bucket: 'agy:overview' },
      handler: async () => buildOverviewPayload(),
    },
    {
      path: '/sessions',
      opts: { max: 60, bucket: 'agy:sessions' },
      handler: async (req, res) => {
        const q = readQuery(api, req)
        const group = String(q.group || 'all').trim()
        if (!SESSION_GROUPS.has(group)) {
          return sendJson(api, res, 400, { ok: false, code: 400, message: 'group 仅支持 all/active/waiting/attention/done' })
        }
        const watchedOnly = String(q.watchedOnly || '0').trim() === '1'
        const projectFilter = String(q.project || '').trim().toLowerCase()
        const limitRaw = q.limit === undefined ? 50 : Number(q.limit)
        if (!Number.isInteger(limitRaw) || limitRaw < 1 || limitRaw > 100) {
          return sendJson(api, res, 400, { ok: false, code: 400, message: 'limit 需为 1~100 的整数' })
        }

        const st = getSettings()
        const ts = nowFn()
        const state = store.getState()
        const online = isWorkstationOnline(state, st, ts)
        const all = attachWatchFlags(state.sessions, state.watchlist)
        const counts = computeCounts(all, state.watchlist)

        let filtered = all
        if (group !== 'all') filtered = filtered.filter((s) => s.group === group)
        if (watchedOnly) filtered = filtered.filter((s) => s.watched)
        if (projectFilter) filtered = filtered.filter((s) => String(s.projectName || '').toLowerCase() === projectFilter)

        return {
          ok: true,
          workstationOnline: online,
          lastHeartbeatAt: state.lastHeartbeatAt || 0,
          items: filtered.slice(0, limitRaw),
          total: filtered.length,
          counts,
          rev: store.computeRev(st),
          updatedAt: state.updatedAt || ts,
        }
      },
    },
    {
      path: '/events',
      opts: { max: 60, bucket: 'agy:events' },
      handler: async (req, res) => {
        const q = readQuery(api, req)
        const limitRaw = q.limit === undefined ? 30 : Number(q.limit)
        if (!Number.isInteger(limitRaw) || limitRaw < 1 || limitRaw > 100) {
          return sendJson(api, res, 400, { ok: false, code: 400, message: 'limit 需为 1~100 的整数' })
        }
        const after = q.after === undefined || q.after === '' ? null : Number(q.after)
        const before = q.before === undefined || q.before === '' ? null : Number(q.before)
        if ((after !== null && (!Number.isInteger(after) || after < 0)) || (before !== null && (!Number.isInteger(before) || before < 0))) {
          return sendJson(api, res, 400, { ok: false, code: 400, message: '游标必须是非负整数' })
        }

        const all = store.getState().events
        const latestSeq = all.length ? all[all.length - 1].seq : 0
        const oldestSeq = all.length ? all[0].seq : 0

        let items = all
        if (after !== null) {
          items = all.filter((e) => e.seq > after).slice(0, limitRaw)
        } else if (before !== null) {
          items = all.filter((e) => e.seq < before).slice(-limitRaw).reverse()
        } else {
          items = all.slice(-limitRaw).reverse()
        }
        const hasMore = after !== null
          ? items.length > 0 && items[items.length - 1].seq < latestSeq
          : items.length > 0 && items[items.length - 1].seq > oldestSeq

        return {
          ok: true,
          items,
          latestSeq,
          oldestSeq,
          hasMore,
        }
      },
    },
    {
      path: '/watch',
      opts: { write: true, json: true, max: 30, bucket: 'agy:watch' },
      handler: async (req, res) => {
        const body = await readBody(api, req)
        if (!isPlainObject(body)) {
          return sendJson(api, res, 400, { ok: false, code: 400, message: '请求体必须是 JSON 对象' })
        }
        for (const k of Object.keys(body)) {
          if (!WATCH_ALLOWED_FIELDS.has(k)) {
            return sendJson(api, res, 400, { ok: false, code: 400, message: `包含不支持的字段：${k}` })
          }
        }
        const cid = String(body.conversationId || '').trim()
        if (!isValidConversationId(cid)) {
          return sendJson(api, res, 400, { ok: false, code: 400, message: 'conversationId 不合法' })
        }
        if (typeof body.watched !== 'boolean') {
          return sendJson(api, res, 400, { ok: false, code: 400, message: 'watched 必须是布尔值' })
        }
        const mode = body.mode === undefined ? 'once' : String(body.mode).trim()
        if (!WATCH_MODES.has(mode)) {
          return sendJson(api, res, 400, { ok: false, code: 400, message: 'mode 仅支持 once 或 persistent' })
        }
        const note = body.note === undefined ? '' : sanitizeText(body.note, 120)
        const requestId = body.requestId === undefined ? '' : String(body.requestId).trim()
        if (requestId && !REQUEST_ID_RE.test(requestId)) {
          return sendJson(api, res, 400, { ok: false, code: 400, message: 'requestId 格式不合法' })
        }

        const ts = nowFn()
        pruneIdem(ts)
        const fp = JSON.stringify({ conversationId: cid, watched: body.watched, mode, note })
        if (requestId && idemCache.has(requestId)) {
          const hit = idemCache.get(requestId)
          if (hit.fp !== fp) {
            return sendJson(api, res, 400, { ok: false, code: 400, message: '同一 requestId 不能修改参数' })
          }
          return sendJson(api, res, hit.status, hit.payload)
        }

        const state = store.getState()
        const session = state.sessions.find((s) => s && s.id === cid)
        const existingWatch = state.watchlist.find((w) => w && w.conversationId === cid)

        if (body.watched && !session && !existingWatch) {
          return sendJson(api, res, 404, { ok: false, code: 404, message: '未找到该会话记录，请等待本机快照刷新后再试' })
        }

        const watch = body.watched
          ? store.upsertWatch({
            conversationId: cid,
            title: session?.title || existingWatch?.title || '',
            projectName: session?.projectName || existingWatch?.projectName || '',
            mode,
            source: 'app',
            note,
          })
          : store.cancelWatch(cid)

        const payload = {
          ok: true,
          watched: body.watched,
          watch,
          rev: store.computeRev(getSettings()),
        }
        if (requestId) idemCache.set(requestId, { fp, ts, status: 200, payload })
        return payload
      },
    },
    {
      path: '/settings',
      opts: { write: true, json: true, max: 20, bucket: 'agy:settings' },
      handler: async (req, res) => {
        const body = await readBody(api, req)
        if (!isPlainObject(body)) {
          return sendJson(api, res, 400, { ok: false, code: 400, message: '请求体必须是 JSON 对象' })
        }
        for (const k of Object.keys(body)) {
          if (!SETTINGS_ALLOWED_FIELDS.has(k)) {
            return sendJson(api, res, 400, { ok: false, code: 400, message: `不允许修改字段：${k}` })
          }
        }
        const curSettings = getSettings()
        const curRev = store.computeSettingsRev(curSettings)
        if (body.rev !== undefined && String(body.rev) !== curRev) {
          return sendJson(api, res, 409, {
            ok: false,
            code: 409,
            message: '设置已被其他端更新，请刷新后重试',
            rev: curRev,
          })
        }

        const patch = {}
        if (body.pushEnabled !== undefined) {
          if (typeof body.pushEnabled !== 'boolean') return sendJson(api, res, 400, { ok: false, code: 400, message: 'pushEnabled 必须是布尔值' })
          patch.pushEnabled = body.pushEnabled
        }
        if (body.logProactive !== undefined) {
          if (typeof body.logProactive !== 'boolean') return sendJson(api, res, 400, { ok: false, code: 400, message: 'logProactive 必须是布尔值' })
          patch.logProactive = body.logProactive
        }
        if (body.style !== undefined) {
          if (!STYLE_MODES.has(body.style)) return sendJson(api, res, 400, { ok: false, code: 400, message: 'style 仅支持 persona 或 direct' })
          patch.style = body.style
        }
        for (const key of ['quietFrom', 'quietTo']) {
          if (body[key] !== undefined) {
            const v = String(body[key] || '').trim()
            if (v && !TIME_HM_RE.test(v)) return sendJson(api, res, 400, { ok: false, code: 400, message: `${key} 必须是 HH:MM 或空字符串` })
            patch[key] = v
          }
        }
        if (body.autoNotifyMinMinutes !== undefined) {
          const n = Number(body.autoNotifyMinMinutes)
          if (!Number.isInteger(n) || n < 0 || n > 240) return sendJson(api, res, 400, { ok: false, code: 400, message: 'autoNotifyMinMinutes 需为 0~240 的整数' })
          patch.autoNotifyMinMinutes = n
        }
        if (body.staleSeconds !== undefined) {
          const n = Number(body.staleSeconds)
          if (!Number.isInteger(n) || n < 120 || n > 7200) return sendJson(api, res, 400, { ok: false, code: 400, message: 'staleSeconds 需为 120~7200 的整数' })
          patch.staleSeconds = n
        }

        if (typeof patchSettings === 'function' && Object.keys(patch).length > 0) {
          patchSettings(patch)
        }
        const nextSettings = getSettings()
        return {
          ok: true,
          settings: buildSettingsSummary(nextSettings, getConfig()),
          rev: store.computeSettingsRev(nextSettings),
        }
      },
    },
  ]

  let unreg = null
  const tryMount = () => {
    const mc = api.use?.('mobile-console')
    if (!mc || typeof mc.registerNamespace !== 'function') return false
    try {
      if (unreg) {
        try { unreg() } catch {}
        unreg = null
      }
      unreg = mc.registerNamespace('agy', defs, { moduleId: 'agy-console' })
      return true
    } catch (err) {
      api.log?.warn?.('Antigravity 控制台反向挂载 mobile-console 失败：', err?.message || err)
      return false
    }
  }

  tryMount()
  const offStart = api.on?.('module/start', (id) => {
    if (id === 'mobile-console') tryMount()
  })
  api.onDispose?.(() => {
    if (typeof offStart === 'function') {
      try { offStart() } catch {}
    }
    if (unreg) {
      try { unreg() } catch {}
      unreg = null
    }
  })

  return {
    getMobileSummary,
    buildOverviewPayload,
    tryMount,
  }
}
