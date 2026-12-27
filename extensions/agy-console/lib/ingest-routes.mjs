// 上报路由（/aurabot/api/ext/agy-console/ingest/*）：独立 Bearer 校验、IP 限流与状态机联动。

import { createHash, timingSafeEqual } from 'node:crypto'
import { EVENT_TYPES, WATCH_MODES } from './constants.mjs'
import {
  computePollHintSec,
  evaluateSnapshot,
  isValidConversationId,
  normalizeSession,
  sanitizeText,
} from './state-machine.mjs'

function sha256(text) {
  return createHash('sha256').update(String(text || ''), 'utf8').digest()
}

function tokenEquals(a, b) {
  if (!a || !b) return false
  return timingSafeEqual(sha256(a), sha256(b))
}

function bearerOf(req) {
  const raw = String(req?.headers?.authorization || '').trim()
  if (!raw) return ''
  const m = /^bearer\s+(.+)$/i.exec(raw)
  return m ? m[1].trim() : ''
}

function ipOf(req) {
  const xff = String(req?.headers?.['x-forwarded-for'] || '').split(',')[0].trim()
  return xff || String(req?.socket?.remoteAddress || req?.connection?.remoteAddress || 'local')
}

async function readJsonBody(api, req) {
  if (typeof api?.core?.http?.body === 'function') {
    try { return (await api.core.http.body(req)) || {} } catch {}
  }
  if (req?.body && typeof req.body === 'object') return req.body
  return {}
}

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

// 双宿主兼容：本 fork 要求传 { access: 'open' } 跳过本机闸，原版上游不认该参数。
function registerOpenRoute(api, path, handler) {
  try {
    return api.route(path, handler, { access: 'open' })
  } catch (error) {
    if (String(error?.message || '').includes('access')) {
      return api.route(path, handler)
    }
    throw error
  }
}

export function mountIngestRoutes({
  api,
  settings,
  store,
  notifier,
  now = () => Date.now(),
}) {
  const getSettings = () => (typeof settings === 'function' ? settings() : settings) || {}
  const nowFn = typeof now === 'function' ? now : () => Date.now()
  const hits = new Map()

  const allowRate = (bucket, req, max) => {
    const key = `${bucket}:${ipOf(req)}`
    const ts = nowFn()
    const list = (hits.get(key) || []).filter((t) => ts - t < 60_000)
    if (list.length >= max) {
      hits.set(key, list)
      return { ok: false, retryAfter: Math.max(1, Math.ceil((list[0] + 60_000 - ts) / 1000)) }
    }
    list.push(ts)
    hits.set(key, list)
    return { ok: true }
  }

  const guard = (bucket, max, handler) => async (req, res) => {
    const st = getSettings()
    const expected = String(st.ingestToken || '').trim()
    if (!expected || !tokenEquals(bearerOf(req), expected)) {
      return sendJson(api, res, 401, { ok: false, code: 401, message: expected ? '上报密钥错误' : '未配置上报密钥，已拒绝接入' })
    }
    if (req?.method && req.method !== 'POST') {
      return sendJson(api, res, 400, { ok: false, code: 400, message: '需要 POST 请求' })
    }
    const ctype = String(req?.headers?.['content-type'] || '')
    if (ctype && !/^application\/json(?:\s*;|$)/i.test(ctype)) {
      return sendJson(api, res, 400, { ok: false, code: 400, message: '需要 application/json' })
    }
    if (st.enabled === false) {
      return sendJson(api, res, 503, { ok: false, code: 503, message: 'Antigravity 控制台已关闭' })
    }
    const gate = allowRate(bucket, req, max)
    if (!gate.ok) {
      return sendJson(api, res, 429, { ok: false, code: 429, message: '上报过于频繁', retryAfter: gate.retryAfter })
    }
    const body = await readJsonBody(api, req)
    const out = await handler(body, st)
    return sendJson(api, res, out.httpStatus || 200, out.payload)
  }

  const offs = []

  // 1. 周期快照上报
  offs.push(registerOpenRoute(api, '/ingest/snapshot', guard('ingest:snapshot', 60, async (body, st) => {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return { httpStatus: 400, payload: { ok: false, code: 400, message: '请求体必须是 JSON 对象' } }
    }
    if (body.sessions !== undefined && !Array.isArray(body.sessions)) {
      return { httpStatus: 400, payload: { ok: false, code: 400, message: 'sessions 必须是数组' } }
    }
    const ts = nowFn()
    const rawSessions = Array.isArray(body.sessions) ? body.sessions : []
    const normalized = rawSessions
      .map((item) => normalizeSession(item, ts))
      .filter(Boolean)
      .sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0))
      .slice(0, 100)

    const curState = store.getState()
    const evResult = evaluateSnapshot({
      prevSessions: curState.sessions,
      nextSessions: normalized,
      watchlist: curState.watchlist,
      pendingIdle: curState.pendingIdle,
      notifiedStates: curState.notifiedStates,
      settings: st,
      now: ts,
    })

    store.setSnapshot({
      workstationId: sanitizeText(body.workstationId || curState.workstationId || 'win-main', 64),
      lastHeartbeatAt: ts,
      sessions: normalized,
      pendingIdle: evResult.pendingIdle,
      notifiedStates: evResult.notifiedStates,
      updatedAt: ts,
    })

    for (const cid of evResult.triggeredWatchIds) {
      store.markWatchTriggered(cid, ts)
    }

    for (const ev of evResult.events) {
      if (store.hasDedupe(ev.eventId, ts)) continue
      store.markDedupe(ev.eventId, ts)
      await notifier.deliverEvent(ev)
    }

    const latest = store.getState()
    return {
      payload: {
        ok: true,
        serverTime: ts,
        watchedIds: store.getWatchingIds(),
        pollHintSec: computePollHintSec(latest.watchlist, st),
        rev: store.computeRev(st),
      },
    }
  })))

  // 2. 会话内显式开启/取消盯守
  offs.push(registerOpenRoute(api, '/ingest/watch', guard('ingest:watch', 30, async (body, st) => {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return { httpStatus: 400, payload: { ok: false, code: 400, message: '请求体必须是 JSON 对象' } }
    }
    const action = String(body.action || 'watch').trim()
    if (action !== 'watch' && action !== 'unwatch') {
      return { httpStatus: 400, payload: { ok: false, code: 400, message: 'action 仅支持 watch 或 unwatch' } }
    }
    const cid = String(body.conversationId || body.session?.id || '').trim()
    if (!isValidConversationId(cid)) {
      return { httpStatus: 400, payload: { ok: false, code: 400, message: 'conversationId 不合法' } }
    }
    const ts = nowFn()
    let sessionObj = null
    if (body.session && typeof body.session === 'object') {
      sessionObj = normalizeSession({ ...body.session, id: cid }, ts)
      if (sessionObj) store.mergeSession(sessionObj)
    }

    if (action === 'unwatch') {
      const watch = store.cancelWatch(cid)
      return {
        payload: {
          ok: true,
          watched: false,
          watch,
          watchedIds: store.getWatchingIds(),
          pollHintSec: computePollHintSec(store.getState().watchlist, st),
        },
      }
    }

    const modeRaw = String(body.mode || 'once').trim()
    const mode = WATCH_MODES.has(modeRaw) ? modeRaw : 'once'
    const existing = store.getState().sessions.find((s) => s && s.id === cid)
    const watch = store.upsertWatch({
      conversationId: cid,
      title: sanitizeText(body.title || sessionObj?.title || existing?.title || '', 80),
      projectName: sanitizeText(body.projectName || sessionObj?.projectName || existing?.projectName || '', 48),
      mode,
      source: 'cli',
      note: sanitizeText(body.note || '', 120),
    })
    return {
      payload: {
        ok: true,
        watched: true,
        watch,
        watchedIds: store.getWatchingIds(),
        pollHintSec: computePollHintSec(store.getState().watchlist, st),
      },
    }
  })))

  // 3. 单次显式提醒直推（按 eventId 幂等去重）
  offs.push(registerOpenRoute(api, '/ingest/notify', guard('ingest:notify', 20, async (body) => {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return { httpStatus: 400, payload: { ok: false, code: 400, message: '请求体必须是 JSON 对象' } }
    }
    const eventId = String(body.eventId || '').trim()
    if (!isValidConversationId(eventId)) {
      return { httpStatus: 400, payload: { ok: false, code: 400, message: 'eventId 必填且格式需合法' } }
    }
    const ts = nowFn()
    if (store.hasDedupe(eventId, ts)) {
      return {
        payload: {
          ok: true,
          eventId,
          deduplicated: true,
          delivered: false,
          deliveryStatus: 'deduplicated',
        },
      }
    }

    const cid = String(body.conversationId || '').trim()
    if (cid && !isValidConversationId(cid)) {
      return { httpStatus: 400, payload: { ok: false, code: 400, message: 'conversationId 格式不合法' } }
    }
    const evTypeRaw = String(body.eventType || 'manual_notify').trim()
    const eventType = EVENT_TYPES.has(evTypeRaw) ? evTypeRaw : 'manual_notify'
    const existing = cid ? store.getState().sessions.find((s) => s && s.id === cid) : null

    const ev = {
      eventId,
      conversationId: cid,
      title: sanitizeText(body.title || existing?.title || 'Antigravity 会话', 80),
      projectName: sanitizeText(body.projectName || existing?.projectName || '', 48),
      eventType,
      durationSec: Number.isFinite(Number(body.durationSec)) ? Math.max(0, Math.round(Number(body.durationSec))) : undefined,
      summary: sanitizeText(body.summary || '', 120),
      createdAt: ts,
    }

    store.markDedupe(eventId, ts)
    if (cid && (eventType === 'completed' || eventType === 'cancelled')) {
      store.markWatchTriggered(cid, ts)
    }
    const res = await notifier.deliverEvent(ev)
    return {
      payload: {
        ok: true,
        eventId,
        deduplicated: false,
        delivered: res.delivered,
        deliveryStatus: res.deliveryStatus,
        style: res.style,
      },
    }
  })))

  api.onDispose?.(() => {
    for (const off of offs) {
      try { off?.() } catch {}
    }
  })

  return { mounted: true }
}
