// 抖音 / B 站草稿箱面向 mobile-console 的 8 条开放路由反向挂载。

import { closeSync, createReadStream, openSync, readSync } from 'node:fs'
import { REQUEST_ID_RE } from './drafts.mjs'

const VALID_STATUSES = new Set(['queued', 'fetching', 'ready', 'failed'])
const VALID_PLATFORMS = new Set(['douyin', 'bilibili'])
const VALID_KINDS = new Set(['video', 'image_album', 'live', 'profile'])
const VALID_PRUNE_MODES = new Set(['expired', 'unpinned'])

const isPlainObject = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v))

function sendJson(api, res, status, body) {
  if (typeof api?.core?.http?.send === 'function') {
    return api.core.http.send(res, status, body, 'application/json; charset=utf-8')
  }
  if (!res) return undefined
  res.statusCode = status
  res.setHeader?.('content-type', 'application/json; charset=utf-8')
  res.end?.(JSON.stringify(body))
  return undefined
}

export function parseByteRange(rangeHeader, size) {
  if (!rangeHeader) return null
  const m = /^bytes=(\d*)-(\d*)$/i.exec(String(rangeHeader).trim())
  if (!m || size <= 0) return { unsatisfiable: true }
  const [, rawStart, rawEnd] = m
  if (!rawStart && !rawEnd) return { unsatisfiable: true }
  if (!rawStart) {
    const suffix = Number(rawEnd)
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return { unsatisfiable: true }
    return { start: Math.max(0, size - suffix), end: size - 1 }
  }
  const start = Number(rawStart)
  const end = rawEnd ? Math.min(size - 1, Number(rawEnd)) : size - 1
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= size || start > end) {
    return { unsatisfiable: true }
  }
  return { start, end }
}

function contentDispositionValue(name) {
  const raw = String(name || 'file').replace(/[\r\n"]/g, '_').trim() || 'file'
  const ascii = raw.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_') || 'file'
  return `inline; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(raw)}`
}

/** 构造草稿箱 8 条开放路由定义。 */
export function createDouyinAppRouteDefs({ api, drafts } = {}) {
  async function readBody(req) {
    if (typeof api?.core?.http?.body === 'function') {
      try {
        const parsed = await api.core.http.body(req)
        if (parsed !== undefined) return parsed
      } catch {}
    }
    if (req && req.body !== undefined) return req.body
    if (typeof req?.on !== 'function') return {}
    return new Promise((resolve) => {
      const chunks = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => {
        try {
          const text = Buffer.concat(chunks).toString('utf8').trim()
          resolve(text ? JSON.parse(text) : {})
        } catch {
          resolve(null)
        }
      })
      req.on('error', () => resolve({}))
    })
  }

  function query(req) {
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

  const defs = [
    {
      path: '/overview',
      opts: { max: 60, bucket: 'douyin:overview' },
      handler: async () => drafts.getOverview(),
    },
    {
      path: '/drafts',
      opts: { max: 60, bucket: 'douyin:drafts' },
      handler: async (req) => {
        const q = query(req)
        const status = q.status === undefined ? '' : String(q.status).trim()
        if (status && !VALID_STATUSES.has(status)) {
          return { ok: false, code: 400, message: 'status 仅支持 queued、fetching、ready 或 failed' }
        }
        const platform = q.platform === undefined ? '' : String(q.platform).trim()
        if (platform && !VALID_PLATFORMS.has(platform)) {
          return { ok: false, code: 400, message: 'platform 仅支持 douyin 或 bilibili' }
        }
        const kind = q.kind === undefined ? '' : String(q.kind).trim()
        if (kind && !VALID_KINDS.has(kind)) {
          return { ok: false, code: 400, message: 'kind 仅支持 video、image_album、live 或 profile' }
        }
        const rawHasTr = q.hasTranscript === undefined ? '' : String(q.hasTranscript).trim()
        if (rawHasTr && !['true', 'false', '1', '0'].includes(rawHasTr)) {
          return { ok: false, code: 400, message: 'hasTranscript 仅支持 true 或 false' }
        }
        const rawHasBgm = q.hasBgm === undefined ? '' : String(q.hasBgm).trim()
        if (rawHasBgm && !['true', 'false', '1', '0'].includes(rawHasBgm)) {
          return { ok: false, code: 400, message: 'hasBgm 仅支持 true 或 false' }
        }
        const rawIncludeArchived = q.includeArchived === undefined ? '' : String(q.includeArchived).trim()
        if (rawIncludeArchived && !['true', 'false', '1', '0'].includes(rawIncludeArchived)) {
          return { ok: false, code: 400, message: 'includeArchived 仅支持 true 或 false' }
        }
        const keyword = q.q === undefined ? '' : String(q.q).trim()
        const limit = q.limit !== undefined && q.limit !== '' ? Number(q.limit) : 20
        const offset = q.offset !== undefined && q.offset !== '' ? Number(q.offset) : 0
        return drafts.listDrafts({
          status,
          platform,
          kind,
          hasTranscript: rawHasTr || undefined,
          hasBgm: rawHasBgm || undefined,
          includeArchived: rawIncludeArchived || undefined,
          q: keyword,
          limit,
          offset,
        })
      },
    },
    {
      path: '/drafts/detail',
      opts: { max: 60, bucket: 'douyin:detail' },
      handler: async (req) => {
        const q = query(req)
        return drafts.getDraftDetail(String(q.id || '').trim())
      },
    },
    {
      path: '/drafts/create',
      opts: { write: true, json: true, max: 15, bucket: 'douyin:create' },
      handler: async (req) => {
        const b = await readBody(req)
        if (!isPlainObject(b)) {
          return { ok: false, code: 400, message: '请求体必须是 JSON 对象' }
        }
        if (b.text !== undefined && typeof b.text !== 'string') {
          return { ok: false, code: 400, message: 'text 必须是字符串' }
        }
        if (b.requestId !== undefined && b.requestId !== null && typeof b.requestId !== 'string') {
          return { ok: false, code: 400, message: 'requestId 格式不合法' }
        }
        const requestId = typeof b.requestId === 'string' ? b.requestId.trim() : ''
        if (requestId && !REQUEST_ID_RE.test(requestId)) {
          return { ok: false, code: 400, message: 'requestId 格式不合法' }
        }
        return await drafts.createDraft({
          text: String(b.text || ''),
          withTranscript: b.withTranscript === true,
          withComments: b.withComments === true,
          withBgm: b.withBgm === true,
          force: b.force === true,
          requestId,
        })
      },
    },
    {
      path: '/drafts/file',
      opts: { binary: true, max: 120, bucket: 'douyin:file', rateMessage: '下载太频繁，请稍后再试' },
      handler: async (req, res) => {
        try {
          const method = String(req?.method || 'GET').toUpperCase()
          if (method !== 'GET' && method !== 'HEAD') {
            return sendJson(api, res, 405, { ok: false, code: 405, message: '仅支持 GET/HEAD 请求' })
          }
          const q = query(req)
          const id = String(q.id || '').trim()
          const asset = String(q.asset || '').trim()
          const found = drafts.resolveAssetFile(id, asset)
          if (!found.ok) {
            return sendJson(api, res, found.status || 404, { ok: false, code: found.status || 404, message: found.message })
          }

          const range = parseByteRange(req?.headers?.range, found.size)
          if (range?.unsatisfiable) {
            res.statusCode = 416
            res.setHeader?.('content-range', `bytes */${found.size}`)
            res.setHeader?.('cache-control', 'no-store')
            res.end?.()
            return undefined
          }

          const start = range ? range.start : 0
          const end = range ? range.end : Math.max(0, found.size - 1)
          const length = found.size === 0 ? 0 : (end - start + 1)

          res.statusCode = range ? 206 : 200
          res.setHeader?.('content-type', found.mime)
          res.setHeader?.('content-disposition', contentDispositionValue(found.name))
          res.setHeader?.('content-length', String(length))
          res.setHeader?.('accept-ranges', 'bytes')
          res.setHeader?.('cache-control', 'private, max-age=3600')
          res.setHeader?.('x-content-type-options', 'nosniff')
          res.setHeader?.('etag', `"${found.size}-${Math.trunc(found.mtimeMs)}"`)
          if (range) res.setHeader?.('content-range', `bytes ${start}-${end}/${found.size}`)

          if (method === 'HEAD' || length === 0) {
            res.end?.(Buffer.alloc(0))
            return undefined
          }

          if (typeof res?.write === 'function' && typeof res?.on === 'function') {
            return await new Promise((resolve) => {
              let settled = false
              const finish = () => {
                if (settled) return
                settled = true
                resolve(undefined)
              }
              const stream = createReadStream(found.path, { start, end })
              const cleanup = () => {
                if (!stream.destroyed) stream.destroy()
                finish()
              }
              res.on('close', cleanup)
              res.on('error', cleanup)
              res.on('finish', finish)
              stream.on('error', () => {
                if (!res.headersSent) res.statusCode = 500
                try { res.end?.() } catch {}
                finish()
              })
              stream.pipe(res)
            })
          }

          const buf = Buffer.allocUnsafe(length)
          const fd = openSync(found.path, 'r')
          try {
            let offset = 0
            while (offset < length) {
              const n = readSync(fd, buf, offset, length - offset, start + offset)
              if (!n) break
              offset += n
            }
            res.end?.(offset === length ? buf : buf.subarray(0, offset))
          } finally {
            closeSync(fd)
          }
          return undefined
        } catch {
          if (res && !res.headersSent) {
            return sendJson(api, res, 500, { ok: false, code: 500, message: '读取资产失败' })
          }
          try { res?.end?.() } catch {}
          return undefined
        }
      },
    },
    {
      path: '/drafts/action',
      opts: { write: true, json: true, max: 20, bucket: 'douyin:action' },
      handler: async (req) => {
        const b = await readBody(req)
        if (!isPlainObject(b)) {
          return { ok: false, code: 400, message: '请求体必须是 JSON 对象' }
        }
        if (b.requestId !== undefined && b.requestId !== null && typeof b.requestId !== 'string') {
          return { ok: false, code: 400, message: 'requestId 格式不合法' }
        }
        const requestId = typeof b.requestId === 'string' ? b.requestId.trim() : ''
        if (requestId && !REQUEST_ID_RE.test(requestId)) {
          return { ok: false, code: 400, message: 'requestId 格式不合法' }
        }
        return await drafts.runAction({
          id: typeof b.id === 'string' ? b.id.trim() : '',
          action: typeof b.action === 'string' ? b.action.trim() : '',
          count: b.count,
          name: b.name,
          requestId,
        })
      },
    },
    {
      path: '/drafts/delete',
      opts: { write: true, json: true, max: 30, bucket: 'douyin:delete' },
      handler: async (req) => {
        const b = await readBody(req)
        if (!isPlainObject(b)) {
          return { ok: false, code: 400, message: '请求体必须是 JSON 对象' }
        }
        return drafts.deleteDrafts({ id: b.id, ids: b.ids })
      },
    },
    {
      path: '/drafts/prune',
      opts: { write: true, json: true, max: 6, bucket: 'douyin:prune' },
      handler: async (req) => {
        const b = await readBody(req)
        if (!isPlainObject(b)) {
          return { ok: false, code: 400, message: '请求体必须是 JSON 对象' }
        }
        const mode = b.mode === undefined || b.mode === '' ? 'expired' : String(b.mode).trim()
        if (!VALID_PRUNE_MODES.has(mode)) {
          return { ok: false, code: 400, message: "mode 仅支持 'expired' 或 'unpinned'" }
        }
        const r = drafts.prune({ mode })
        return { ok: true, ...r }
      },
    },
  ]

  return { defs }
}

/** 将草稿箱 8 条开放路由反向挂载到 mobile-console（处理乱序启动与销毁注销）。 */
export function mountDouyinAppRoutes(api, { drafts } = {}) {
  const { defs } = createDouyinAppRouteDefs({ api, drafts })

  const attach = () => {
    const mc = api?.use?.('mobile-console')
    if (typeof mc?.registerNamespace !== 'function') return false
    mc.registerNamespace('douyin', defs, { moduleId: 'douyin-save' })
    return true
  }

  const mounted = attach()
  api?.on?.('module/start', (id) => {
    if (id === 'mobile-console') attach()
  })
  api?.onDispose?.(() => {
    try { api?.use?.('mobile-console')?.unregisterNamespace?.('douyin') } catch {}
  })

  return {
    mounted,
    defs,
    getMobileSummary: () => drafts.getMobileSummary(),
  }
}
