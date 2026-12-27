// QQ 提醒投递门控：静默时段、琳人设转述（5 秒超时回退原文）、proactive 聊天流水与事件落盘。

import { buildPersonaPrompt, formatDirectEvent } from './format.mjs'

const NOOP_LOG = { info() {}, warn() {}, error() {}, debug() {} }
const PERSONA_TIMEOUT_MS = 5000
const TIME_HM_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/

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

function parseMinutes(hm) {
  const s = String(hm || '').trim()
  if (!TIME_HM_RE.test(s)) return null
  const [h, m] = s.split(':').map(Number)
  return h * 60 + m
}

function shanghaiMinutes(ts) {
  const fmt = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Shanghai',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
  const parts = fmt.formatToParts(new Date(ts))
  const hh = Number(parts.find((p) => p.type === 'hour')?.value || 0) % 24
  const mm = Number(parts.find((p) => p.type === 'minute')?.value || 0)
  return hh * 60 + mm
}

/** 按上海时间判断是否处于静默时段，支持跨午夜区间（例如 01:00 ~ 08:00 或 23:00 ~ 07:30）。 */
export function isInQuietHours(quietFrom, quietTo, now = Date.now()) {
  const from = parseMinutes(quietFrom)
  const to = parseMinutes(quietTo)
  if (from === null || to === null || from === to) return false
  const cur = shanghaiMinutes(now)
  if (from < to) return cur >= from && cur < to
  return cur >= from || cur < to
}

export function createAgyNotifier({
  settings,
  config,
  store,
  targetChatId,
  sendText,
  ask,
  getPersona = () => '',
  isOneBotConnected = () => true,
  log = NOOP_LOG,
  now = () => Date.now(),
} = {}) {
  const getSettings = () => (typeof settings === 'function' ? settings() : settings) || {}
  const getConfig = () => (typeof config === 'function' ? config() : config) || {}
  const nowFn = typeof now === 'function' ? now : () => Date.now()

  async function composeText(ev, overrideStyle) {
    const st = getSettings()
    const direct = formatDirectEvent(ev)
    const wantedStyle = overrideStyle || st.style || 'persona'
    if (wantedStyle !== 'persona' || typeof ask !== 'function') {
      return { text: direct, style: 'direct' }
    }
    try {
      const persona = typeof getPersona === 'function' ? (getPersona() || '') : ''
      const prompt = buildPersonaPrompt(ev, persona)
      const out = await withTimeout(
        ask({ system: prompt.system, text: prompt.text, maxTokens: 180 }),
        PERSONA_TIMEOUT_MS,
      )
      const cleaned = String(out || '').replace(/<\s*\/?\s*(wait|close)\b[^<>]*>/gi, '').trim()
      if (cleaned) return { text: cleaned, style: 'persona' }
    } catch (err) {
      log?.warn?.('Antigravity 提醒人设转述失败，回退原文：', err?.message || err)
    }
    return { text: direct, style: 'direct' }
  }

  async function deliverEvent(ev, opts = {}) {
    const st = getSettings()
    const cfg = getConfig()
    const ts = Number.isFinite(Number(ev?.createdAt)) ? Number(ev.createdAt) : nowFn()
    const styleWanted = st.style === 'direct' ? 'direct' : 'persona'

    const record = (delivered, deliveryStatus, styleUsed = styleWanted) => store.appendEvent({
      ...ev,
      createdAt: ts,
      delivered,
      deliveryStatus,
      style: styleUsed,
    })

    if (st.enabled === false || st.pushEnabled === false) {
      const entry = record(false, 'disabled')
      return { ok: true, delivered: false, deliveryStatus: 'disabled', style: entry.style, event: entry }
    }

    if (!opts.ignoreQuiet && isInQuietHours(st.quietFrom, st.quietTo, ts)) {
      const entry = record(false, 'quiet')
      return { ok: true, delivered: false, deliveryStatus: 'quiet', style: entry.style, event: entry }
    }

    if (!cfg.enabled) {
      const entry = record(false, 'disabled')
      return { ok: true, delivered: false, deliveryStatus: 'disabled', style: entry.style, event: entry }
    }

    const { text, style } = await composeText(ev)
    if (cfg.dryRun) {
      const entry = record(false, 'dryrun', style)
      return { ok: true, delivered: false, deliveryStatus: 'dryrun', style, text, event: entry }
    }

    const to = typeof targetChatId === 'function' ? String(targetChatId() || '') : ''
    if (!to || typeof sendText !== 'function' || (typeof isOneBotConnected === 'function' && !isOneBotConnected())) {
      const entry = record(false, 'failed', style)
      return { ok: false, delivered: false, deliveryStatus: 'failed', style, event: entry }
    }

    try {
      const sendOpts = st.logProactive !== false
        ? { proactive: true, proactiveCause: 'agy-console', queue: false }
        : { queue: false }
      const sendRes = await sendText(to, text, sendOpts)
      if (!sendRes) {
        const entry = record(false, 'failed', style)
        return { ok: false, delivered: false, deliveryStatus: 'failed', style, event: entry }
      }
      const entry = record(true, 'sent', style)
      return { ok: true, delivered: true, deliveryStatus: 'sent', style, text, event: entry }
    } catch (err) {
      log?.warn?.('Antigravity 提醒发送失败：', err?.message || err)
      const entry = record(false, 'failed', style)
      return { ok: false, delivered: false, deliveryStatus: 'failed', style, event: entry }
    }
  }

  return {
    composeText,
    deliverEvent,
    isInQuietHours: (ts) => {
      const st = getSettings()
      return isInQuietHours(st.quietFrom, st.quietTo, ts)
    },
  }
}
