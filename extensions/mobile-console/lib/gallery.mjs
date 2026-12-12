// 画廊与手机生图开放接口：列表、原图缓存、按提示词/参考图生成并落盘图库。

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, isAbsolute, join, normalize, relative } from 'node:path'

const IMG_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif'])

function mimeOfBytes(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return 'image/png'
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png'
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg'
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) return 'image/gif'
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp'
  return 'image/png'
}

function drawReason(error) {
  if (error?.gifRequestError) return error.message
  if (error?.imageStatus) return `接口返回 HTTP ${error.imageStatus}`
  if (error?.imageNetworkFailure) return error.name === 'TimeoutError' ? '连接超时' : '连接失败'
  const m = String(error?.message || '')
  if (m.includes('不支持参考图')) return '该模型不支持参考图'
  if (m.includes('登录')) return '订阅登录不可用'
  return '生图请求失败'
}

function createPaintingFallback(dirPath) {
  const safeName = (file) => {
    const name = String(file || '').trim()
    if (!name || name !== basename(name) || isAbsolute(name) || name.includes('\0')) return ''
    const full = normalize(join(dirPath, name))
    if (relative(dirPath, full).startsWith('..')) return ''
    return IMG_EXT.has(extname(name).toLowerCase()) ? name : ''
  }
  const metaOf = (file) => {
    const base = String(file || '').replace(/\.[^.]+$/, '')
    const m = /^(\d{8})-(\d{6})-(.*)$/.exec(base)
    if (!m) return { at: 0, prompt: base }
    const [, ymd, hms] = m
    const at = new Date(
      Number(ymd.slice(0, 4)), Number(ymd.slice(4, 6)) - 1, Number(ymd.slice(6, 8)),
      Number(hms.slice(0, 2)), Number(hms.slice(2, 4)), Number(hms.slice(4, 6)),
    ).getTime()
    return { at: Number.isFinite(at) ? at : 0, prompt: m[3] || '' }
  }
  return {
    listPaintings({ limit = 20 } = {}) {
      const raw = Number(limit)
      const n = Math.min(50, Math.max(1, Math.round(Number.isFinite(raw) ? raw : 20)))
      let names = []
      try { names = readdirSync(dirPath).filter((f) => IMG_EXT.has(extname(f).toLowerCase())) } catch { return { items: [], total: 0, limit: n } }
      const all = []
      for (const file of names) {
        try {
          const st = statSync(join(dirPath, file))
          const m = metaOf(file)
          all.push({ file, bytes: st.size, at: m.at || st.mtimeMs, prompt: m.prompt })
        } catch {}
      }
      all.sort((a, b) => b.at - a.at)
      return { items: all.slice(0, n), total: all.length, limit: n }
    },
    paintingPath(file) {
      const name = safeName(file)
      if (!name) return ''
      const full = join(dirPath, name)
      return existsSync(full) ? full : ''
    },
    savePainting(buf, prompt, { now = new Date() } = {}) {
      try {
        mkdirSync(dirPath, { recursive: true })
        const p = (n) => String(n).padStart(2, '0')
        const stamp = `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`
        const slug = String(prompt || '图').replace(/[\\/:*?"<>|\s]+/g, '-').slice(0, 20)
        const mime = mimeOfBytes(buf)
        const ext = ({ 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' })[mime] || 'png'
        const file = join(dirPath, `${stamp}-${slug}.${ext}`)
        writeFileSync(file, buf)
        return file
      } catch {
        return ''
      }
    },
  }
}

export function mountGalleryRoutes(kit, api, { dataRoot, paintings } = {}) {
  const { open, openWrite, readBody, query, send } = kit
  const rootDir = dataRoot || dirname(dirname(api.dataDir()))
  const fallback = createPaintingFallback(join(rootDir, 'imagegen'))

  const paintingsApi = () => {
    if (paintings) return paintings
    try {
      const lib = api.lib?.('features/paintings.js')
      if (lib && typeof lib.listPaintings === 'function' && typeof lib.paintingPath === 'function' && typeof lib.savePainting === 'function') {
        return lib
      }
    } catch {}
    return fallback
  }

  open('/gallery', async (req) => {
    const q = query(req)
    const limit = q && q.limit ? Number(q.limit) : (api.config?.()?.imageGen?.galleryShown ?? 20)
    return { ok: true, ...paintingsApi().listPaintings({ limit }) }
  })

  open('/gallery/image', async (req, res) => {
    const p = paintingsApi().paintingPath(query(req).file)
    if (!p) return send(res, 404, '')
    const buf = readFileSync(p)
    const mimeFn = api.core?.media?.mimeOf || mimeOfBytes
    const type = String(mimeFn(buf) || 'image/png')
    res.statusCode = 200
    res.setHeader?.('content-type', type)
    res.setHeader?.('cache-control', 'public, max-age=86400')
    res.end?.(buf)
    return undefined
  }, { binary: true })

  openWrite('/image/draw', async (req) => {
    const gen = api.use?.('imagegen')
    if (!gen) return { ok: false, moduleOff: true, message: '生图模块没在运行' }
    const b = await readBody(req)
    const prompt = String(b?.prompt || '').trim()
    if (!prompt) return { ok: false, code: 400, message: '要画什么？' }
    if (!gen.enabled?.()) return { ok: false, message: gen.notReadyReason?.() || '画图服务还没配好' }
    const format = b?.format === 'gif' ? 'gif' : 'static'
    if (format === 'gif' && !api.config?.()?.imageGen?.allowGif) return { ok: false, message: 'GIF 动图还没开启' }
    const shape = ['square', 'portrait', 'landscape', 'wide'].includes(b?.shape) ? b.shape : undefined
    const size = typeof b?.size === 'string' ? b.size : undefined
    const count = Math.max(1, Math.min(4, Number(b?.count) || 1))
    let image = null
    if (typeof b?.image === 'string' && b.image) {
      const buf = Buffer.from(b.image.replace(/^data:[^,]+,/, ''), 'base64')
      if (!buf.length) return { ok: false, code: 400, message: '参考图是空的' }
      if (buf.length > 8 * 1024 * 1024) return { ok: false, code: 413, message: '参考图太大（最多 8MB）' }
      image = buf
    }
    let out
    try {
      out = await gen.generate(prompt, { format, shape, size, count, image })
    } catch (error) {
      return { ok: false, message: `生图失败：${drawReason(error)}` }
    }
    const bufs = (Array.isArray(out) ? out : [out]).filter((x) => Buffer.isBuffer(x) && x.length)
    if (!bufs.length) return { ok: false, message: '生图接口没有返回图片' }
    const at = Date.now()
    const saveFn = paintingsApi().savePainting
    const files = bufs.map((buf, i) => saveFn(buf, prompt, { now: new Date(at + i * 1000) })).filter(Boolean).map((p) => basename(p))
    if (!files.length) return { ok: false, message: '画好了，但存图失败' }
    return {
      ok: true,
      count: files.length,
      files,
      items: files.map((file) => ({ file, url: `/ext/mobile-console/gallery/image?file=${encodeURIComponent(file)}` })),
      message: files.length > 1 ? `画好了 ${files.length} 张` : '画好了',
    }
  }, { write: true, json: true, max: 3, bucket: 'imagegen:draw', rateMessage: '画得太频繁，请稍后再试' })
}
