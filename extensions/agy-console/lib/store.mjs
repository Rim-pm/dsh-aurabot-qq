// 本地轻量状态持久化：原子写入 state.json，维护快照、盯守表、事件流水与去重缓存。

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const MAX_SESSIONS = 100
const MAX_WATCHLIST = 100
const MAX_EVENTS = 200
const DEDUPE_TTL_MS = 24 * 60 * 60 * 1000
const MAX_DEDUPE = 500

function defaultState() {
  return {
    workstationId: '',
    lastHeartbeatAt: 0,
    sessions: [],
    watchlist: [],
    events: [],
    nextSeq: 1,
    dedupe: {},
    pendingIdle: {},
    notifiedStates: {},
    updatedAt: 0,
  }
}

export function createAgyStore({ dataDir, now = () => Date.now() }) {
  const dirOf = () => (typeof dataDir === 'function' ? dataDir() : String(dataDir || ''))
  const stateFile = () => join(dirOf(), 'state.json')
  const nowFn = typeof now === 'function' ? now : () => Date.now()

  let state = defaultState()

  function pruneDedupe(ts = nowFn()) {
    const out = {}
    const entries = Object.entries(state.dedupe || {})
      .filter(([, at]) => Number.isFinite(Number(at)) && ts - Number(at) < DEDUPE_TTL_MS)
      .sort((a, b) => Number(b[1]) - Number(a[1]))
      .slice(0, MAX_DEDUPE)
    for (const [k, v] of entries) out[k] = Number(v)
    state.dedupe = out
  }

  function load() {
    const file = stateFile()
    if (!file || !existsSync(file)) {
      state = defaultState()
      return state
    }
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'))
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        state = {
          workstationId: String(parsed.workstationId || ''),
          lastHeartbeatAt: Number.isFinite(Number(parsed.lastHeartbeatAt)) ? Number(parsed.lastHeartbeatAt) : 0,
          sessions: Array.isArray(parsed.sessions) ? parsed.sessions.slice(0, MAX_SESSIONS) : [],
          watchlist: Array.isArray(parsed.watchlist) ? parsed.watchlist.slice(0, MAX_WATCHLIST) : [],
          events: Array.isArray(parsed.events) ? parsed.events.slice(-MAX_EVENTS) : [],
          nextSeq: Number.isInteger(parsed.nextSeq) && parsed.nextSeq >= 1 ? parsed.nextSeq : 1,
          dedupe: parsed.dedupe && typeof parsed.dedupe === 'object' && !Array.isArray(parsed.dedupe) ? parsed.dedupe : {},
          pendingIdle: parsed.pendingIdle && typeof parsed.pendingIdle === 'object' && !Array.isArray(parsed.pendingIdle) ? parsed.pendingIdle : {},
          notifiedStates: parsed.notifiedStates && typeof parsed.notifiedStates === 'object' && !Array.isArray(parsed.notifiedStates) ? parsed.notifiedStates : {},
          updatedAt: Number.isFinite(Number(parsed.updatedAt)) ? Number(parsed.updatedAt) : 0,
        }
        pruneDedupe(nowFn())
      }
    } catch {
      state = defaultState()
    }
    return state
  }

  function save() {
    const dir = dirOf()
    if (!dir) return
    mkdirSync(dir, { recursive: true })
    const dest = stateFile()
    const tmp = `${dest}.${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', 'utf8')
    renameSync(tmp, dest)
  }

  function getState() {
    return state
  }

  function setSnapshot({ workstationId, lastHeartbeatAt, sessions, pendingIdle, notifiedStates, updatedAt }) {
    if (workstationId !== undefined) state.workstationId = String(workstationId || '').slice(0, 64)
    if (Number.isFinite(Number(lastHeartbeatAt))) state.lastHeartbeatAt = Number(lastHeartbeatAt)
    if (Array.isArray(sessions)) state.sessions = sessions.slice(0, MAX_SESSIONS)
    if (pendingIdle && typeof pendingIdle === 'object') state.pendingIdle = pendingIdle
    if (notifiedStates && typeof notifiedStates === 'object') state.notifiedStates = notifiedStates
    state.updatedAt = Number.isFinite(Number(updatedAt)) ? Number(updatedAt) : nowFn()
    save()
    return state
  }

  function mergeSession(session) {
    if (!session || typeof session !== 'object' || !session.id) return state.sessions
    const id = String(session.id)
    const rest = state.sessions.filter((item) => item && item.id !== id)
    state.sessions = [session, ...rest]
      .sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0))
      .slice(0, MAX_SESSIONS)
    state.updatedAt = nowFn()
    save()
    return state.sessions
  }

  function upsertWatch({ conversationId, title = '', projectName = '', mode = 'once', source = 'app', note = '' }) {
    const cid = String(conversationId || '').trim()
    if (!cid) return null
    const ts = nowFn()
    const existing = state.watchlist.find((w) => w && w.conversationId === cid)
    const entry = {
      conversationId: cid,
      title: String(title || existing?.title || cid.slice(0, 8)),
      projectName: String(projectName || existing?.projectName || ''),
      mode: mode === 'persistent' ? 'persistent' : 'once',
      source: ['app', 'qq', 'cli'].includes(source) ? source : 'app',
      status: 'watching',
      ...(note ? { note: String(note).slice(0, 120) } : existing?.note ? { note: existing.note } : {}),
      createdAt: existing?.status === 'watching' && existing.createdAt ? existing.createdAt : ts,
      updatedAt: ts,
    }
    const rest = state.watchlist.filter((w) => w && w.conversationId !== cid)
    state.watchlist = [entry, ...rest].slice(0, MAX_WATCHLIST)
    state.updatedAt = ts
    save()
    return entry
  }

  function cancelWatch(conversationId) {
    const cid = String(conversationId || '').trim()
    if (!cid) return null
    const existing = state.watchlist.find((w) => w && w.conversationId === cid)
    if (!existing) return null
    const ts = nowFn()
    const updated = { ...existing, status: 'cancelled', updatedAt: ts }
    state.watchlist = [updated, ...state.watchlist.filter((w) => w && w.conversationId !== cid)].slice(0, MAX_WATCHLIST)
    delete state.pendingIdle[cid]
    delete state.notifiedStates[cid]
    state.updatedAt = ts
    save()
    return updated
  }

  function markWatchTriggered(conversationId, ts = nowFn()) {
    const cid = String(conversationId || '').trim()
    if (!cid) return null
    const existing = state.watchlist.find((w) => w && w.conversationId === cid)
    if (!existing || existing.status !== 'watching') return null
    if (existing.mode !== 'once') return existing
    const updated = { ...existing, status: 'triggered', updatedAt: ts, triggeredAt: ts }
    state.watchlist = [updated, ...state.watchlist.filter((w) => w && w.conversationId !== cid)].slice(0, MAX_WATCHLIST)
    state.updatedAt = ts
    save()
    return updated
  }

  function getWatchingIds() {
    return state.watchlist.filter((w) => w && w.status === 'watching').map((w) => w.conversationId)
  }

  function appendEvent(ev) {
    const ts = Number.isFinite(Number(ev?.createdAt)) ? Number(ev.createdAt) : nowFn()
    const seq = state.nextSeq
    state.nextSeq = seq + 1
    const entry = {
      seq,
      eventId: String(ev?.eventId || `agy_${seq}_${ts}`),
      conversationId: String(ev?.conversationId || ''),
      title: String(ev?.title || ''),
      projectName: String(ev?.projectName || ''),
      eventType: String(ev?.eventType || 'completed'),
      summary: String(ev?.summary || ''),
      ...(Number.isFinite(Number(ev?.durationSec)) ? { durationSec: Math.max(0, Math.round(Number(ev.durationSec))) } : {}),
      delivered: Boolean(ev?.delivered),
      deliveryStatus: String(ev?.deliveryStatus || 'disabled'),
      style: ev?.style === 'direct' ? 'direct' : 'persona',
      createdAt: ts,
    }
    state.events = [...state.events, entry].slice(-MAX_EVENTS)
    state.updatedAt = ts
    save()
    return entry
  }

  function hasDedupe(key, ts = nowFn()) {
    if (!key) return false
    const at = Number(state.dedupe?.[key])
    if (!Number.isFinite(at)) return false
    return ts - at < DEDUPE_TTL_MS
  }

  function markDedupe(key, ts = nowFn()) {
    if (!key) return
    state.dedupe = { ...(state.dedupe || {}), [String(key)]: ts }
    pruneDedupe(ts)
    save()
  }

  function computeRev(settings = {}) {
    const payload = {
      enabled: settings.enabled !== false,
      pushEnabled: settings.pushEnabled !== false,
      style: settings.style === 'direct' ? 'direct' : 'persona',
      quietFrom: String(settings.quietFrom || ''),
      quietTo: String(settings.quietTo || ''),
      autoNotifyMinMinutes: Number(settings.autoNotifyMinMinutes) || 0,
      staleSeconds: Number(settings.staleSeconds) || 600,
      offlineAfterSec: Number(settings.offlineAfterSec) || 90,
      logProactive: settings.logProactive !== false,
      updatedAt: state.updatedAt || 0,
      watchCount: state.watchlist.filter((w) => w && w.status === 'watching').length,
      sessionCount: state.sessions.length,
    }
    return 'sha1:' + createHash('sha1').update(JSON.stringify(payload)).digest('hex').slice(0, 16)
  }

  function computeSettingsRev(settings = {}) {
    const payload = {
      pushEnabled: settings.pushEnabled !== false,
      style: settings.style === 'direct' ? 'direct' : 'persona',
      quietFrom: String(settings.quietFrom || ''),
      quietTo: String(settings.quietTo || ''),
      autoNotifyMinMinutes: Number(settings.autoNotifyMinMinutes) || 0,
      staleSeconds: Number(settings.staleSeconds) || 600,
      logProactive: settings.logProactive !== false,
    }
    return 'sha1:' + createHash('sha1').update(JSON.stringify(payload)).digest('hex').slice(0, 16)
  }

  load()

  return {
    load,
    save,
    getState,
    setSnapshot,
    mergeSession,
    upsertWatch,
    cancelWatch,
    markWatchTriggered,
    getWatchingIds,
    appendEvent,
    hasDedupe,
    markDedupe,
    computeRev,
    computeSettingsRev,
  }
}
