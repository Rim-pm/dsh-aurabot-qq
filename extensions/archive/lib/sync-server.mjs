// 服务器轻盘 Pull 同步协议服务端（Bearer 鉴权 + 反代感知限流 + 短期只读会话）。
// 在 serverOnly 模式下服务器不落 objects/，仅在拉取窗口内存保留记忆库一致性快照并流式提供缺失文件。

import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import net from 'node:net'
import { join } from 'node:path'
import { MEMORY_FILES, memoryRel, scanDataRoot, sha256Buffer } from './scanner.mjs'
import { extraSkipFor, resolveArchiveDir } from './store.mjs'

const MAX_SESSIONS = 2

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

function canonIp(raw) {
  const s = stripHostPort(raw).replace(/^\[|\]$/g, '').split('%')[0].trim().toLowerCase()
  if (!s) return ''
  const kind = net.isIP(s)
  if (kind === 4) return s
  if (kind !== 6) return s
  const dotted = s.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/)
  if (dotted && net.isIP(dotted[1]) === 4) return dotted[1]
  const hex = s.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/)
  if (hex) {
    const hi = parseInt(hex[1], 16)
    const lo = parseInt(hex[2], 16)
    return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`
  }
  return s
}

function clientIp(req, cfg) {
  if (cfg?.security?.trustedProxy === true) {
    const xff = String(req?.headers?.['x-forwarded-for'] || '')
    for (const part of xff.split(',')) {
      const ip = canonIp(part)
      if (ip && net.isIP(ip)) return ip
    }
  }
  return canonIp(req?.socket?.remoteAddress || req?.connection?.remoteAddress || '') || 'local'
}

const sha256 = (text) => createHash('sha256').update(String(text || ''), 'utf8').digest()
const tokenEquals = (a, b) => Boolean(a && b) && timingSafeEqual(sha256(a), sha256(b))

function bearerTokenOf(req) {
  const raw = String(req?.headers?.authorization || '').trim()
  const m = /^bearer\s+(.+)$/i.exec(raw)
  return m ? m[1].trim() : ''
}

export function createSyncServer({
  api,
  settings,
  getConfig,
  dataRoot,
  dshHomeDir = '',
  workspaceDirOf = () => '',
  captureMemory = null,
  version = '',
}) {
  const sessions = new Map()
  const hits = new Map()
  let disposed = false

  const cfgOf = () => (typeof getConfig === 'function' ? getConfig() : api?.config?.()) || {}
  const stOf = () => (typeof settings === 'function' ? settings() : api?.settings?.()) || {}

  const authorized = (req) => {
    const custom = String(stOf().syncToken || '').trim()
    if (custom) return tokenEquals(bearerTokenOf(req), custom)
    return api?.core?.bridge?.authorized?.(req) === true
  }

  const unauthorizedBody = () => ({
    ok: false,
    code: 401,
    message: String(stOf().syncToken || '').trim()
      ? '密钥不对（请求头 Authorization: Bearer 密钥）'
      : cfgOf()?.bridge?.http
        ? '密钥不对（请求头 Authorization: Bearer 密钥）'
        : '同步鉴权未开启（请在归档扩展设置 syncToken，或启用「扩展 → 联动」HTTP 密钥）',
  })

  const allow = (bucket, req, max) => {
    const key = `${bucket}:${clientIp(req, cfgOf())}`
    const now = Date.now()
    const list = (hits.get(key) || []).filter((t) => now - t < 60_000)
    if (list.length >= max) {
      hits.set(key, list)
      return false
    }
    list.push(now)
    hits.set(key, list)
    return true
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
        } catch { resolve({}) }
      })
      req.on('error', () => resolve({}))
    })
  }

  const queryOf = (req) => {
    if (typeof api?.core?.http?.query === 'function') {
      try { return api.core.http.query(req) || {} } catch {}
    }
    if (req?.query && typeof req.query === 'object') return req.query
    try {
      const url = new URL(String(req?.url || ''), 'http://127.0.0.1')
      return Object.fromEntries(url.searchParams.entries())
    } catch { return {} }
  }

  const sendRaw = (res, status, body, type = 'application/json; charset=utf-8', extraHeaders = {}) => {
    if (res && typeof res.setHeader === 'function') {
      for (const [k, v] of Object.entries(extraHeaders)) res.setHeader(k, v)
    }
    if (typeof api?.core?.http?.send === 'function') return api.core.http.send(res, status, body, type)
    if (!res) return undefined
    res.statusCode = status
    if (type) res.setHeader?.('content-type', type)
    res.end?.(Buffer.isBuffer(body) || typeof body === 'string' ? body : JSON.stringify(body))
    return undefined
  }

  const dropSession = (id) => {
    const s = sessions.get(id)
    if (!s) return false
    clearTimeout(s.timer)
    sessions.delete(id)
    return true
  }

  const evictExpired = () => {
    const now = Date.now()
    for (const [id, s] of sessions) {
      if (s.expiresAt <= now) dropSession(id)
    }
  }

  const guardJson = (bucket, max, handler) => async (req, res) => {
    if (disposed) return { ok: false, code: 503, message: '归档模块已停止' }
    if (!authorized(req)) return unauthorizedBody()
    if (req?.method && req.method !== 'POST') return { ok: false, code: 400, message: '需要 POST 请求' }
    if (!allow(bucket, req, max)) return { ok: false, code: 429, message: '请求太频繁，请稍后再试' }
    return handler(req, res)
  }

  const handleCreateSession = guardJson('sync:session', 6, async () => {
    const st = stOf()
    if (st.mode !== 'serverOnly' && st.mode !== 'both') {
      return { ok: false, code: 403, message: '远端同步未开启（请把归档模式切到 serverOnly 或 both）' }
    }
    evictExpired()
    while (sessions.size >= MAX_SESSIONS) {
      const oldest = sessions.keys().next().value
      dropSession(oldest)
    }

    const now = new Date()
    const workspaceDir = workspaceDirOf()
    const archiveDir = resolveArchiveDir(dataRoot, st.archiveDir)
    const extraSkip = extraSkipFor(dataRoot, archiveDir)
    const scanned = await scanDataRoot({
      dataRoot,
      dshHomeDir,
      workspaceDir,
      captureMemory,
      excludeMedia: st.excludeMedia === true,
      extraSkip,
      hashFiles: true,
      now,
    })

    const ttlSec = Math.max(60, Math.min(3600, Math.round(Number(st.syncTtlSec) || 600)))
    const id = randomUUID()
    const expiresAt = Date.now() + ttlSec * 1000
    const timer = setTimeout(() => dropSession(id), ttlSec * 1000)
    timer.unref?.()

    const manifest = {
      date: now.toISOString().slice(0, 10),
      createdAt: now.toISOString(),
      version,
      workspaceDir,
      market: scanned.market,
      files: scanned.files,
      sessions: scanned.sessions,
      bytes: scanned.bytes,
      skipped: scanned.skipped,
    }
    sessions.set(id, {
      id,
      createdAt: Date.now(),
      expiresAt,
      manifest,
      fileSet: new Set(scanned.files.map((f) => f.rel)),
      sessionSet: new Set(scanned.sessions.map((s) => s.rel)),
      memoryBuffers: scanned.memoryBuffers,
      sessionRel: scanned.sessionRel,
      timer,
    })
    return { ok: true, sessionId: id, expiresAt, manifest }
  })

  const handleGetObject = async (req, res) => {
    if (disposed) return sendRaw(res, 503, JSON.stringify({ ok: false, message: '归档模块已停止' }))
    if (!authorized(req)) return sendRaw(res, 401, JSON.stringify(unauthorizedBody()))
    if (!allow('sync:object', req, 600)) return sendRaw(res, 429, JSON.stringify({ ok: false, message: '拉取请求太频繁' }))

    evictExpired()
    const q = queryOf(req)
    const sid = String(q.session || '')
    const kind = String(q.kind || 'data')
    const rel = String(q.rel || '').replace(/\\/g, '/')
    const session = sessions.get(sid)
    if (!session) return sendRaw(res, 404, JSON.stringify({ ok: false, message: '同步会话不存在或已过期' }))

    let buf = null
    if (kind === 'data') {
      if (!session.fileSet.has(rel)) return sendRaw(res, 404, JSON.stringify({ ok: false, message: '文件不在当前快照清单里' }))
      if (MEMORY_FILES.includes(memoryRel(rel)) && session.memoryBuffers.has(rel)) {
        buf = session.memoryBuffers.get(rel)
      } else {
        try { buf = await readFile(join(dataRoot, rel)) } catch { buf = null }
      }
    } else if (kind === 'session') {
      if (!session.sessionSet.has(rel) || !session.sessionRel) return sendRaw(res, 404, JSON.stringify({ ok: false, message: '会话文件不在当前快照清单里' }))
      try { buf = await readFile(join(dshHomeDir, session.sessionRel, rel)) } catch { buf = null }
    } else {
      return sendRaw(res, 400, JSON.stringify({ ok: false, message: 'kind 只支持 data 或 session' }))
    }

    if (!buf) return sendRaw(res, 404, JSON.stringify({ ok: false, message: '文件已不存在' }))
    return sendRaw(res, 200, buf, 'application/octet-stream', { 'x-archive-sha256': sha256Buffer(buf) })
  }

  const handleCloseSession = guardJson('sync:close', 30, async (req) => {
    const body = await readBody(req)
    const closed = dropSession(String(body.sessionId || ''))
    return { ok: true, closed }
  })

  // 双宿主兼容：本 fork 要求 { access: 'open' } 跳过本机闸，原版宿主不认该参数且 /ext/* 本就免闸。
  const registerOpen = (path, handler) => {
    if (typeof api?.route !== 'function') return () => {}
    try {
      return api.route(path, handler, { access: 'open' })
    } catch (error) {
      if (String(error?.message || '').includes('access')) return api.route(path, handler)
      throw error
    }
  }

  const unsubs = [
    registerOpen('/sync/session', handleCreateSession),
    registerOpen('/sync/object', handleGetObject),
    registerOpen('/sync/close', handleCloseSession),
  ]

  return {
    handleCreateSession,
    handleGetObject,
    handleCloseSession,
    activeCount: () => { evictExpired(); return sessions.size },
    dispose() {
      disposed = true
      for (const id of [...sessions.keys()]) dropSession(id)
      for (const off of unsubs) { try { off() } catch {} }
    },
  }
}
