// 本机回环 HTTP + SSE 客户端（强校验 loopback 地址防 SSRF）。

import { DEFAULT_BASE_URL, LOOPBACK_HOSTS } from './constants.mjs'

const NOOP_LOG = { info() {}, warn() {}, error() {}, debug() {} }

/** 校验并归一化回环服务地址，拒绝非 http(s) 与非回环主机。 */
export function parseLoopbackUrl(raw) {
  const s = String(raw ?? '').trim()
  if (!s) return { ok: false, error: '回环服务地址不能为空' }
  let parsed
  try {
    parsed = new URL(s)
  } catch {
    return { ok: false, error: `回环服务地址格式不合法：${s}` }
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, error: `回环服务仅支持 http/https 协议（收到 ${parsed.protocol}）` }
  }
  const host = String(parsed.hostname || '').toLowerCase()
  if (!LOOPBACK_HOSTS.has(host)) {
    return { ok: false, error: `出于安全边界，仅允许本机回环地址（拒绝 ${parsed.hostname}）` }
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, '')
  return { ok: true, url: `${parsed.origin}${cleanPath}` }
}

/** 解析单个 SSE 事件块。返回 null 表示心跳注释或空块。 */
function parseSseBlock(block) {
  const lines = block.split('\n')
  let id
  let event = ''
  const dataLines = []
  let sawComment = false

  for (const line of lines) {
    if (!line) continue
    if (line.startsWith(':')) {
      sawComment = true
      continue
    }
    const colon = line.indexOf(':')
    const field = colon >= 0 ? line.slice(0, colon) : line
    let value = colon >= 0 ? line.slice(colon + 1) : ''
    if (value.startsWith(' ')) value = value.slice(1)
    if (field === 'id') id = value
    else if (field === 'event') event = value
    else if (field === 'data') dataLines.push(value)
  }

  if (!dataLines.length && !event && id === undefined) {
    return sawComment ? { heartbeat: true } : null
  }
  const rawData = dataLines.join('\n')
  let data = rawData
  if (rawData) {
    try {
      data = JSON.parse(rawData)
    } catch {
      data = rawData
    }
  }
  return { heartbeat: false, event: event || 'message', id, data }
}

export function createMuseNotifyClient({ settings, fetchImpl, log = NOOP_LOG } = {}) {
  const fetchFn = typeof fetchImpl === 'function' ? fetchImpl : (...args) => globalThis.fetch(...args)
  const getSettings = () => (typeof settings === 'function' ? settings() : settings) || {}

  function baseUrl() {
    const raw = getSettings().baseUrl || DEFAULT_BASE_URL
    const checked = parseLoopbackUrl(raw)
    if (!checked.ok) throw new Error(checked.error)
    return checked.url
  }

  async function requestJson(path, { method = 'GET', body, timeoutMs = 5000 } = {}) {
    const base = baseUrl()
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    const headers = { Accept: 'application/json' }
    const init = { method, headers, signal: controller.signal }
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json'
      init.body = JSON.stringify(body)
    }

    let res
    try {
      res = await fetchFn(`${base}${path}`, init)
    } catch (err) {
      if (err?.name === 'AbortError') {
        const timeoutErr = new Error(`请求 muse-notify 超时（${timeoutMs}ms）`)
        timeoutErr.isTimeout = true
        throw timeoutErr
      }
      const netErr = new Error(`无法连接 muse-notify（${err?.message || err}）`)
      netErr.isNetwork = true
      throw netErr
    } finally {
      clearTimeout(timer)
    }

    const text = await res.text()
    let data = null
    if (text) {
      try {
        data = JSON.parse(text)
      } catch {
        throw new Error(`muse-notify 返回非 JSON 响应（HTTP ${res.status}）`)
      }
    }
    if (!res.ok || (data && typeof data === 'object' && data.ok === false)) {
      const reason = data?.error || data?.message || `HTTP ${res.status}`
      const err = new Error(`muse-notify 请求失败（${res.status}）：${reason}`)
      err.status = res.status
      err.data = data
      throw err
    }
    return data || { ok: true }
  }

  const getHealth = ({ timeoutMs } = {}) => requestJson('/health', timeoutMs ? { timeoutMs } : undefined)
  const getPending = ({ timeoutMs } = {}) => requestJson('/v1/reminders/pending', timeoutMs ? { timeoutMs } : undefined)

  const listReminders = ({ state, limit = 30, timeoutMs } = {}) => {
    const params = new URLSearchParams()
    if (state) params.set('state', String(state))
    if (limit !== undefined) params.set('limit', String(limit))
    const qs = params.toString()
    return requestJson(`/v1/reminders${qs ? '?' + qs : ''}`, timeoutMs ? { timeoutMs } : undefined)
  }

  const getControls = ({ cycleDate, timeoutMs } = {}) => {
    const params = new URLSearchParams()
    if (cycleDate) params.set('cycleDate', String(cycleDate))
    const qs = params.toString()
    return requestJson(`/v1/controls${qs ? '?' + qs : ''}`, timeoutMs ? { timeoutMs } : undefined)
  }

  const ackReminder = (reminderId, payload = {}) => {
    if (!reminderId) throw new Error('ackReminder 缺少 reminderId')
    return requestJson(`/v1/reminders/${encodeURIComponent(String(reminderId))}/ack`, {
      method: 'POST',
      body: payload,
    })
  }

  const controlReminder = (reminderId, body) => {
    if (!reminderId) throw new Error('controlReminder 缺少 reminderId')
    return requestJson(`/v1/reminders/${encodeURIComponent(String(reminderId))}/control`, {
      method: 'POST',
      body,
    })
  }

  const controlGeneral = (body) => requestJson('/v1/control', {
    method: 'POST',
    body,
  })

  async function openEventStream({
    lastEventId,
    replayPending = true,
    signal,
    onOpen,
    onEvent,
    onHeartbeat,
  } = {}) {
    const base = baseUrl()
    const suffix = replayPending === false ? '?replayPending=false' : ''
    const headers = { Accept: 'text/event-stream' }
    if (lastEventId !== undefined && lastEventId !== null && String(lastEventId) !== '') {
      headers['Last-Event-ID'] = String(lastEventId)
    }

    const res = await fetchFn(`${base}/v1/events/stream${suffix}`, {
      method: 'GET',
      headers,
      signal,
    })
    if (!res.ok) {
      throw new Error(`SSE 建连失败（HTTP ${res.status}）`)
    }
    if (!res.body || typeof res.body.getReader !== 'function') {
      throw new Error('SSE 响应缺少可读流')
    }

    onOpen?.()
    const reader = res.body.getReader()
    const decoder = new TextDecoder('utf-8')
    let buffer = ''

    try {
      while (true) {
        const { value, done } = await reader.read()
        if (done) break
        onHeartbeat?.()
        buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n')
        let sep = buffer.indexOf('\n\n')
        while (sep >= 0) {
          const block = buffer.slice(0, sep)
          buffer = buffer.slice(sep + 2)
          const parsed = parseSseBlock(block)
          if (parsed && !parsed.heartbeat) {
            try {
              await onEvent?.(parsed)
            } catch (err) {
              log?.warn?.('处理 SSE 事件失败：', err?.message || err)
            }
          }
          sep = buffer.indexOf('\n\n')
        }
      }
      buffer += decoder.decode().replace(/\r\n/g, '\n')
      if (buffer.trim()) {
        const parsed = parseSseBlock(buffer)
        if (parsed && !parsed.heartbeat) {
          await onEvent?.(parsed)
        }
      }
    } finally {
      try { await reader.cancel() } catch {}
    }
  }

  return {
    baseUrl,
    getHealth,
    getPending,
    listReminders,
    getControls,
    ackReminder,
    controlReminder,
    controlGeneral,
    openEventStream,
  }
}
