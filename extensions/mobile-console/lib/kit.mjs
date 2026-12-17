// 手机控制台统一协议底座：Bearer 鉴权、反代感知 IP 限流、方法/JSON 校验与双宿主路由封装。

import { createHash, timingSafeEqual } from 'node:crypto'
import net from 'node:net'

function stripHostPort(raw) {
  const s = String(raw || '').trim()
  if (!s) return ''
  if (s.startsWith('[')) {
    const end = s.indexOf(']')
    return end > 0 ? s.slice(1, end) : s
  }
  const idx = s.lastIndexOf(':')
  if (idx > 0 && s.indexOf(':') === idx) return s.slice(0, idx)
  return s
}

/** 归一化客户端 IP：去掉方括号/端口/zone，把 ::ffff:1.2.3.4 / ::ffff:0102:0304 折回点分 IPv4。 */
export function canonIp(raw) {
  let s = stripHostPort(raw).replace(/^\[|\]$/g, '').split('%')[0].trim().toLowerCase()
  if (!s) return ''
  const kind = net.isIP(s)
  if (kind === 4) return s
  if (kind !== 6) return s
  const mappedDotted = s.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/)
  if (mappedDotted && net.isIP(mappedDotted[1]) === 4) return mappedDotted[1]
  const mappedHex = s.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/)
  if (mappedHex) {
    const hi = parseInt(mappedHex[1], 16)
    const lo = parseInt(mappedHex[2], 16)
    return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`
  }
  return s
}

/** 解析安全配置里的可信反向代理 IP 列表（逗号/分号/空白分隔），跳过非法项。 */
export function parseTrustedProxies(raw) {
  if (typeof raw !== 'string') return []
  return raw
    .split(/[\s,，;；]+/)
    .map((item) => canonIp(item))
    .filter((ip) => ip && net.isIP(ip))
}

/** 判定反代限流感知是否启用：兼容布尔 true（单测/旧调用）与宿主字符串列表。 */
export function isTrustedProxyEnabled(raw) {
  return raw === true || parseTrustedProxies(raw).length > 0
}

/** 提取客户端 IP：兼容布尔 true 与宿主可信反代 IP 列表（仅当 socket 命中列表时采信 X-Forwarded-For）。 */
export function clientIp(req, cfg) {
  const raw = req?.socket?.remoteAddress || req?.connection?.remoteAddress || ''
  const sock = canonIp(raw)
  const trusted = cfg?.security?.trustedProxy
  if (trusted === true) {
    const xff = String(req?.headers?.['x-forwarded-for'] || '')
    for (const part of xff.split(',')) {
      const ip = canonIp(part)
      if (ip && net.isIP(ip)) return ip
    }
    return sock || 'local'
  }
  const proxies = parseTrustedProxies(trusted)
  if (proxies.length && sock && proxies.includes(sock)) {
    const hops = String(req?.headers?.['x-forwarded-for'] || '')
      .split(',')
      .map((part) => canonIp(part))
      .filter((ip) => ip && net.isIP(ip))
    if (hops.length) {
      for (let i = hops.length - 1; i >= 0; i--) {
        if (!proxies.includes(hops[i])) return hops[i]
      }
      return hops[0]
    }
  }
  return sock || 'local'
}

function sha256(text) {
  return createHash('sha256').update(String(text || ''), 'utf8').digest()
}

function tokenEquals(a, b) {
  if (!a || !b) return false
  return timingSafeEqual(sha256(a), sha256(b))
}

function bearerTokenOf(req) {
  const raw = String(req?.headers?.authorization || '').trim()
  if (raw) {
    const m = /^bearer\s+(.+)$/i.exec(raw)
    return m ? m[1].trim() : ''
  }
  return String(req?.headers?.['x-aurabot-token'] || '').trim()
}

export function createMobileKit({ api, settings, getConfig }) {
  const configOf = () => (typeof getConfig === 'function' ? getConfig() : api?.config?.()) || {}
  const settingOf = () => (typeof settings === 'function' ? settings() : api?.settings?.()) || {}

  const ownToken = () => String(settingOf().token || '').trim()
  const authorized = (req) => {
    const custom = ownToken()
    if (custom) return tokenEquals(bearerTokenOf(req), custom)
    return api?.core?.bridge?.authorized?.(req) === true
  }

  const unauthorizedBody = () => ({
    ok: false,
    code: 401,
    message: ownToken()
      ? '密钥不对（请求头 Authorization: Bearer 密钥）'
      : configOf()?.bridge?.http
        ? '密钥不对（请求头 Authorization: Bearer 密钥）'
        : '开放接口没打开（面板「扩展」→ 联动，或在手机控制台设置独立密钥）',
  })

  const hits = new Map()
  const allow = (bucket, req, max = 10) => {
    const key = `${bucket}:${clientIp(req, configOf())}`
    const now = Date.now()
    const list = (hits.get(key) || []).filter((t) => now - t < 60_000)
    if (list.length >= max) {
      hits.set(key, list)
      return { ok: false, retryAfter: Math.max(1, Math.ceil((list[0] + 60_000 - now) / 1000)) }
    }
    list.push(now)
    hits.set(key, list)
    return { ok: true }
  }

  const readBody = async (req) => {
    if (typeof api?.core?.http?.body === 'function') {
      try { return (await api.core.http.body(req)) || {} } catch {}
    }
    if (req?.body && typeof req.body === 'object') return req.body
    if (typeof req?.on !== 'function') return {}
    return new Promise((resolve) => {
      const chunks = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => {
        try {
          const text = Buffer.concat(chunks).toString('utf8').trim()
          resolve(text ? JSON.parse(text) : {})
        } catch {
          resolve({})
        }
      })
      req.on('error', () => resolve({}))
    })
  }

  const query = (req) => {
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

  const send = (res, status, body, type = 'application/json; charset=utf-8') => {
    if (typeof api?.core?.http?.send === 'function') return api.core.http.send(res, status, body, type)
    if (!res) return undefined
    res.statusCode = status
    if (type) res.setHeader?.('content-type', type)
    res.end?.(Buffer.isBuffer(body) || typeof body === 'string' ? body : JSON.stringify(body))
    return undefined
  }

  const guard = (handler, {
    write = false, json = write, max = write ? 10 : 0, bucket = '',
    binary = false, rateMessage = '操作太频繁，请稍后再试',
  } = {}) => async (req, res) => {
    if (!authorized(req)) return binary ? send(res, 401, '') : unauthorizedBody()
    if (write && req?.method !== 'POST') return { ok: false, code: 400, message: '需要 POST 请求' }
    if (write && json && !/^application\/json(?:\s*;|$)/i.test(String(req?.headers?.['content-type'] || ''))) {
      return { ok: false, code: 400, message: '需要 POST JSON 请求' }
    }
    if (max > 0) {
      const gate = allow(bucket || 'mobile-console', req, max)
      if (!gate.ok) {
        const body = { ok: false, code: 429, message: rateMessage, retryAfter: gate.retryAfter }
        return binary ? send(res, 429, body) : body
      }
    }
    return handler(req, res)
  }

  // 双宿主兼容：本 fork 要求传 { access: 'open' } 跳过本机闸，原版上游不认该参数且 /ext/* 本就免闸。
  const registerOpen = (path, handler) => {
    try {
      return api.route(path, handler, { access: 'open' })
    } catch (error) {
      if (String(error?.message || '').includes('access')) {
        return api.route(path, handler)
      }
      throw error
    }
  }

  const open = (path, handler, opts = {}) => registerOpen(path, guard(handler, opts))
  const openWrite = (path, handler, opts = {}) => open(path, handler, { write: true, json: true, max: 10, bucket: path, ...opts })

  return {
    authorized,
    unauthorizedBody,
    allow,
    guard,
    registerOpen,
    open,
    openWrite,
    readBody,
    query,
    send,
    clientIp: (req) => clientIp(req, configOf()),
  }
}
