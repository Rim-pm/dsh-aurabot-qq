// 状态机核心：源头二次脱敏、10 态会话归一化、在线判定、统计与跃迁防抖仲裁。

import {
  ACTIVE_STATES,
  ATTENTION_STATES,
  SESSION_STATES,
  STATE_GROUP_MAP,
  WAITING_STATES,
  WAIT_KINDS,
} from './constants.mjs'

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/g
const FENCED_CODE_RE = /```[\s\S]*?```/g
const BEARER_RE = /Bearer\s+[^\s]+/gi
const URL_QUERY_SECRET_RE = /([?&](?:token|access_token|secret|key|password)=)[^&#\s]+/gi
const WIN_ABS_PATH_RE = /[A-Za-z]:\\(?:[^\\\s"'<>|]+\\)+[^\\\s"'<>|]*/g
const WIN_SLASH_PATH_RE = /(?:file:\/\/\/|(?<![A-Za-z0-9+.-]))[A-Za-z]:\/(?:[^\s"'<>|)]+)/g
const POSIX_HOME_PATH_RE = /\/(?:home|Users|opt|etc|var|tmp)\/[^\s"'<>|]+/g
const SAFE_ID_RE = /^[a-zA-Z0-9._:-]{1,128}$/

/** 剥离控制字符、代码块、凭据与绝对路径，确保上报与展示字段干净脱敏。 */
export function sanitizeText(raw, maxLen = 120) {
  if (raw === null || raw === undefined) return ''
  const s = String(raw)
    .replace(FENCED_CODE_RE, ' [代码已省略] ')
    .replace(BEARER_RE, 'Bearer ***')
    .replace(URL_QUERY_SECRET_RE, '$1***')
    .replace(WIN_ABS_PATH_RE, '[路径]')
    .replace(WIN_SLASH_PATH_RE, '[路径]')
    .replace(POSIX_HOME_PATH_RE, '[路径]')
    .replace(CONTROL_CHAR_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!s) return ''
  if (s.length <= maxLen) return s
  return s.slice(0, Math.max(0, maxLen - 1)).trimEnd() + '…'
}

export function isValidConversationId(id) {
  return typeof id === 'string' && SAFE_ID_RE.test(id.trim())
}

function finiteNum(value, fallback = 0) {
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

function nonNegInt(value, fallback = 0) {
  const n = Math.floor(finiteNum(value, fallback))
  return n >= 0 ? n : fallback
}

export function normalizeWait(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const kindRaw = String(raw.kind || '').trim()
  const kind = WAIT_KINDS.has(kindRaw) ? kindRaw : 'task'
  const label = sanitizeText(raw.label, 80)
  const targetIdRaw = typeof raw.targetId === 'string' ? raw.targetId.trim() : ''
  const targetId = isValidConversationId(targetIdRaw) ? targetIdRaw : undefined
  const targetTitle = sanitizeText(raw.targetTitle, 80) || undefined
  return {
    kind,
    label: label || kind,
    ...(targetId ? { targetId } : {}),
    ...(targetTitle ? { targetTitle } : {}),
  }
}

export function normalizeSession(raw, now = Date.now()) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const id = String(raw.id || '').trim()
  if (!isValidConversationId(id)) return null

  const stateRaw = String(raw.state || '').trim()
  const state = SESSION_STATES.has(stateRaw) ? stateRaw : 'idle'
  const group = STATE_GROUP_MAP[state] || 'done'
  const updatedAt = nonNegInt(raw.updatedAt, now)
  const startedAt = nonNegInt(raw.startedAt, updatedAt)
  const durationSec = raw.durationSec !== undefined
    ? nonNegInt(raw.durationSec, 0)
    : startedAt > 0 && updatedAt >= startedAt
      ? Math.round((updatedAt - startedAt) / 1000)
      : 0
  const endedAt = raw.endedAt !== undefined ? nonNegInt(raw.endedAt, updatedAt) : undefined
  const staleForSec = raw.staleForSec !== undefined ? nonNegInt(raw.staleForSec, 0) : undefined
  const wait = normalizeWait(raw.wait)

  return {
    id,
    title: sanitizeText(raw.title, 80) || `会话 ${id.slice(0, 8)}`,
    projectName: sanitizeText(raw.projectName, 48),
    state,
    group,
    model: sanitizeText(raw.model, 64),
    stepCount: nonNegInt(raw.stepCount, 0),
    startedAt,
    updatedAt,
    durationSec,
    ...(endedAt !== undefined ? { endedAt } : {}),
    ...(staleForSec !== undefined ? { staleForSec } : {}),
    pendingTaskCount: nonNegInt(raw.pendingTaskCount, 0),
    runningSubagentCount: nonNegInt(raw.runningSubagentCount, 0),
    wait,
    lastSummary: sanitizeText(raw.lastSummary, 120),
  }
}

export function attachWatchFlags(sessions = [], watchlist = []) {
  const watchMap = new Map()
  for (const w of watchlist) {
    if (w && w.status === 'watching' && w.conversationId) {
      watchMap.set(w.conversationId, w)
    }
  }
  return sessions.map((s) => {
    const w = watchMap.get(s.id)
    if (!w) {
      return {
        ...s,
        watched: false,
      }
    }
    return {
      ...s,
      watched: true,
      watchMode: w.mode || 'once',
      watchSource: w.source || 'app',
    }
  })
}

export function isWorkstationOnline(state, settings = {}, now = Date.now()) {
  const hb = Number(state?.lastHeartbeatAt) || 0
  if (hb <= 0) return false
  const offlineSec = Math.max(30, Number(settings.offlineAfterSec) || 90)
  return now - hb <= offlineSec * 1000
}

export function computeCounts(sessions = [], watchlist = []) {
  const watchSet = new Set(
    (Array.isArray(watchlist) ? watchlist : [])
      .filter((w) => w && w.status === 'watching')
      .map((w) => w.conversationId),
  )
  const counts = {
    running: 0,
    waiting: 0,
    chatWait: 0,
    attention: 0,
    watched: watchSet.size,
    idle: 0,
  }
  for (const s of sessions) {
    if (!s) continue
    if (s.state === 'running') counts.running++
    else if (WAITING_STATES.has(s.state)) {
      counts.waiting++
      if (s.state === 'chat_wait') counts.chatWait++
    } else if (ATTENTION_STATES.has(s.state)) {
      counts.attention++
    } else if (s.state === 'idle') {
      counts.idle++
    }
  }
  return counts
}

export function computePollHintSec(watchlist = [], settings = {}) {
  const hasWatching = (Array.isArray(watchlist) ? watchlist : []).some((w) => w && w.status === 'watching')
  const normal = Math.max(5, Math.min(120, Number(settings.pollNormalSec) || 15))
  const watched = Math.max(2, Math.min(60, Number(settings.pollWatchedSec) || 5))
  return hasWatching ? watched : normal
}

function buildTransitionEvent({ session, eventType, transitionKey, now }) {
  return {
    eventId: `agy_${session.id.slice(0, 8)}_${eventType}_${transitionKey}`,
    conversationId: session.id,
    title: session.title,
    projectName: session.projectName,
    eventType,
    durationSec: session.durationSec,
    summary: session.lastSummary,
    createdAt: now,
    isTerminal: eventType === 'completed' || eventType === 'cancelled',
  }
}

/**
 * 评估一次新快照相对于旧快照的状态跃迁：
 * - 活跃/等待态 -> idle：经 idleDebounceSec 防抖后触发 completed
 * - 活跃/等待态 -> waiting_user：同停滞段仅触发一次 waiting_user
 * - 活跃/等待态 -> stale：同停滞段仅触发一次 stale
 * - 活跃/等待态 -> cancelled：触发 cancelled
 */
export function evaluateSnapshot({
  prevSessions = [],
  nextSessions = [],
  watchlist = [],
  pendingIdle = {},
  notifiedStates = {},
  settings = {},
  now = Date.now(),
}) {
  const prevMap = new Map()
  for (const s of prevSessions) {
    if (s && s.id) prevMap.set(s.id, s)
  }
  const watchMap = new Map()
  for (const w of watchlist) {
    if (w && w.status === 'watching') watchMap.set(w.conversationId, w)
  }

  const debounceMs = Math.max(0, Number(settings.idleDebounceSec ?? 10)) * 1000
  const autoMin = Math.max(0, Number(settings.autoNotifyMinMinutes) || 0)
  const autoSec = autoMin * 60

  const nextPendingIdle = { ...pendingIdle }
  const nextNotified = { ...notifiedStates }
  const events = []
  const triggeredWatchIds = []

  const qualifies = (session, prev) => {
    if (watchMap.has(session.id)) return true
    if (autoSec <= 0) return false
    const dur = Math.max(Number(session.durationSec) || 0, Number(prev?.durationSec) || 0)
    return dur >= autoSec
  }

  for (const curr of nextSessions) {
    const cid = curr.id
    const prev = prevMap.get(cid)
    const prevState = prev?.state || ''
    const currState = curr.state
    const watched = watchMap.get(cid)

    if (ACTIVE_STATES.has(currState)) {
      delete nextPendingIdle[cid]
      delete nextNotified[cid]
      continue
    }

    // 活跃/等待态 -> idle：先记防抖锚点，再在防抖窗口到达后触发
    if (currState === 'idle') {
      const wasActive = ACTIVE_STATES.has(prevState) || prevState === 'waiting_user' || prevState === 'stale'
      const pending = nextPendingIdle[cid]
      if (wasActive && qualifies(curr, prev)) {
        const startedPendingAt = Number(pending?.since) || now
        const anchor = Number(pending?.anchor) || curr.updatedAt || now
        if (now - startedPendingAt >= debounceMs) {
          events.push(buildTransitionEvent({ session: curr, eventType: 'completed', transitionKey: anchor, now }))
          delete nextPendingIdle[cid]
          delete nextNotified[cid]
          if (watched && watched.mode === 'once') triggeredWatchIds.push(cid)
        } else {
          nextPendingIdle[cid] = { since: startedPendingAt, anchor }
        }
      } else if (pending && qualifies(curr, prev)) {
        // 后续心跳中仍为 idle，继续推进防抖计时
        const startedPendingAt = Number(pending.since) || now
        const anchor = Number(pending.anchor) || curr.updatedAt || now
        if (now - startedPendingAt >= debounceMs) {
          events.push(buildTransitionEvent({ session: curr, eventType: 'completed', transitionKey: anchor, now }))
          delete nextPendingIdle[cid]
          delete nextNotified[cid]
          if (watched && watched.mode === 'once') triggeredWatchIds.push(cid)
        }
      } else {
        delete nextPendingIdle[cid]
      }
      continue
    }

    delete nextPendingIdle[cid]

    if (!qualifies(curr, prev)) continue

    if (currState === 'waiting_user') {
      if (nextNotified[cid] === 'waiting_user') continue
      const wasActive = !prev || ACTIVE_STATES.has(prevState)
      if (!wasActive && !watched) continue
      if (wasActive) {
        events.push(buildTransitionEvent({ session: curr, eventType: 'waiting_user', transitionKey: curr.updatedAt || now, now }))
        nextNotified[cid] = 'waiting_user'
      }
      continue
    }

    if (currState === 'stale') {
      if (nextNotified[cid] === 'stale') continue
      if (prevState !== 'stale') {
        events.push(buildTransitionEvent({ session: curr, eventType: 'stale', transitionKey: curr.updatedAt || now, now }))
        nextNotified[cid] = 'stale'
      }
      continue
    }

    if (currState === 'cancelled') {
      if (nextNotified[cid] === 'cancelled') continue
      if (prev && prevState !== 'cancelled' && prevState !== 'idle') {
        events.push(buildTransitionEvent({ session: curr, eventType: 'cancelled', transitionKey: curr.updatedAt || now, now }))
        nextNotified[cid] = 'cancelled'
        if (watched && watched.mode === 'once') triggeredWatchIds.push(cid)
      }
    }
  }

  return {
    events,
    pendingIdle: nextPendingIdle,
    notifiedStates: nextNotified,
    triggeredWatchIds: [...new Set(triggeredWatchIds)],
  }
}
