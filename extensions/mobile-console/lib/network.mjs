// 组网拓扑透明代理：仅转发至本机回环 ts-topo 服务，复用 Bearer 鉴权、限流与 2 秒缓震。

import { clientIp } from './kit.mjs'

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])
const CACHE_TTL_MS = 2000
const MAX_CACHE_BUCKETS = 32
const TOPOLOGY_TIMEOUT_MS = 5000
const PING_TIMEOUT_MS = 12_000
const ALIAS_TIMEOUT_MS = 5000
const MAX_ID_LEN = 128
const MAX_ALIAS_LEN = 40
const hasControlChars = (s) => /[\x00-\x1f\x7f]/.test(s)

/** 校验并归一化 tsTopoUrl：留空视为未配置，非 http(s) 或非回环地址一律拒绝以防 SSRF。 */
export function parseLoopbackTopoUrl(raw) {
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
  const host = String(parsed.hostname || '').toLowerCase()
  if (!LOOPBACK_HOSTS.has(host)) {
    return { configured: false, invalid: true, url: '' }
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, '')
  return { configured: true, url: `${parsed.origin}${cleanPath}` }
}

/** 挂载 /network/topology、/network/ping、/network/alias 三条开放路由。 */
export function mountNetworkRoutes(kit, api, { settings, getConfig, fetchImpl, now } = {}) {
  const settingOf = () => (typeof settings === 'function' ? settings() : api?.settings?.()) || {}
  const configOf = () => (typeof getConfig === 'function' ? getConfig() : api?.config?.()) || {}
  const fetchFn = typeof fetchImpl === 'function' ? fetchImpl : (...args) => globalThis.fetch(...args)
  const nowFn = typeof now === 'function' ? now : () => Date.now()

  // 按 viewerIp 分桶的 2 秒缓震缓存，控制最大桶数防止内存增长。
  const topoCache = new Map()
  const clearCache = () => {
    topoCache.clear()
  }
  const readCache = (key) => {
    const entry = topoCache.get(key)
    if (!entry) return null
    if (nowFn() - entry.at >= CACHE_TTL_MS) {
      topoCache.delete(key)
      return null
    }
    return entry.data
  }
  const writeCache = (key, data) => {
    if (topoCache.has(key)) topoCache.delete(key)
    while (topoCache.size >= MAX_CACHE_BUCKETS) {
      const oldest = topoCache.keys().next().value
      if (oldest === undefined) break
      topoCache.delete(oldest)
    }
    topoCache.set(key, { at: nowFn(), data })
  }

  const resolveEndpoint = () => parseLoopbackTopoUrl(settingOf().tsTopoUrl)
  const moduleOffBody = () => ({
    ok: false,
    moduleOff: true,
    message: '未配置合法的本机组网拓扑服务地址（tsTopoUrl）',
  })

  const proxyJson = async (baseUrl, subpath, { method = 'GET', body, timeoutMs = 5000, viewerIp = '' } = {}) => {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    const headers = { accept: 'application/json' }
    if (viewerIp && viewerIp !== 'local') {
      headers['x-viewer-ip'] = viewerIp
      headers['x-forwarded-for'] = viewerIp
    }
    const init = { method, headers, signal: controller.signal }
    if (body !== undefined) {
      headers['content-type'] = 'application/json'
      init.body = JSON.stringify(body)
    }

    let res
    try {
      res = await fetchFn(`${baseUrl}${subpath}`, init)
    } catch (err) {
      if (err?.name === 'AbortError') {
        return { ok: false, code: 504, message: '组网拓扑服务请求超时' }
      }
      return { ok: false, code: 502, message: '无法连接本机组网拓扑服务' }
    } finally {
      clearTimeout(timer)
    }

    let data
    try {
      data = await res.json()
    } catch {
      return { ok: false, code: 502, message: '组网拓扑服务返回非 JSON 响应' }
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return { ok: false, code: 502, message: '组网拓扑服务返回结构异常' }
    }
    if (res.status >= 500) {
      return { ok: false, code: 502, message: data.message || '组网拓扑服务内部错误' }
    }
    if (!res.ok || data.ok === false) {
      return {
        ...data,
        ok: false,
        code: data.code ?? res.status,
        message: data.message || '组网拓扑服务返回失败',
      }
    }
    return data
  }

  kit.open('/network/topology', async (req) => {
    const ep = resolveEndpoint()
    if (!ep.configured) return moduleOffBody()

    const viewerIp = clientIp(req, configOf())
    const cacheKey = `${ep.url}|${viewerIp}`
    const cached = readCache(cacheKey)
    if (cached) return cached

    const result = await proxyJson(ep.url, '/api/topology', {
      method: 'GET',
      timeoutMs: TOPOLOGY_TIMEOUT_MS,
      viewerIp,
    })
    if (result?.ok === true) writeCache(cacheKey, result)
    return result
  }, { max: 30, bucket: 'network:topology' })

  kit.open('/network/ping', async (req) => {
    const ep = resolveEndpoint()
    if (!ep.configured) return moduleOffBody()

    const body = await kit.readBody(req)
    const mode = body?.mode === undefined ? 'single' : body.mode
    if (mode !== 'single' && mode !== 'all') {
      return { ok: false, code: 400, message: 'mode 仅支持 single 或 all' }
    }
    let payload = { mode }
    if (mode === 'single') {
      const rawId = body?.targetId ?? body?.id
      if (typeof rawId !== 'string' || hasControlChars(rawId)) {
        return { ok: false, code: 400, message: 'single 模式需要合法的 targetId' }
      }
      const targetId = rawId.trim()
      if (!targetId || targetId.length > MAX_ID_LEN) {
        return { ok: false, code: 400, message: 'single 模式需要合法的 targetId' }
      }
      payload = { mode, targetId }
    }

    const viewerIp = clientIp(req, configOf())
    const result = await proxyJson(ep.url, '/api/ping', {
      method: 'POST',
      body: payload,
      timeoutMs: PING_TIMEOUT_MS,
      viewerIp,
    })
    if (result?.ok === true) clearCache()
    return result
  }, { write: true, json: true, max: 10, bucket: 'network:ping' })

  kit.open('/network/alias', async (req) => {
    const ep = resolveEndpoint()
    if (!ep.configured) return moduleOffBody()

    const body = await kit.readBody(req)
    const rawId = body?.id
    if (typeof rawId !== 'string' || hasControlChars(rawId)) {
      return { ok: false, code: 400, message: '需要合法的节点 id' }
    }
    const id = rawId.trim()
    if (!id || id.length > MAX_ID_LEN) {
      return { ok: false, code: 400, message: '需要合法的节点 id' }
    }
    if (typeof body?.alias !== 'string' || hasControlChars(body.alias)) {
      return { ok: false, code: 400, message: 'alias 必须是合法字符串' }
    }
    const alias = body.alias.trim()
    if (alias.length > MAX_ALIAS_LEN) {
      return { ok: false, code: 400, message: `别名长度不能超过 ${MAX_ALIAS_LEN} 个字符` }
    }

    const viewerIp = clientIp(req, configOf())
    const result = await proxyJson(ep.url, '/api/alias', {
      method: 'POST',
      body: { id, alias },
      timeoutMs: ALIAS_TIMEOUT_MS,
      viewerIp,
    })
    if (result?.ok === true) clearCache()
    return result
  }, { write: true, json: true, max: 20, bucket: 'network:alias' })

  const getState = () => {
    const ep = resolveEndpoint()
    if (ep.configured) return 'configured'
    return ep.invalid ? 'invalid' : 'off'
  }

  return {
    isConfigured: () => resolveEndpoint().configured,
    getState,
    clearCache,
  }
}
