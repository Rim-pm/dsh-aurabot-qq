// 表情包开放接口：分页查询（带内容哈希乐观锁）、原图与透明缩略图（ETag/304）、改名/删除/批量删/上传。

import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createThumbLoader, findSharp, resolveFfmpeg, THUMB_WIDTHS } from './thumb.mjs'

const APP_UPLOAD_MAX_BYTES = 8 * 1024 * 1024

export function revOfLibrary(lib) {
  const items = Array.isArray(lib?.items) ? lib.items : []
  const snapshot = items.map((it) => [
    it.md5 || '',
    it.name || '',
    Array.isArray(it.tags) ? it.tags : [],
    it.file || '',
    it.emojiId || '',
  ])
  return 'sha1:' + createHash('sha1').update(JSON.stringify(snapshot)).digest('hex').slice(0, 16)
}

function revOfBody(b) {
  if (!b || b.rev === undefined || b.rev === null || b.rev === '') return ''
  return String(b.rev)
}

function stickerType(it) {
  const ext = String(it?.file || '').split('.').pop()?.toLowerCase()
  return ext === 'png' ? 'image/png' : ext === 'gif' ? 'image/gif' : ext === 'webp' ? 'image/webp' : 'image/jpeg'
}

function etagMatches(header, etag) {
  return String(header || '').split(',').some((part) => {
    const tag = part.trim().replace(/^W\//, '')
    return tag === '*' || tag === etag
  })
}

function formatBytes(bytes) {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`
  return `${bytes} B`
}

export function mountStickerRoutes(kit, api, { dataRoot } = {}) {
  const { open, openWrite, readBody, query, send } = kit
  const rootDir = dataRoot || dirname(dirname(api.dataDir()))
  const thumbDir = join(api.dataDir(), 'thumbs')

  let sharpPromise = null
  const getSharp = () => sharpPromise || (sharpPromise = findSharp())
  const loadThumb = createThumbLoader({
    thumbDir,
    getSharp,
    getFfmpeg: () => resolveFfmpeg(api),
    log: api.log,
  })

  const storeOf = () => api.use?.('stickers') || null
  const offResult = () => ({ ok: false, moduleOff: true, message: '表情包模块没在运行' })

  const readStickerMedia = (it) => {
    const viaMedia = api.core?.media?.sticker?.(it.md5)
    if (viaMedia?.bytes) return { buf: viaMedia.bytes, type: viaMedia.type || stickerType(it) }
    const file = it?.file ? join(rootDir, 'stickers', it.file) : ''
    if (file && existsSync(file)) {
      try { return { buf: readFileSync(file), type: stickerType(it) } } catch {}
    }
    return null
  }

  open('/stickers', async (req) => {
    const store = storeOf()
    if (!store) return offResult()
    const q = query(req)
    const limit = Math.min(200, Math.max(1, Math.trunc(Number(q.limit) || 40)))
    const offset = Math.max(0, Math.trunc(Number(q.offset) || 0))
    const lib = store.library()
    const rev = revOfLibrary(lib)
    const all = (lib.items || []).slice().reverse()
    const items = all.slice(offset, offset + limit).map((it) => ({ ...it, rev }))
    return { ok: true, items, total: all.length, hasMore: offset + limit < all.length, rev }
  })

  open('/sticker/image', async (req, res) => {
    const store = storeOf()
    if (!store) return send(res, 404, '')
    const md5 = String(query(req).md5 || '')
    const it = (store.library().items || []).find((i) => i.md5 === md5)
    if (!it) return send(res, 404, '')
    const media = readStickerMedia(it)
    if (!media) return send(res, 404, '')
    const etag = `"${it.md5}"`
    res.setHeader?.('cache-control', 'public, max-age=31536000, immutable')
    res.setHeader?.('etag', etag)
    if (etagMatches(req.headers?.['if-none-match'], etag)) {
      res.statusCode = 304
      res.end?.()
      return undefined
    }
    res.statusCode = 200
    res.setHeader?.('content-type', media.type)
    res.end?.(media.buf)
    return undefined
  }, { binary: true })

  open('/sticker/thumb', async (req, res) => {
    const store = storeOf()
    if (!store) return send(res, 404, '')
    const q = query(req)
    const md5 = String(q.md5 || '')
    const it = (store.library().items || []).find((i) => i.md5 === md5)
    if (!it) return send(res, 404, '')
    const w = THUMB_WIDTHS.includes(Number(q.w)) ? Number(q.w) : 160
    const etag = `"${md5}-${w}"`
    if (etagMatches(req.headers?.['if-none-match'], etag)) {
      res.statusCode = 304
      res.setHeader?.('cache-control', 'public, max-age=31536000, immutable')
      res.setHeader?.('etag', etag)
      res.end?.()
      return undefined
    }
    const media = readStickerMedia(it)
    if (!media) return send(res, 404, '')
    const out = await loadThumb({
      md5,
      w,
      readSource: async () => media.buf,
      sourceType: media.type,
    })
    if (!out) return send(res, 404, '')
    res.statusCode = 200
    res.setHeader?.('content-type', out.type)
    if (out.fallback) {
      res.setHeader?.('cache-control', 'no-store')
    } else {
      res.setHeader?.('cache-control', 'public, max-age=31536000, immutable')
      res.setHeader?.('etag', etag)
    }
    res.end?.(out.buf)
    return undefined
  }, { binary: true })

  const editOpts = { write: true, json: false, max: 30, bucket: 'stickers:write' }

  openWrite('/sticker/rename', async (req) => {
    const store = storeOf()
    if (!store) return offResult()
    const b = await readBody(req)
    const md5 = String(b?.md5 || '').trim()
    if (!md5) return { ok: false, code: 400, message: '缺少 md5' }
    if (b.name !== undefined && typeof b.name !== 'string') return { ok: false, code: 400, message: 'name 要是字符串' }
    if (b.tags !== undefined && !Array.isArray(b.tags)) return { ok: false, code: 400, message: 'tags 要是数组' }
    if (b.name === undefined && b.tags === undefined) return { ok: false, code: 400, message: '要说改成什么' }
    const lib = store.library()
    const curRev = revOfLibrary(lib)
    const curItem = (lib.items || []).find((i) => i.md5 === md5)
    const sentRev = revOfBody(b)
    if (sentRev && sentRev !== curRev) {
      return {
        ok: false,
        code: 409,
        message: '表情已被别处修改',
        ...(curItem ? { item: { ...curItem, rev: curRev } } : {}),
        rev: curRev,
      }
    }
    const r = store.rename(md5, b.name, b.tags)
    if (!r?.ok) return { ok: false, code: 404, message: '表情不存在' }
    const nextRev = revOfLibrary(store.library())
    api.log?.info?.('手机端改名 %s → %s', md5.slice(0, 8), r.item?.name || '')
    return { ok: true, item: { ...r.item, rev: nextRev }, rev: nextRev }
  }, editOpts)

  openWrite('/sticker/delete', async (req) => {
    const store = storeOf()
    if (!store) return offResult()
    const b = await readBody(req)
    const md5 = String(b?.md5 || '').trim()
    if (!md5) return { ok: false, code: 400, message: '缺少 md5' }
    const lib = store.library()
    const curRev = revOfLibrary(lib)
    const curItem = (lib.items || []).find((i) => i.md5 === md5)
    const sentRev = revOfBody(b)
    if (sentRev && sentRev !== curRev) {
      return {
        ok: false,
        code: 409,
        message: '表情已被别处修改',
        ...(curItem ? { item: { ...curItem, rev: curRev } } : {}),
        rev: curRev,
      }
    }
    const fromQQ = b.fromQQ === true
    if (!curItem) return { ok: true, rev: curRev }
    const r = await store.remove(md5, { fromQQ })
    const nextRev = revOfLibrary(store.library())
    if (r?.ok) api.log?.info?.('手机端删除表情 %s（QQ 收藏%s）', md5.slice(0, 8), fromQQ ? '一起删' : '保留')
    return { ok: true, rev: nextRev }
  }, editOpts)

  openWrite('/sticker/delete-batch', async (req) => {
    const store = storeOf()
    if (!store) return offResult()
    const b = await readBody(req)
    const list = Array.isArray(b?.md5s) ? b.md5s.map((x) => String(x || '').trim()).filter(Boolean) : []
    if (!list.length) return { ok: false, code: 400, message: '没选表情' }
    const lib = store.library()
    const curRev = revOfLibrary(lib)
    const sentRev = revOfBody(b)
    if (sentRev && sentRev !== curRev) {
      return { ok: false, code: 409, message: '表情已被别处修改', conflicts: list, rev: curRev }
    }
    const fromQQ = b.fromQQ === true
    const r = await store.removeMany(list, { fromQQ })
    const nextRev = revOfLibrary(store.library())
    if (!r?.ok) return { ok: true, removed: 0, message: r?.message || '这些表情已经不在库里了', rev: nextRev }
    api.log?.info?.('手机端批量删除表情 %s 张（QQ 收藏%s）', r.removed, fromQQ ? '一起删' : '保留')
    return { ok: true, removed: r.removed, rev: nextRev }
  }, editOpts)

  openWrite('/sticker/upload', async (req) => {
    const store = storeOf()
    if (!store) return offResult()
    const b = await readBody(req)
    const buf = Buffer.from(String(b?.data || '').replace(/^data:[^,]+,/, ''), 'base64')
    if (!buf.length) return { ok: false, code: 400, message: '图片是空的' }
    if (buf.length > APP_UPLOAD_MAX_BYTES) {
      return { ok: false, code: 413, message: `图片太大：${formatBytes(buf.length)}，手机上传最多 ${formatBytes(APP_UPLOAD_MAX_BYTES)}` }
    }
    const toQQ = b.toQQ === true
    const r = await store.addFromBuffer(buf, {
      name: typeof b.name === 'string' ? b.name : '',
      tags: Array.isArray(b.tags) ? b.tags : [],
      from: 'panel',
      toQQ,
    })
    if (!r?.ok) return { ok: false, code: 400, message: r?.reason || '没存成' }
    const nextRev = revOfLibrary(store.library())
    api.log?.info?.('手机端上传表情 %s%s', r.item.md5.slice(0, 8), r.existed ? '（已有）' : '')
    return { ok: true, existed: Boolean(r.existed), item: { ...r.item, rev: nextRev }, rev: nextRev, toQQ }
  }, { write: true, json: false, max: 5, bucket: 'stickers:upload' })
}
