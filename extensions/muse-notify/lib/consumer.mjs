// SSE 实时消费、兜底轮询、人设转述、发送门控与 Ack 闭环。

import { CONTROL_ACTIONS } from './constants.mjs'
import {
  buildPersonaPrompt,
  formatControlResult,
  formatDirectReminder,
  isReminderActiveForContext,
} from './format.mjs'

const NOOP_LOG = { info() {}, warn() {}, error() {}, debug() {} }
const DEFAULT_BACKOFF_MS = [2000, 5000, 15000, 30000]
const DEFAULT_WATCHDOG_MS = 65_000
const PERSONA_TIMEOUT_MS = 5000
const ACK_RETRY_DELAY_MS = 500

function withTimeout(promise, ms) {
  let timer = null
  return Promise.race([
    Promise.resolve(promise).finally(() => {
      if (timer) clearTimeout(timer)
    }),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`操作超时（${ms}ms）`)), ms)
      if (typeof timer.unref === 'function') timer.unref()
    }),
  ])
}

function sleep(ms, setTimer = setTimeout) {
  return new Promise((resolve) => {
    const t = setTimer(resolve, ms)
    if (t && typeof t.unref === 'function') t.unref()
  })
}

export function createNotifyConsumer({
  settings,
  config,
  store,
  client,
  targetChatId,
  sendText,
  ask,
  getPersona = () => '',
  isOneBotConnected = () => true,
  log = NOOP_LOG,
  now = () => Date.now(),
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  watchdogMs = DEFAULT_WATCHDOG_MS,
  backoffDelays = DEFAULT_BACKOFF_MS,
} = {}) {
  const getSettings = () => (typeof settings === 'function' ? settings() : settings) || {}
  const getConfig = () => (typeof config === 'function' ? config() : config) || {}
  const nowFn = typeof now === 'function' ? now : () => Date.now()

  const inFlight = new Set()
  let disposed = false
  let started = false
  let sseConnected = false
  let lastError = ''
  let loggedOffline = false
  let backoffIndex = 0
  let lastPollAt = 0
  let hasConnectedOnce = false

  let streamAbort = null
  let reconnectTimer = null
  let watchdogTimer = null

  function clearWatchdog() {
    if (watchdogTimer) {
      clearTimer(watchdogTimer)
      watchdogTimer = null
    }
  }

  function armWatchdog() {
    clearWatchdog()
    if (disposed) return
    watchdogTimer = setTimer(() => {
      watchdogTimer = null
      if (streamAbort && !streamAbort.signal.aborted) {
        log?.debug?.('Muse 提醒 SSE 心跳超时，触发重连')
        streamAbort.abort(new Error('sse-watchdog-timeout'))
      }
    }, watchdogMs)
    if (watchdogTimer && typeof watchdogTimer.unref === 'function') {
      watchdogTimer.unref()
    }
  }

  function clearReconnect() {
    if (reconnectTimer) {
      clearTimer(reconnectTimer)
      reconnectTimer = null
    }
  }

  async function syncControls() {
    if (disposed || getSettings().enabled === false) return []
    const res = await client.getControls()
    const list = Array.isArray(res?.controls) ? res.controls : []
    store.setControls(list)
    return list
  }

  async function composeText(reminder) {
    const st = getSettings()
    const direct = formatDirectReminder(reminder)
    if ((st.style || 'persona') !== 'persona' || typeof ask !== 'function') {
      return { text: direct, style: 'direct' }
    }
    try {
      const persona = typeof getPersona === 'function' ? (getPersona() || '') : ''
      const prompt = buildPersonaPrompt(reminder, persona)
      const out = await withTimeout(
        ask({ system: prompt.system, text: prompt.text, maxTokens: 180 }),
        PERSONA_TIMEOUT_MS,
      )
      const cleaned = String(out || '').replace(/<\s*\/?\s*(wait|close)\b[^<>]*>/gi, '').trim()
      if (cleaned) return { text: cleaned, style: 'persona' }
    } catch (err) {
      log?.warn?.('Muse 提醒人设转述失败，回退原文：', err?.message || err)
    }
    return { text: direct, style: 'direct' }
  }

  async function ackWithRetry(reminderId, payload) {
    try {
      return await client.ackReminder(reminderId, payload)
    } catch (firstErr) {
      if (disposed) throw firstErr
      await sleep(ACK_RETRY_DELAY_MS, setTimer)
      if (disposed) throw firstErr
      return await client.ackReminder(reminderId, payload)
    }
  }

  async function handleReminder(reminder) {
    if (disposed || getSettings().enabled === false) return { ok: false, skipped: 'disabled' }
    if (!reminder || typeof reminder !== 'object') return { ok: false, skipped: 'invalid' }
    const id = String(reminder.reminderId || '').trim()
    if (!id) return { ok: false, skipped: 'missing-id' }
    if (reminder.state && reminder.state !== 'pending') return { ok: false, skipped: `state-${reminder.state}` }

    const expMs = Date.parse(String(reminder.expiresAt || ''))
    if (Number.isFinite(expMs) && expMs <= nowFn()) {
      return { ok: false, skipped: 'expired' }
    }

    if (inFlight.has(id)) return { ok: false, skipped: 'in-flight' }
    inFlight.add(id)

    try {
      // 若本地已记录送达成功（仅上次 ack 失败导致服务端仍为 pending），补 ack 而不重复发 QQ。
      const alreadySent = store.getState().recentDelivered.find((x) => x.reminderId === id)
      if (alreadySent) {
        try {
          await ackWithRetry(id, {
            channel: 'qq',
            deliveredAt: alreadySent.deliveredAt,
            meta: { target: targetChatId(), messageId: alreadySent.messageId ?? null, dedupedReplay: true },
          })
          return { ok: true, reminderId: id, ackOnly: true }
        } catch (err) {
          log?.warn?.(`Muse 提醒补 ack 失败（${id}）：`, err?.message || err)
          return { ok: false, skipped: 'ack-failed' }
        }
      }

      const cfg = getConfig()
      if (!cfg.enabled) return { ok: false, skipped: 'bot-disabled' }
      if (cfg.dryRun) return { ok: false, skipped: 'dry-run' }

      const to = typeof targetChatId === 'function' ? String(targetChatId() || '') : ''
      if (!to) {
        log?.warn?.('Muse 提醒无法投递：未配置主人 QQ 或推送目标')
        return { ok: false, skipped: 'no-target' }
      }
      if (typeof isOneBotConnected === 'function' && !isOneBotConnected()) {
        log?.info?.(`Muse 提醒暂缓发送（QQ 网关未就绪）：${id}`)
        return { ok: false, skipped: 'onebot-offline' }
      }
      if (typeof sendText !== 'function') {
        return { ok: false, skipped: 'no-sender' }
      }

      const { text: finalText, style: usedStyle } = await composeText(reminder)
      const st = getSettings()
      const sendOpts = st.recordChatLog !== false
        ? { proactive: true, proactiveCause: 'muse-notify', queue: false }
        : { queue: false }
      const sendRes = await sendText(to, finalText, sendOpts)

      if (!sendRes) {
        log?.warn?.(`Muse 提醒发送返回空结果（未 ack，保留 pending 等待补发）：${id}`)
        return { ok: false, skipped: 'send-failed' }
      }

      const deliveredAt = new Date(nowFn()).toISOString()
      const messageId = sendRes && typeof sendRes === 'object' ? (sendRes.message_id ?? null) : null
      const queued = Boolean(sendRes && typeof sendRes === 'object' && sendRes.queued)

      if (queued || !messageId) {
        log?.warn?.(`Muse 提醒没有取得有效 QQ 送达回执（${id}），保留 pending 等待下次消费`)
        return { ok: false, skipped: queued ? 'send-queued' : 'send-unconfirmed' }
      }

      store.recordDelivered(reminder, {
        sentText: finalText,
        style: usedStyle,
        messageId,
        queued,
        deliveredAt,
      })

      try {
        await ackWithRetry(id, {
          channel: 'qq',
          deliveredAt,
          meta: { target: to, messageId, queued },
        })
      } catch (ackErr) {
        log?.warn?.(`Muse 提醒已发出但 ack 失败（${id}）：`, ackErr?.message || ackErr)
      }

      return { ok: true, reminderId: id, style: usedStyle, messageId }
    } finally {
      inFlight.delete(id)
    }
  }

  async function pollPending() {
    if (disposed || getSettings().enabled === false) {
      return { ok: true, skipped: true, count: 0, results: [] }
    }
    const res = await client.getPending()
    const list = Array.isArray(res?.reminders) ? res.reminders : []
    const results = []
    for (const r of list) {
      results.push(await handleReminder(r))
    }
    return { ok: true, count: list.length, results }
  }

  async function tickPoll() {
    if (disposed || getSettings().enabled === false) return false
    const intervalMs = Math.max(15, Number(getSettings().pollSec) || 60) * 1000
    const t = nowFn()
    if (t - lastPollAt < intervalMs) return false
    lastPollAt = t
    try {
      await pollPending()
      await syncControls()
      return true
    } catch (err) {
      log?.debug?.('Muse 提醒兜底轮询失败：', err?.message || err)
      return false
    }
  }

  function scheduleReconnect() {
    clearReconnect()
    if (disposed || getSettings().enabled === false) return
    const delay = backoffDelays[Math.min(backoffIndex, backoffDelays.length - 1)]
    backoffIndex = Math.min(backoffIndex + 1, backoffDelays.length - 1)
    reconnectTimer = setTimer(() => {
      reconnectTimer = null
      void runSseConnection()
    }, delay)
    if (reconnectTimer && typeof reconnectTimer.unref === 'function') {
      reconnectTimer.unref()
    }
  }

  async function runSseConnection() {
    if (disposed || getSettings().enabled === false) return
    clearReconnect()
    streamAbort = new AbortController()
    const isReconnect = hasConnectedOnce
    const lastSeq = store.getState().lastSeq
    const lastEventId = isReconnect && lastSeq > 0 ? lastSeq : undefined

    try {
      await client.openEventStream({
        lastEventId,
        replayPending: true,
        signal: streamAbort.signal,
        onOpen: () => {
          sseConnected = true
          hasConnectedOnce = true
          backoffIndex = 0
          if (loggedOffline) {
            log?.info?.('Muse 提醒 SSE 连接已恢复')
            loggedOffline = false
          }
          lastError = ''
          armWatchdog()
          void syncControls().catch(() => {})
          if (isReconnect) {
            void pollPending().catch(() => {})
          }
        },
        onHeartbeat: () => {
          armWatchdog()
        },
        onEvent: async (evt) => {
          armWatchdog()
          if (evt.event === 'connected') {
            sseConnected = true
            return
          }
          if (evt.event === 'reminder.due' && evt.data && typeof evt.data === 'object') {
            await handleReminder(evt.data)
            return
          }
          if (evt.event === 'control.updated' && evt.data && typeof evt.data === 'object') {
            if (evt.data.control) store.upsertControl(evt.data.control)
            void syncControls().catch(() => {})
          }
        },
      })
      if (!disposed) {
        sseConnected = false
        clearWatchdog()
        scheduleReconnect()
      }
    } catch (err) {
      sseConnected = false
      clearWatchdog()
      if (disposed) return
      const msg = String(err?.message || err)
      lastError = msg
      if (!loggedOffline) {
        log?.warn?.('Muse 提醒 SSE 暂未连上（将自动退避重连）：', msg)
        loggedOffline = true
      } else {
        log?.debug?.('Muse 提醒 SSE 重连失败：', msg)
      }
      scheduleReconnect()
    }
  }

  function start() {
    if (disposed || started) return
    if (getSettings().enabled === false) return
    started = true
    void syncControls().catch(() => {})
    void runSseConnection()
  }

  function dispose() {
    disposed = true
    sseConnected = false
    clearReconnect()
    clearWatchdog()
    if (streamAbort && !streamAbort.signal.aborted) {
      streamAbort.abort(new Error('module-disposed'))
    }
    streamAbort = null
  }

  function activeLastReminder() {
    const st = getSettings()
    const last = store.getState().lastReminder
    return isReminderActiveForContext(last, nowFn(), st.contextTtlHours) ? last : null
  }

  async function applyControl(input = {}) {
    const action = String(input.action || '').trim()
    if (!CONTROL_ACTIONS.has(action)) {
      return { ok: false, error: `不支持的控制动作：${action}` }
    }

    const body = { action }
    if (input.delayMinutes !== undefined && input.delayMinutes !== null && input.delayMinutes !== '') {
      body.delayMinutes = Number(input.delayMinutes)
    }
    if (input.timeOfDay) body.timeOfDay = String(input.timeOfDay).trim()
    if (input.remindAt) body.remindAt = String(input.remindAt).trim()
    if (input.reason) body.reason = String(input.reason).trim()

    const game = typeof input.game === 'string' ? input.game.trim() : ''
    const explicitScope = typeof input.scope === 'string' ? input.scope.trim() : ''
    const explicitReminderId = typeof input.reminderId === 'string' ? input.reminderId.trim() : ''

    let res
    // 针对单个游戏控制时，必须走通用控制接口并指定 game:<游戏名>，绝不能误用整条汇总提醒的 reminderId。
    if (game) {
      res = await client.controlGeneral({ ...body, scope: `game:${game}` })
    } else if (explicitScope) {
      res = await client.controlGeneral({ ...body, scope: explicitScope })
    } else {
      const autoRem = explicitReminderId ? null : activeLastReminder()
      const targetId = explicitReminderId || autoRem?.reminderId || ''
      if (targetId) {
        try {
          res = await client.controlReminder(targetId, body)
        } catch (err) {
          if (!explicitReminderId && err?.status === 404) {
            res = await client.controlGeneral({ ...body, scope: autoRem?.scope || 'type:game_unchecked' })
          } else {
            throw err
          }
        }
      } else {
        res = await client.controlGeneral({ ...body, scope: 'type:game_unchecked' })
      }
    }

    if (res?.control) {
      store.upsertControl(res.control)
    }
    void syncControls().catch(() => {})

    return {
      ok: true,
      ...res,
      message: formatControlResult(res, action, { game, scope: explicitScope }),
    }
  }

  function getRuntimeStatus() {
    const st = store.getState()
    return {
      sseConnected,
      lastError,
      lastSeq: st.lastSeq,
      lastReminder: st.lastReminder,
      activeControls: st.activeControls,
      recentDelivered: st.recentDelivered,
    }
  }

  return {
    start,
    dispose,
    handleReminder,
    pollPending,
    tickPoll,
    syncControls,
    applyControl,
    getRuntimeStatus,
  }
}
