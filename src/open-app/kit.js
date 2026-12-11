export function createOpenAppKit({ getBridge, getConfig, readBody, send, route }) {
  const authorized = (req) => getBridge()?.authorized?.(req) === true
  const unauthorizedBody = () => ({
    ok: false,
    code: 401,
    message: getConfig()?.bridge?.http ? '密钥不对（请求头 Authorization: Bearer 密钥）' : '开放接口没打开（面板「扩展」→ 联动）',
  })

  const openHits = new Map()
  const allow = (bucket, req, max = 10) => {
    const key = bucket + ':' + String(req?.socket?.remoteAddress || req?.connection?.remoteAddress || 'local')
    const now = Date.now()
    const list = (openHits.get(key) || []).filter((t) => now - t < 60_000)
    if (list.length >= max) {
      openHits.set(key, list)
      return { ok: false, retryAfter: Math.max(1, Math.ceil((list[0] + 60_000 - now) / 1000)) }
    }
    list.push(now)
    openHits.set(key, list)
    return { ok: true }
  }

  const guard = (handler, {
    write = false, json = write, max = write ? 10 : 0, bucket = '',
    binary = false, rateMessage = '操作太频繁，请稍后再试',
  } = {}) => async (req, res) => {
    if (!authorized(req)) return binary ? send(res, 401, '') : unauthorizedBody()
    if (write && req.method !== 'POST') return { ok: false, code: 400, message: '需要 POST 请求' }
    if (write && json && !/^application\/json(?:\s*;|$)/i.test(String(req.headers?.['content-type'] || ''))) {
      return { ok: false, code: 400, message: '需要 POST JSON 请求' }
    }
    if (max > 0) {
      const gate = allow(bucket || 'open', req, max)
      if (!gate.ok) return { ok: false, code: 429, message: rateMessage, retryAfter: gate.retryAfter }
    }
    return handler(req, res)
  }

  const open = (path, handler, opts = {}) => route('/open' + path, guard(handler, opts), { skipHostCheck: true })
  const openWrite = (path, handler, opts = {}) => open(path, handler, { write: true, json: true, max: 10, bucket: path, ...opts })

  return { authorized, unauthorizedBody, allow, guard, open, openWrite }
}
