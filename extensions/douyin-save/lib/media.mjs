// 媒体下载、ffmpeg 探测、DASH 合并、BGM 提取、图集转码/缩放、文本分段与发送辅助。

import {
  existsSync, mkdirSync, writeFileSync, readFileSync, rmSync,
  createWriteStream, renameSync, statSync, openSync, readSync, closeSync,
} from 'node:fs'
import { join, dirname } from 'node:path'
import { pathToFileURL } from 'node:url'
import { homedir } from 'node:os'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { UA, REFERER } from './links.mjs'

const run = promisify(execFile)
const WORKSPACE = join(homedir(), 'Aurabot', 'qq-chats')
const FFMPEG_EXE = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'

/** 一条 QQ 消息最多带多少字；文字稿超过就分几条发。 */
export const MSG_CHARS = 1500
/** 文字稿太长当文件发时，聊天里留的开头预览。 */
export const PREVIEW_CHARS = 500
/** quiet 模式（不往聊天里发）一次给模型多少字：多了白烧 token，后面省略。 */
export const QUIET_CHARS = 3000
/** douyin_look 一次给模型看多少：文字稿最多这么多字（后面省略）。 */
export const LOOK_CHARS = 1200
/** douyin_look 图集最多把几张图交给她看（每张都要占视觉 token，别贪多）。 */
export const LOOK_IMAGES = 3
/** 交给她看的图缩到多大：图集原图常常 2~4 MB，不缩会占满上下文。 */
export const LOOK_SIDE = 768
export const LOOK_BYTES = 300 * 1024
/** 图集发送硬上限：避开宿主 20 张硬上限，控制在 9 张以内。 */
export const HARD_MAX_IMAGES = 9
/** 草稿箱单图集上限：落盘仅给手机端分页预览与自存，不走 QQ 群发限制。 */
export const DRAFT_MAX_IMAGES = 30
/** BGM 转语音条上限：超过 3 分钟或 10 MB 退回音频文件发送。 */
export const BGM_VOICE_MAX_MS = 180_000
export const BGM_VOICE_MAX_BYTES = 10 * 1024 * 1024
/** 连续这么久没收到新字节就判成节点卡死，尽快切备选线路或放弃。 */
export const STALL_TIMEOUT_MS = 15_000
/** 视频消息改走 base64:// 的体积上限（与宿主 hub.js FILE_BASE64_MAX 对齐）。 */
const VIDEO_BASE64_MAX = 30 * 1024 * 1024

function isSendFailed(res, cfg) {
  return cfg?.enabled !== false && cfg?.dryRun !== true && (res === null || res === false)
}

function isUncertainError(error) {
  return /timeout|超时|ETIMEDOUT|ECONNRESET|socket hang up|aborted/i.test(String(error?.message || error || ''))
}

function imageSegmentsOf(files, useBase64) {
  return files.map((f) => ({
    type: 'image',
    data: { file: useBase64 ? 'base64://' + readFileSync(f).toString('base64') : pathToFileURL(f).href },
  }))
}

/**
 * 多路径探测 ffmpeg：
 * 设置项显式路径 > 宿主 media.ffmpegPath() > 全局 config.bili.ffmpegPath > PATH > 常见系统目录。
 */
export function detectFfmpeg(configured = '', api = null, { pathEnv = process.env.PATH || '', exists = existsSync, platform = process.platform } = {}) {
  const cands = []
  const own = String(configured || '').trim()
  if (own && own !== 'ffmpeg' && own !== 'ffmpeg.exe') cands.push(own)

  try {
    const corePath = api?.core?.media?.ffmpegPath?.()
    if (corePath) cands.push(String(corePath).trim())
  } catch {}

  try {
    const biliPath = api?.config?.()?.bili?.ffmpegPath
    if (biliPath) cands.push(String(biliPath).trim())
  } catch {}

  const sep = platform === 'win32' ? ';' : ':'
  const exe = platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'
  for (const d of String(pathEnv || '').split(sep)) {
    const dir = d.trim()
    if (dir) cands.push(join(dir, exe))
  }

  if (platform === 'win32') {
    cands.push('C:\\ffmpeg\\bin\\ffmpeg.exe', 'C:\\Program Files\\ffmpeg\\bin\\ffmpeg.exe')
  } else {
    cands.push('/usr/bin/ffmpeg', '/usr/local/bin/ffmpeg', '/opt/homebrew/bin/ffmpeg')
  }

  for (const c of cands) {
    if (!c) continue
    try {
      if (exists(c)) return c
    } catch {}
  }
  return ''
}

/** 压成一行、截断：评论和标题里常有换行，直接拼进消息会乱。 */
export function oneLine(value, max) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, Math.max(1, Number(max) || 80))
}

/** 毫秒 → 3:05；没有时长就返回空串。 */
export function mmss(ms) {
  const total = Math.round((Number(ms) || 0) / 1000)
  if (total <= 0) return ''
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`
}

/** 文件名里不能有的字符去掉，免得写盘失败。 */
export function safeName(value) {
  return String(value || '').replace(/[\\/:*?"<>|\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 40)
}

function stamp() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

function tmpDirOf(api) {
  return join(String(api.config()?.workspaceDir || '').trim() || WORKSPACE, '_douyin_tmp', `${stamp()}-${Math.random().toString(36).slice(2, 6)}`)
}

/** 把长文本按句子边界切开，尽量每段不超过 size 字。 */
export function splitText(text, size = MSG_CHARS) {
  const s = String(text || '').replace(/\r\n/g, '\n').trim()
  if (!s) return []
  const limit = Math.max(200, Number(size) || MSG_CHARS)
  if (s.length <= limit) return [s]
  const out = []
  let rest = s
  while (rest.length > limit) {
    const window = rest.slice(0, limit)
    let cut = Math.max(
      window.lastIndexOf('。'), window.lastIndexOf('！'), window.lastIndexOf('？'),
      window.lastIndexOf('\n'), window.lastIndexOf('；'), window.lastIndexOf('，'),
    )
    if (cut < limit * 0.5) cut = limit - 1
    const part = rest.slice(0, cut + 1).trim()
    if (part) out.push(part)
    rest = rest.slice(cut + 1).trim()
  }
  if (rest) out.push(rest)
  return out
}

/**
 * 截到 max 字以内，尽量断在句子 / 换行处；返回正文和还剩多少字（给模型看时别一次灌几千字）。
 */
export function cutText(text, max) {
  const s = String(text || '').trim()
  const limit = Math.max(100, Number(max) || QUIET_CHARS)
  if (s.length <= limit) return { text: s, more: 0 }
  const window = s.slice(0, limit)
  const cut = Math.max(
    window.lastIndexOf('。'), window.lastIndexOf('！'), window.lastIndexOf('？'),
    window.lastIndexOf('\n'), window.lastIndexOf('；'),
  )
  const end = cut >= limit * 0.5 ? cut + 1 : limit
  return { text: s.slice(0, end).trim(), more: s.length - end }
}

/** 转写结果 → 文字稿正文（没成的时候是空串）。 */
export function transcriptText(payload) {
  const data = payload?.data && typeof payload.data === 'object' ? payload.data : payload
  return String(data?.text || '').trim()
}

/** 评论列表 → 聊天里能看的一段话（一条都没有就返回空串）。 */
export function formatComments(payload, { max = 10, title = '' } = {}) {
  const data = payload?.data && typeof payload.data === 'object' ? payload.data : payload
  const items = (Array.isArray(data?.items) ? data.items : []).slice(0, Math.max(1, Number(max) || 10))
  if (!items.length) return ''
  const lines = items.map((c, i) => {
    const nick = oneLine(c?.author?.nickname, 20) || '匿名'
    const body = oneLine(c?.text, 120)
    const bits = []
    if (Number(c?.digg_count)) bits.push(`赞 ${Number(c.digg_count)}`)
    if (Number(c?.reply_count)) bits.push(`${Number(c.reply_count)} 条回复`)
    if (c?.is_pinned) bits.push('置顶')
    return `${i + 1}. ${nick}：${body}${bits.length ? `（${bits.join(' · ')}）` : ''}`
  })
  const head = title ? `《${oneLine(title, 30)}》的评论` : '评论'
  return `${head}（${items.length} 条）：\n${lines.join('\n')}`
}

/** 带体积保护、空闲断流超时与备选链接的媒体下载。 */
export async function grab(url, { referer = REFERER.douyin, cookie = '', timeoutMs = 60000, stallTimeoutMs = STALL_TIMEOUT_MS, maxBytes = 0, fetchImpl = fetch } = {}) {
  const headers = { 'user-agent': UA, referer }
  if (String(cookie || '').trim()) headers.cookie = String(cookie).trim()
  const ctrl = new AbortController()
  let abortReason = ''
  let totalTimer = null
  let stallTimer = null
  let abortReject = null
  const abortPromise = new Promise((_resolve, reject) => { abortReject = reject })
  const triggerAbort = (reason) => {
    if (!abortReason) abortReason = reason
    ctrl.abort()
    abortReject?.(new Error(reason === 'stall' ? '下载中途卡住（长时间无数据）' : '下载超时'))
  }
  const resetStall = () => {
    clearTimeout(stallTimer)
    const wait = Math.min(Number(stallTimeoutMs) || STALL_TIMEOUT_MS, Number(timeoutMs) || 60000)
    if (wait > 0) {
      stallTimer = setTimeout(() => triggerAbort('stall'), wait)
    }
  }
  if (Number(timeoutMs) > 0) {
    totalTimer = setTimeout(() => triggerAbort('total'), Number(timeoutMs))
  }
  resetStall()

  let reader = null
  try {
    const res = await Promise.race([fetchImpl(url, { headers, signal: ctrl.signal }), abortPromise])
    if (!res.ok) throw new Error(`下载媒体失败：HTTP ${res.status}`)
    const cl = Number(res.headers.get('content-length') || 0)
    if (maxBytes > 0 && cl > maxBytes) {
      res.body?.cancel?.().catch(() => {})
      throw new Error(`媒体太大（${(cl / 1024 / 1024).toFixed(1)} MB，超过上限）`)
    }
    let buf
    if (res.body && typeof res.body.getReader === 'function') {
      reader = res.body.getReader()
      const chunks = []
      let total = 0
      while (true) {
        resetStall()
        const { done, value } = await Promise.race([reader.read(), abortPromise])
        if (done) break
        const chunk = Buffer.from(value)
        total += chunk.length
        if (maxBytes > 0 && total > maxBytes) {
          await reader.cancel().catch(() => {})
          throw new Error(`媒体太大（${(total / 1024 / 1024).toFixed(1)} MB，超过上限）`)
        }
        chunks.push(chunk)
      }
      buf = Buffer.concat(chunks, total)
    } else {
      resetStall()
      buf = Buffer.from(await Promise.race([res.arrayBuffer(), abortPromise]))
      if (maxBytes > 0 && buf.length > maxBytes) {
        throw new Error(`媒体太大（${(buf.length / 1024 / 1024).toFixed(1)} MB，超过上限）`)
      }
    }
    return { buf, type: String(res.headers.get('content-type') || '') }
  } catch (error) {
    if (abortReason === 'stall') throw new Error('下载中途卡住（长时间无数据）')
    if (abortReason === 'total') throw new Error('下载超时')
    throw error
  } finally {
    clearTimeout(totalTimer)
    clearTimeout(stallTimer)
    if (reader) {
      if (abortReason) { try { await reader.cancel().catch(() => {}) } catch {} }
      try { reader.releaseLock?.() } catch {}
    }
  }
}

async function grabAny(urls, opts) {
  const list = (Array.isArray(urls) ? urls : [urls]).filter(Boolean)
  let lastError = new Error('没有可用的下载地址')
  for (const u of list) {
    try {
      return await grab(u, opts)
    } catch (error) {
      lastError = error
      if (/媒体太大/.test(error.message)) throw error
    }
  }
  throw lastError
}

function writeChunkToStream(ws, chunk) {
  return new Promise((resolve, reject) => {
    const ok = ws.write(chunk)
    if (ok) return resolve()
    const cleanup = () => {
      ws.off('drain', onDrain)
      ws.off('error', onErr)
      ws.off('close', onClose)
    }
    const onDrain = () => { cleanup(); resolve() }
    const onErr = (err) => { cleanup(); reject(err) }
    const onClose = () => { cleanup(); reject(new Error('写入流提前关闭')) }
    ws.on('drain', onDrain)
    ws.on('error', onErr)
    ws.on('close', onClose)
  })
}

function finishWriteStream(ws) {
  return new Promise((resolve, reject) => {
    if (ws.destroyed || ws.closed) return resolve()
    const cleanup = () => {
      ws.off('close', onClose)
      ws.off('error', onErr)
    }
    const onClose = () => { cleanup(); resolve() }
    const onErr = (err) => { cleanup(); reject(err) }
    ws.once('close', onClose)
    ws.once('error', onErr)
    ws.end()
  })
}

function abortWriteStream(ws) {
  return new Promise((resolve) => {
    if (!ws || ws.destroyed || ws.closed) return resolve()
    const done = () => {
      ws.off('close', done)
      ws.off('error', done)
      resolve()
    }
    ws.once('close', done)
    ws.once('error', done)
    ws.destroy()
  })
}

/**
 * 低内存流式写盘：边读 res.body 边写入 `${destFile}.part`（含背压处理），
 * 保留空闲断流超时与 maxBytes 硬上限，完成后原子重命名为 destFile。
 */
export async function grabToFile(url, destFile, {
  referer = REFERER.douyin,
  cookie = '',
  timeoutMs = 60000,
  stallTimeoutMs = STALL_TIMEOUT_MS,
  maxBytes = 0,
  fetchImpl = fetch,
  onProgress = null,
} = {}) {
  const headers = { 'user-agent': UA, referer }
  if (String(cookie || '').trim()) headers.cookie = String(cookie).trim()
  const ctrl = new AbortController()
  let abortReason = ''
  let totalTimer = null
  let stallTimer = null
  let abortReject = null
  const abortPromise = new Promise((_resolve, reject) => { abortReject = reject })
  const triggerAbort = (reason) => {
    if (!abortReason) abortReason = reason
    ctrl.abort()
    abortReject?.(new Error(reason === 'stall' ? '下载中途卡住（长时间无数据）' : '下载超时'))
  }
  const resetStall = () => {
    clearTimeout(stallTimer)
    const wait = Math.min(Number(stallTimeoutMs) || STALL_TIMEOUT_MS, Number(timeoutMs) || 60000)
    if (wait > 0) {
      stallTimer = setTimeout(() => triggerAbort('stall'), wait)
    }
  }
  if (Number(timeoutMs) > 0) {
    totalTimer = setTimeout(() => triggerAbort('total'), Number(timeoutMs))
  }
  resetStall()

  const partFile = `${destFile}.part`
  mkdirSync(dirname(destFile), { recursive: true })
  let reader = null
  let ws = null
  let wsErr = null
  let committed = false

  try {
    const res = await Promise.race([fetchImpl(url, { headers, signal: ctrl.signal }), abortPromise])
    if (!res.ok) throw new Error(`下载媒体失败：HTTP ${res.status}`)
    const cl = Number(res.headers.get('content-length') || 0)
    if (maxBytes > 0 && cl > maxBytes) {
      res.body?.cancel?.().catch(() => {})
      throw new Error(`媒体太大（${(cl / 1024 / 1024).toFixed(1)} MB，超过上限）`)
    }

    const expectedTotal = cl > 0 ? cl : 0
    ws = createWriteStream(partFile, { flags: 'w' })
    ws.on('error', (err) => { wsErr = err })

    let total = 0
    let lastEmitAt = 0
    const emitBytes = (force = false) => {
      if (typeof onProgress !== 'function') return
      const nowMs = Date.now()
      if (!force && nowMs - lastEmitAt < 250) return
      lastEmitAt = nowMs
      try { onProgress({ loaded: total, total: expectedTotal }) } catch {}
    }

    if (res.body && typeof res.body.getReader === 'function') {
      reader = res.body.getReader()
      while (true) {
        resetStall()
        const { done, value } = await Promise.race([reader.read(), abortPromise])
        if (done) break
        if (wsErr) throw wsErr
        const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value)
        if (!chunk.length) continue
        total += chunk.length
        if (maxBytes > 0 && total > maxBytes) {
          await reader.cancel().catch(() => {})
          throw new Error(`媒体太大（${(total / 1024 / 1024).toFixed(1)} MB，超过上限）`)
        }
        await Promise.race([writeChunkToStream(ws, chunk), abortPromise])
        emitBytes(false)
      }
    } else {
      resetStall()
      const arr = await Promise.race([res.arrayBuffer(), abortPromise])
      const buf = Buffer.from(arr)
      total = buf.length
      if (maxBytes > 0 && total > maxBytes) {
        throw new Error(`媒体太大（${(total / 1024 / 1024).toFixed(1)} MB，超过上限）`)
      }
      if (total > 0) await Promise.race([writeChunkToStream(ws, buf), abortPromise])
    }

    emitBytes(true)
    if (wsErr) throw wsErr
    await finishWriteStream(ws)
    renameSync(partFile, destFile)
    committed = true
    return { path: destFile, bytes: total, type: String(res.headers.get('content-type') || '') }
  } catch (error) {
    if (abortReason === 'stall') throw new Error('下载中途卡住（长时间无数据）')
    if (abortReason === 'total') throw new Error('下载超时')
    throw error
  } finally {
    clearTimeout(totalTimer)
    clearTimeout(stallTimer)
    if (reader) {
      if (abortReason) { try { await reader.cancel().catch(() => {}) } catch {} }
      try { reader.releaseLock?.() } catch {}
    }
    if (!committed) {
      await abortWriteStream(ws)
      try { rmSync(partFile, { force: true }) } catch {}
    }
  }
}

/** 按备选链接顺序流式落盘；超过体积上限立即报错，其余错误自动切换下一条线路。 */
export async function grabAnyToFile(urls, destFile, opts) {
  const list = (Array.isArray(urls) ? urls : [urls]).filter(Boolean)
  let lastError = new Error('没有可用的下载地址')
  for (const u of list) {
    try {
      return await grabToFile(u, destFile, opts)
    } catch (error) {
      lastError = error
      if (/媒体太大/.test(error.message)) throw error
    }
  }
  throw lastError
}

/** 图集里的图多半是 webp，QQ 那边不一定认，转成 jpg 再发。 */
async function toJpeg(file, out, ffmpeg, runImpl = run) {
  if (!ffmpeg) return false
  try {
    await runImpl(ffmpeg, ['-y', '-loglevel', 'error', '-i', file, '-frames:v', '1', '-q:v', '3', out], { timeout: 30000 })
    return true
  } catch {
    return false
  }
}

/** 是不是 webp（看文件头）：webp 很多模型接口不认，交给模型看之前得转成 jpeg。 */
export function isWebp(buf) {
  return Boolean(buf && buf.length > 12 && buf[0] === 0x52 && buf[1] === 0x49 && buf[8] === 0x57)
}

/** 看文件头猜图片 MIME（面板缩略图的 data URL 用）。猜不出按 jpeg。 */
function sniffImage(buf) {
  if (!buf || buf.length < 4) return 'image/jpeg'
  if (isWebp(buf)) return 'image/webp'
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png'
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) return 'image/gif'
  return 'image/jpeg'
}

function extForImageMime(mime) {
  if (mime === 'image/png') return 'png'
  if (mime === 'image/gif') return 'gif'
  if (mime === 'image/webp') return 'webp'
  return 'jpg'
}

function readHeadBytes(file, maxLen = 16) {
  const fd = openSync(file, 'r')
  try {
    const buf = Buffer.alloc(maxLen)
    const n = readSync(fd, buf, 0, maxLen, 0)
    return buf.subarray(0, n)
  } finally {
    closeSync(fd)
  }
}

async function shrinkToThumbJpeg(api, buf, maxSide, ffmpeg, imgLibImpl = imgLib) {
  const img = imgLibImpl?.(api)
  if (!img) return null
  const resolved = typeof img.findFfmpeg === 'function'
    ? (img.findFfmpeg(ffmpeg) || ffmpeg)
    : ffmpeg
  if (typeof img.shrinkImage === 'function') {
    try {
      const out = await img.shrinkImage(buf, maxSide, resolved)
      if (Buffer.isBuffer(out) && out.length) return out
    } catch {}
  }
  if (typeof img.findSharp === 'function' && typeof img.shrinkWithSharp === 'function') {
    try {
      const sharp = await img.findSharp()
      const out = await img.shrinkWithSharp(sharp, buf, maxSide)
      if (Buffer.isBuffer(out) && out.length) return out
    } catch {}
  }
  return null
}

function draftAssetFileName(title, fallback, ext) {
  const base = safeName(title) || fallback
  return `${base}.${ext}`
}

async function saveCoverToDir(api, coverUrl, targetDir, { referer, cookie, ffmpeg, title, fetchImpl, runImpl }) {
  const url = String(coverUrl || '').trim()
  if (!url) return null
  const rawFile = join(targetDir, 'cover.raw')
  try {
    const got = await grabToFile(url, rawFile, {
      referer,
      cookie,
      timeoutMs: 15000,
      maxBytes: 8 * 1024 * 1024,
      fetchImpl,
    })
    const head = readHeadBytes(rawFile, 16)
    const webp = isWebp(head) || /webp/i.test(got.type) || /\.webp(\?|$)/i.test(url)
    let fileName = ''
    let mime = webp ? 'image/webp' : sniffImage(head)
    let bytes = got.bytes
    if (webp && ffmpeg) {
      const jpgName = 'cover.jpg'
      const jpgPath = join(targetDir, jpgName)
      if (await toJpeg(rawFile, jpgPath, ffmpeg, runImpl)) {
        try { rmSync(rawFile, { force: true }) } catch {}
        fileName = jpgName
        mime = 'image/jpeg'
        bytes = statSync(jpgPath).size
      }
    }
    if (!fileName) {
      const ext = extForImageMime(mime)
      fileName = `cover.${ext}`
      renameSync(rawFile, join(targetDir, fileName))
      bytes = statSync(join(targetDir, fileName)).size
    }
    const ext = extForImageMime(mime)
    return {
      key: 'cover',
      fileName,
      mime,
      bytes,
      name: draftAssetFileName(title, 'cover', ext),
    }
  } catch (error) {
    api.log?.debug?.('草稿封面落盘失败（不影响正文）：', error.message)
    try { rmSync(rawFile, { force: true }) } catch {}
    return null
  }
}

async function createCoverThumb(api, coverPath, targetDir, { ffmpeg, imgLibImpl }) {
  try {
    const st = statSync(coverPath)
    if (!st.isFile() || st.size <= 0 || st.size > 25 * 1024 * 1024) return null
    const buf = readFileSync(coverPath)
    const thumbBuf = await shrinkToThumbJpeg(api, buf, 360, ffmpeg, imgLibImpl)
    if (!thumbBuf || !thumbBuf.length) return null
    const fileName = 'cover-thumb.jpg'
    writeFileSync(join(targetDir, fileName), thumbBuf)
    return {
      key: 'cover-thumb',
      fileName,
      mime: 'image/jpeg',
      bytes: thumbBuf.length,
      name: fileName,
    }
  } catch (error) {
    api.log?.debug?.('生成轻量封面缩略图失败（不影响正文）：', error.message)
    return null
  }
}

/**
 * 纯文件产出函数：把已解析的 MediaPost 媒体内容流式落盘到 targetDir，
 * 同时产出图集 360px 缩略图供移动端列表/九宫格秒开，不发送任何 QQ 消息。
 */
export async function materializeMedia(api, data, targetDir, settings, {
  maxImages,
  maxMB,
  fetchImpl = fetch,
  runImpl = run,
  detectFfmpegImpl = detectFfmpeg,
  imgLibImpl = imgLib,
  onProgress = null,
} = {}) {
  mkdirSync(targetDir, { recursive: true })
  const emitProgress = (patch) => {
    if (typeof onProgress !== 'function') return
    try { onProgress({ ...patch, updatedAt: Date.now() }) } catch {}
  }
  const title = String(data?.title || '').replace(/\s+/g, ' ').trim()
  const kind = String(data?.kind || '')
  const media = data?.media || {}
  const platform = String(data?.platform || '')
  const referer = REFERER[platform] || REFERER.douyin
  const cookie = cookieFor(platform, settings)
  const ffmpeg = detectFfmpegImpl(settings?.ffmpeg, api)
  const files = {}

  if (kind === 'live' || kind === 'profile') {
    const cover = await saveCoverToDir(api, data?.cover, targetDir, {
      referer, cookie, ffmpeg, title, fetchImpl, runImpl,
    })
    const assets = { images: [] }
    let totalBytes = 0
    let coverThumb = null
    if (cover) {
      files.cover = { fileName: cover.fileName, mime: cover.mime, bytes: cover.bytes, name: cover.name }
      assets.cover = { key: 'cover', name: cover.name, mime: cover.mime, bytes: cover.bytes }
      totalBytes += cover.bytes
      coverThumb = await createCoverThumb(api, join(targetDir, cover.fileName), targetDir, { ffmpeg, imgLibImpl })
      if (coverThumb) {
        files['cover-thumb'] = { fileName: coverThumb.fileName, mime: coverThumb.mime, bytes: coverThumb.bytes, name: coverThumb.name }
        assets.coverThumb = { key: 'cover-thumb', name: coverThumb.name, mime: coverThumb.mime, bytes: coverThumb.bytes }
        totalBytes += coverThumb.bytes
      }
    }
    return {
      kind,
      files,
      assets,
      coverAsset: cover ? 'cover' : '',
      coverThumbAsset: coverThumb ? 'cover-thumb' : '',
      imageCount: 0,
      totalBytes,
    }
  }

  if (kind === 'image_album' || (Array.isArray(media.images) && media.images.length)) {
    const rawCap = Number(maxImages ?? settings?.draftMaxImages ?? DRAFT_MAX_IMAGES)
    const capImages = Math.max(1, Math.min(DRAFT_MAX_IMAGES, Number.isFinite(rawCap) && rawCap > 0 ? Math.trunc(rawCap) : DRAFT_MAX_IMAGES))
    const list = (media.images || []).slice(0, capImages)
    const images = []
    let totalBytes = 0
    let coverThumb = null

    for (let i = 0; i < list.length; i++) {
      const img = list[i]
      const urls = (Array.isArray(img?.urls) && img.urls.length) ? img.urls : (img?.url ? [img.url] : [])
      if (!urls.length) continue
      emitProgress({
        stage: 'downloading',
        label: `抓取图集 ${i + 1}/${list.length}`,
        doneItems: i,
        totalItems: list.length,
        percent: Math.min(95, Math.round((i / list.length) * 90)),
      })
      const pad = String(images.length + 1).padStart(2, '0')
      const key = `img-${pad}`
      const rawPath = join(targetDir, `raw-${pad}.img`)
      let got
      try {
        got = await grabAnyToFile(urls, rawPath, {
          referer,
          cookie,
          timeoutMs: 60000,
          maxBytes: 30 * 1024 * 1024,
          fetchImpl,
        })
      } catch (error) {
        try { rmSync(rawPath, { force: true }) } catch {}
        throw error
      }

      const head = readHeadBytes(rawPath, 16)
      const webp = isWebp(head) || /webp/i.test(got.type) || /\.webp(\?|$)/i.test(urls[0])
      let mime = webp ? 'image/webp' : sniffImage(head)
      let ext = extForImageMime(mime)
      let fileName = `${key}.${ext}`
      let finalPath = join(targetDir, fileName)

      if (webp && ffmpeg) {
        const jpgPath = join(targetDir, `${key}.jpg`)
        if (await toJpeg(rawPath, jpgPath, ffmpeg, runImpl)) {
          try { rmSync(rawPath, { force: true }) } catch {}
          mime = 'image/jpeg'
          ext = 'jpg'
          fileName = `${key}.jpg`
          finalPath = jpgPath
        } else {
          renameSync(rawPath, finalPath)
        }
      } else {
        renameSync(rawPath, finalPath)
      }

      const bytes = statSync(finalPath).size
      const displayName = `${pad}.${ext}`
      files[key] = {
        fileName,
        mime,
        bytes,
        name: displayName,
        ...(Number(img?.width) > 0 ? { width: Number(img.width) } : {}),
        ...(Number(img?.height) > 0 ? { height: Number(img.height) } : {}),
      }
      totalBytes += bytes

      let thumbKey
      try {
        if (bytes <= 25 * 1024 * 1024) {
          const imgBuf = readFileSync(finalPath)
          const thumbBuf = await shrinkToThumbJpeg(api, imgBuf, 360, ffmpeg, imgLibImpl)
          if (thumbBuf && thumbBuf.length) {
            thumbKey = `thumb-${pad}`
            const thumbFileName = `${thumbKey}.jpg`
            writeFileSync(join(targetDir, thumbFileName), thumbBuf)
            const thumbBytes = thumbBuf.length
            files[thumbKey] = {
              fileName: thumbFileName,
              mime: 'image/jpeg',
              bytes: thumbBytes,
              name: `thumb-${pad}.jpg`,
            }
            totalBytes += thumbBytes
            if (images.length === 0 && !coverThumb) {
              writeFileSync(join(targetDir, 'cover-thumb.jpg'), thumbBuf)
              coverThumb = {
                key: 'cover-thumb',
                fileName: 'cover-thumb.jpg',
                mime: 'image/jpeg',
                bytes: thumbBytes,
                name: 'cover-thumb.jpg',
              }
              files['cover-thumb'] = {
                fileName: coverThumb.fileName,
                mime: coverThumb.mime,
                bytes: coverThumb.bytes,
                name: coverThumb.name,
              }
              totalBytes += thumbBytes
            }
          }
        }
      } catch (error) {
        api.log?.debug?.('生成图集缩略图失败（不影响原图）：', error.message)
      }

      images.push({
        key,
        ...(thumbKey ? { thumbKey } : {}),
        name: displayName,
        mime,
        bytes,
        ...(Number(img?.width) > 0 ? { width: Number(img.width) } : {}),
        ...(Number(img?.height) > 0 ? { height: Number(img.height) } : {}),
      })
    }

    if (!images.length) throw new Error('这个图集没取到图片')
    emitProgress({
      stage: 'finalizing',
      label: '生成缩略图',
      doneItems: list.length,
      totalItems: list.length,
      percent: 98,
    })
    const coverAsset = images[0].thumbKey || images[0].key
    return {
      kind: 'image_album',
      files,
      assets: {
        ...(coverThumb ? { coverThumb: { key: 'cover-thumb', name: coverThumb.name, mime: coverThumb.mime, bytes: coverThumb.bytes } } : {}),
        images,
      },
      coverAsset,
      coverThumbAsset: coverThumb ? 'cover-thumb' : '',
      imageCount: images.length,
      totalBytes,
    }
  }

  const v = media.video || {}
  const videoUrls = (Array.isArray(v.urls) && v.urls.length) ? v.urls : (v.url ? [v.url] : [])
  if (!videoUrls.length) {
    throw new Error(
      platform === 'bilibili'
        ? '没取到 B 站的播放地址（老视频、充电专属或者要登录才能看的拿不到）'
        : '这个链接里没有能保存的视频或图片',
    )
  }

  const cap = Math.max(1, Number(maxMB ?? settings?.maxMB ?? 200) || 200) * 1024 * 1024
  const videoFile = join(targetDir, 'video.mp4')
  let videoBytes = 0

  if (v.needMux) {
    if (v.estimatedBytes && v.estimatedBytes > cap) {
      throw new Error(`视频估算体积太大（约 ${(v.estimatedBytes / 1024 / 1024).toFixed(0)} MB，超过上限 ${maxMB ?? settings?.maxMB ?? 200} MB）`)
    }
    if (!ffmpeg) {
      throw new Error('该 B 站视频为音视频分离流（DASH），需要安装 ffmpeg 才能合并（可在面板填 ffmpeg 路径或安装到系统 PATH）')
    }
    const vPath = join(targetDir, 'v.m4s')
    const aPath = join(targetDir, 'a.m4s')
    const muxTmp = join(targetDir, 'video.mux.mp4')
    try {
      await grabAnyToFile(videoUrls, vPath, {
        referer,
        cookie,
        timeoutMs: 180000,
        maxBytes: cap,
        fetchImpl,
        onProgress: ({ loaded, total }) => {
          emitProgress({
            stage: 'downloading',
            label: '下载视频流',
            doneBytes: loaded,
            totalBytes: total,
            percent: total > 0 ? Math.min(65, Math.round((loaded / total) * 65)) : null,
          })
        },
      })
      const aUrls = (Array.isArray(v.audioUrls) && v.audioUrls.length) ? v.audioUrls : (v.audioUrl ? [v.audioUrl] : [])
      await grabAnyToFile(aUrls, aPath, {
        referer,
        cookie,
        timeoutMs: 120000,
        maxBytes: cap,
        fetchImpl,
        onProgress: ({ loaded, total }) => {
          emitProgress({
            stage: 'downloading',
            label: '下载音频流',
            doneBytes: loaded,
            totalBytes: total,
            percent: total > 0 ? 65 + Math.min(20, Math.round((loaded / total) * 20)) : 70,
          })
        },
      })
      emitProgress({ stage: 'muxing', label: '合并音视频', percent: 90 })
      await runImpl(ffmpeg, ['-y', '-loglevel', 'error', '-i', vPath, '-i', aPath, '-c', 'copy', '-movflags', '+faststart', muxTmp], { timeout: 120000 })
      renameSync(muxTmp, videoFile)
      videoBytes = statSync(videoFile).size
      if (videoBytes > cap) {
        try { rmSync(videoFile, { force: true }) } catch {}
        throw new Error(`合并后视频太大（${(videoBytes / 1024 / 1024).toFixed(0)} MB）`)
      }
    } finally {
      try { rmSync(vPath, { force: true }) } catch {}
      try { rmSync(aPath, { force: true }) } catch {}
      try { rmSync(muxTmp, { force: true }) } catch {}
    }
  } else {
    emitProgress({ stage: 'downloading', label: '下载视频', doneBytes: 0, totalBytes: 0, percent: null })
    const got = await grabAnyToFile(videoUrls, videoFile, {
      referer,
      cookie,
      timeoutMs: 180000,
      maxBytes: cap,
      fetchImpl,
      onProgress: ({ loaded, total }) => {
        emitProgress({
          stage: 'downloading',
          label: '下载视频',
          doneBytes: loaded,
          totalBytes: total,
          percent: total > 0 ? Math.min(95, Math.round((loaded / total) * 95)) : null,
        })
      },
    })
    videoBytes = got.bytes
  }

  const videoName = draftAssetFileName(title, 'video', 'mp4')
  files.video = {
    fileName: 'video.mp4',
    mime: 'video/mp4',
    bytes: videoBytes,
    name: videoName,
    ...(Number(v.width) > 0 ? { width: Number(v.width) } : {}),
    ...(Number(v.height) > 0 ? { height: Number(v.height) } : {}),
  }

  let totalBytes = videoBytes
  emitProgress({ stage: 'finalizing', label: '处理封面', percent: 97 })
  const cover = await saveCoverToDir(api, data?.cover, targetDir, {
    referer, cookie, ffmpeg, title, fetchImpl, runImpl,
  })
  let coverThumb = null
  if (cover) {
    files.cover = { fileName: cover.fileName, mime: cover.mime, bytes: cover.bytes, name: cover.name }
    totalBytes += cover.bytes
    coverThumb = await createCoverThumb(api, join(targetDir, cover.fileName), targetDir, { ffmpeg, imgLibImpl })
    if (coverThumb) {
      files['cover-thumb'] = { fileName: coverThumb.fileName, mime: coverThumb.mime, bytes: coverThumb.bytes, name: coverThumb.name }
      totalBytes += coverThumb.bytes
    }
  }

  const assets = {
    ...(cover ? { cover: { key: 'cover', name: cover.name, mime: cover.mime, bytes: cover.bytes } } : {}),
    ...(coverThumb ? { coverThumb: { key: 'cover-thumb', name: coverThumb.name, mime: coverThumb.mime, bytes: coverThumb.bytes } } : {}),
    video: {
      key: 'video',
      name: videoName,
      mime: 'video/mp4',
      bytes: videoBytes,
      ...(Number(v.width) > 0 ? { width: Number(v.width) } : {}),
      ...(Number(v.height) > 0 ? { height: Number(v.height) } : {}),
    },
    images: [],
  }

  return {
    kind: 'video',
    files,
    assets,
    coverAsset: cover ? 'cover' : '',
    coverThumbAsset: coverThumb ? 'cover-thumb' : '',
    imageCount: 0,
    totalBytes,
  }
}

/**
 * 提取原声 / BGM 到目标目录：
 * 优先复用草稿目录下已落盘的本地 video.mp4 通过 ffmpeg 抽音轨，避免重复下载 CDN 流。
 */
export async function extractBgmToFile(api, post, targetDir, settings, {
  localVideoPath = '',
  fetchImpl = fetch,
  runImpl = run,
  detectFfmpegImpl = detectFfmpeg,
} = {}) {
  if (!post || post.kind === 'live' || post.kind === 'profile') {
    return { ok: false, message: '直播间或主页没有可提取的原声 BGM' }
  }
  mkdirSync(targetDir, { recursive: true })
  const platform = String(post.platform || '')
  const referer = REFERER[platform] || REFERER.douyin
  const cookie = cookieFor(platform, settings)
  const ffmpeg = detectFfmpegImpl(settings?.ffmpeg, api)
  const cap = Math.max(1, Number(settings?.maxMB) || 200) * 1024 * 1024

  const audio = post.media?.audio
  const audioUrls = audio ? ((Array.isArray(audio.urls) && audio.urls.length) ? audio.urls : (audio.url ? [audio.url] : [])) : []
  const bgmTitle = oneLine(audio?.title || post.title, 60) || 'bgm'
  const bgmAuthor = oneLine(audio?.author || post.author?.name, 40)
  const dur = mmss(Number(audio?.durationMs || post.durationMs) || 0)
  const hasLocalVideo = Boolean(localVideoPath && existsSync(localVideoPath))

  const extractFromVideoFile = async (videoFile) => {
    const tmpOut = join(targetDir, 'bgm.tmp.mp3')
    const finalOut = join(targetDir, 'bgm.mp3')
    try {
      await runImpl(ffmpeg, ['-y', '-loglevel', 'error', '-i', videoFile, '-vn', '-b:a', '192k', tmpOut], { timeout: 120000 })
      renameSync(tmpOut, finalOut)
      const bytes = statSync(finalOut).size
      return {
        ok: true,
        fileName: 'bgm.mp3',
        ext: 'mp3',
        path: finalOut,
        mime: 'audio/mpeg',
        bytes,
        title: bgmTitle,
        author: bgmAuthor,
        dur,
      }
    } catch {
      try { rmSync(tmpOut, { force: true }) } catch {}
      return { ok: false, message: '未能从视频中提取出音轨（可能没有音频流或缺少解码器）' }
    }
  }

  // B 站视频已落盘且可用 ffmpeg 时直接从本地视频抽音轨，绕过过期签名直链与二次下载
  if (platform === 'bilibili' && hasLocalVideo && ffmpeg) {
    return await extractFromVideoFile(localVideoPath)
  }

  if (audioUrls.length) {
    const rawPath = join(targetDir, 'bgm.raw')
    try {
      const got = await grabAnyToFile(audioUrls, rawPath, { referer, cookie, timeoutMs: 120000, maxBytes: cap, fetchImpl })
      const isMp4Audio = /mp4|m4a|aac/i.test(got.type) || /\.(m4a|m4s)(\?|$)/i.test(audioUrls[0])
      if (isMp4Audio && ffmpeg) {
        const tmpOut = join(targetDir, 'bgm.tmp.mp3')
        const finalOut = join(targetDir, 'bgm.mp3')
        try {
          await runImpl(ffmpeg, ['-y', '-loglevel', 'error', '-i', rawPath, '-vn', '-b:a', '192k', tmpOut], { timeout: 60000 })
          renameSync(tmpOut, finalOut)
          try { rmSync(rawPath, { force: true }) } catch {}
          const bytes = statSync(finalOut).size
          return { ok: true, fileName: 'bgm.mp3', ext: 'mp3', path: finalOut, mime: 'audio/mpeg', bytes, title: bgmTitle, author: bgmAuthor, dur }
        } catch {
          try { rmSync(tmpOut, { force: true }) } catch {}
        }
      }
      const ext = isMp4Audio ? 'm4a' : 'mp3'
      const mime = ext === 'm4a' ? 'audio/mp4' : 'audio/mpeg'
      const fileName = `bgm.${ext}`
      const finalOut = join(targetDir, fileName)
      renameSync(rawPath, finalOut)
      const bytes = statSync(finalOut).size
      return { ok: true, fileName, ext, path: finalOut, mime, bytes, title: bgmTitle, author: bgmAuthor, dur }
    } catch (error) {
      try { rmSync(rawPath, { force: true }) } catch {}
      if (hasLocalVideo && ffmpeg) {
        return await extractFromVideoFile(localVideoPath)
      }
      return { ok: false, message: error?.message || '提取原声失败' }
    }
  }

  if (hasLocalVideo) {
    if (!ffmpeg) return { ok: false, message: '这条作品没有独立音频直链，需要安装 ffmpeg 才能从视频中抽取音轨' }
    return await extractFromVideoFile(localVideoPath)
  }

  const vUrls = post.media?.video?.urls || (post.media?.video?.url ? [post.media.video.url] : [])
  if (!vUrls.length) return { ok: false, message: '这条作品没有可提取的音频流' }
  if (!ffmpeg) return { ok: false, message: '这条作品没有独立音频直链，需要安装 ffmpeg 才能从视频中抽取音轨' }

  const tmpVideo = join(targetDir, 'bgm-src.mp4')
  try {
    await grabAnyToFile(vUrls, tmpVideo, { referer, cookie, timeoutMs: 180000, maxBytes: cap, fetchImpl })
    return await extractFromVideoFile(tmpVideo)
  } catch (error) {
    return { ok: false, message: error?.message || '下载视频提取音轨失败' }
  } finally {
    try { rmSync(tmpVideo, { force: true }) } catch {}
  }
}

function cookieFor(platform, settings) {
  return platform === 'bilibili' ? String(settings?.biliCookie || '') : String(settings?.douyinCookie || '')
}

function formatNum(n) {
  const v = Number(n) || 0
  if (v >= 10000) return `${(v / 10000).toFixed(1).replace(/\.0$/, '')}万`
  return String(v)
}

/** 把 MediaPost 整理成一行可读的富元数据摘要。 */
export function formatPostMeta(post) {
  if (!post) return ''
  if (post.kind === 'live') {
    const st = post.live?.status === 1 ? '直播中' : post.live?.status === 2 ? '轮播中' : post.live?.status === 0 ? '未开播' : '状态未知'
    const bits = [st]
    if (post.author?.name) bits.push(`主播：${oneLine(post.author.name, 24)}`)
    if (Number(post.live?.viewers)) bits.push(`在线/人气 ${formatNum(post.live.viewers)}`)
    return bits.join(' · ')
  }
  if (post.kind === 'profile') {
    const p = post.profile || {}
    const bits = []
    if (p.name || post.author?.name) bits.push(`作者：${oneLine(p.name || post.author.name, 24)}`)
    if (Number(p.followers)) bits.push(`粉丝 ${formatNum(p.followers)}`)
    if (Number(p.works)) bits.push(`作品 ${formatNum(p.works)}`)
    if (p.bio) bits.push(`简介：${oneLine(p.bio, 60)}`)
    return bits.join(' · ')
  }
  const bits = []
  if (post.author?.name) bits.push(`作者：${oneLine(post.author.name, 24)}`)
  const st = post.stats || {}
  const statBits = []
  if (Number(st.views)) statBits.push(`播放 ${formatNum(st.views)}`)
  if (Number(st.likes)) statBits.push(`赞 ${formatNum(st.likes)}`)
  if (Number(st.comments)) statBits.push(`评 ${formatNum(st.comments)}`)
  if (Number(st.favorites)) statBits.push(`藏 ${formatNum(st.favorites)}`)
  if (statBits.length) bits.push(statBits.join(' / '))
  if (Array.isArray(post.tags) && post.tags.length) bits.push(`标签：${post.tags.slice(0, 5).map((t) => `#${t}`).join(' ')}`)
  if (Array.isArray(post.parts) && post.parts.length > 1) bits.push(`多P：第 ${post.partIndex || 1}/${post.parts.length} P`)
  return bits.join(' · ')
}

/** 获取作品封面缩略图（data URL），失败返回空串。 */
export async function fetchCoverThumb(api, post, settings, { fetchImpl = fetch } = {}) {
  const url = String(post?.cover || '').trim()
  if (!url) return ''
  try {
    const referer = REFERER[String(post.platform || '')] || REFERER.douyin
    const got = await grab(url, { referer, cookie: cookieFor(post.platform, settings), timeoutMs: 15000, maxBytes: 8 * 1024 * 1024, fetchImpl })
    return await thumbOf(api, got.buf, settings)
  } catch {
    return ''
  }
}

/** 把作品里的媒体发到聊天里，返回一句给模型看的结果。 */
export async function deliver(api, chat, data, settings, { fetchImpl = fetch, runImpl = run, detectFfmpegImpl = detectFfmpeg } = {}) {
  const dir = tmpDirOf(api)
  mkdirSync(dir, { recursive: true })
  const title = String(data.title || '').replace(/\s+/g, ' ').slice(0, 60)
  const kind = String(data.kind || '')
  const media = data.media || {}
  const platform = String(data.platform || '')
  const referer = REFERER[platform] || REFERER.douyin
  const cookie = cookieFor(platform, settings)
  const ffmpeg = detectFfmpegImpl(settings?.ffmpeg, api)
  const partNote = Array.isArray(data.parts) && data.parts.length > 1 ? `（第 ${data.partIndex || 1}/${data.parts.length} P）` : ''
  const cfg = api.config?.() || {}
  const byPath = cfg.files?.imageByPath !== false
  let sent = 0

  try {
    if (kind === 'image_album' || (Array.isArray(media.images) && media.images.length)) {
      const capImages = Math.max(1, Math.min(HARD_MAX_IMAGES, Number(settings.maxImages) || HARD_MAX_IMAGES))
      const images = (media.images || []).slice(0, capImages)
      const files = []
      for (const [i, img] of images.entries()) {
        const urls = (img.urls && img.urls.length) ? img.urls : (img.url ? [img.url] : [])
        if (!urls.length) continue
        const got = await grabAny(urls, { referer, cookie, fetchImpl })
        const webp = isWebp(got.buf) || /webp/i.test(got.type) || /\.webp(\?|$)/i.test(urls[0])
        const raw = join(dir, `image-${String(i + 1).padStart(2, '0')}.${webp ? 'webp' : 'jpg'}`)
        writeFileSync(raw, got.buf)
        let file = raw
        if (webp && ffmpeg) {
          const jpg = raw.replace(/\.webp$/, '.jpg')
          if (await toJpeg(raw, jpg, ffmpeg, runImpl)) file = jpg
        }
        files.push(file)
      }
      if (!files.length) return { ok: false, message: '这个图集没取到图片' }

      const sendImagesOneByOne = async () => {
        let okCount = 0
        for (const f of files) {
          try {
            const r = await api.sendImage(chat.chatId, f)
            if (!isSendFailed(r, cfg)) okCount++
          } catch (error) {
            api.log.warn('单张图发送失败：', error.message)
          }
        }
        return okCount
      }

      if (chat.kind === 'group' && files.length > 1 && typeof api.sendSegments === 'function') {
        const tryMerge = async (useBase64) => {
          const r = await api.sendSegments(chat.chatId, imageSegmentsOf(files, useBase64))
          if (isSendFailed(r, cfg)) throw new Error('网关拒收或发送失败')
        }
        let mergedOk = false
        if (byPath) {
          try {
            await tryMerge(false)
            mergedOk = true
          } catch (error) {
            api.log.warn('多张图按路径合并发送失败，改用 base64 重试：', error.message)
            try {
              await tryMerge(true)
              mergedOk = true
            } catch (error2) {
              api.log.warn('多张图合并发送失败，改逐张发：', error2.message)
            }
          }
        } else {
          try {
            await tryMerge(true)
            mergedOk = true
          } catch (error) {
            api.log.warn('多张图合并发送失败，改逐张发：', error.message)
          }
        }
        sent = mergedOk ? files.length : await sendImagesOneByOne()
      } else {
        sent = await sendImagesOneByOne()
      }

      if (sent === 0) return { ok: false, message: '图片发送到 QQ 失败（网关拒收或不可达）' }
      if (sent < files.length) return { ok: true, message: `发了 ${sent}/${files.length} 张图${title ? `：《${title}》` : ''}` }
      return { ok: true, message: `发了 ${sent} 张图${title ? `：《${title}》` : ''}` }
    }

    const v = media.video || {}
    const videoUrls = (Array.isArray(v.urls) && v.urls.length) ? v.urls : (v.url ? [v.url] : [])
    if (!videoUrls.length) {
      return {
        ok: false,
        message: platform === 'bilibili'
          ? '没取到 B 站的播放地址（老视频、充电专属或者要登录才能看的拿不到）'
          : '这个链接里没有能发的视频或图片',
      }
    }

    const cap = Math.max(1, Number(settings.maxMB) || 200) * 1024 * 1024
    let file = join(dir, 'video.mp4')
    let fileBytes = 0

    if (v.needMux) {
      if (v.estimatedBytes && v.estimatedBytes > cap) {
        return { ok: false, message: `视频估算体积太大（约 ${(v.estimatedBytes / 1024 / 1024).toFixed(0)} MB，超过上限 ${settings.maxMB || 200} MB）` }
      }
      if (!ffmpeg) {
        return { ok: false, message: '该 B 站视频为音视频分离流（DASH），需要安装 ffmpeg 才能合并发送（可在面板填 ffmpeg 路径或安装到系统 PATH）' }
      }
      const vGot = await grabAny(videoUrls, { referer, cookie, timeoutMs: 180000, maxBytes: cap, fetchImpl })
      const vPath = join(dir, 'v.m4s')
      writeFileSync(vPath, vGot.buf)
      const aUrls = (Array.isArray(v.audioUrls) && v.audioUrls.length) ? v.audioUrls : (v.audioUrl ? [v.audioUrl] : [])
      const aGot = await grabAny(aUrls, { referer, cookie, timeoutMs: 120000, maxBytes: cap, fetchImpl })
      const aPath = join(dir, 'a.m4s')
      writeFileSync(aPath, aGot.buf)
      await runImpl(ffmpeg, ['-y', '-loglevel', 'error', '-i', vPath, '-i', aPath, '-c', 'copy', '-movflags', '+faststart', file], { timeout: 120000 })
      const outBuf = readFileSync(file)
      fileBytes = outBuf.length
      if (fileBytes > cap) {
        return { ok: false, message: `合并后视频太大（${(fileBytes / 1024 / 1024).toFixed(0)} MB）` }
      }
    } else {
      const got = await grabAny(videoUrls, { referer, cookie, timeoutMs: 180000, maxBytes: cap, fetchImpl })
      fileBytes = got.buf.length
      if (fileBytes > cap) return { ok: false, message: `视频太大（${(fileBytes / 1024 / 1024).toFixed(0)} MB）` }
      writeFileSync(file, got.buf)
    }

    if (String(settings.videoMode || 'video') === 'video') {
      const isGroup = chat.kind === 'group'
      const action = isGroup ? 'send_group_msg' : 'send_private_msg'
      const sendVideo = async (fileRef) => {
        const params = isGroup
          ? { group_id: Number(chat.groupId), message: [{ type: 'video', data: { file: fileRef } }] }
          : { user_id: Number(chat.userId), message: [{ type: 'video', data: { file: fileRef } }] }
        return await api.core.onebot.call(action, params, { timeoutMs: 180000 })
      }
      const videoOkMsg = () => ({ ok: true, message: `视频发出去了${title ? `：《${title}》` : ''}（${(fileBytes / 1024 / 1024).toFixed(1)} MB）${partNote}` })
      const videoB64 = () => 'base64://' + readFileSync(file).toString('base64')
      try {
        if (!byPath && fileBytes <= VIDEO_BASE64_MAX) {
          await sendVideo(videoB64())
          return videoOkMsg()
        }
        try {
          await sendVideo(pathToFileURL(file).href)
          return videoOkMsg()
        } catch (error) {
          if (!isUncertainError(error) && fileBytes <= VIDEO_BASE64_MAX) {
            api.log.warn('视频按路径发送失败，改用 base64 重试：', error.message)
            await sendVideo(videoB64())
            return videoOkMsg()
          }
          throw error
        }
      } catch (error) {
        api.log.warn('视频消息发不出去，改当文件发：', error.message)
      }
    }
    const fileRes = await api.sendFile(chat.chatId, file, (safeName(title) || 'video') + '.mp4')
    if (isSendFailed(fileRes, cfg)) {
      return { ok: false, message: '视频文件发送到 QQ 失败（网关拒收或不可达）' }
    }
    return { ok: true, message: `视频当文件发出去了${title ? `：《${title}》` : ''}（${(fileBytes / 1024 / 1024).toFixed(1)} MB）${partNote}` }
  } finally {
    try { rmSync(dir, { recursive: true, force: true }) } catch {}
  }
}

/** 提取并发送原声 / BGM：短音轨优先语音条，超长或失败退回音频文件。 */
export async function deliverBgm(api, chat, post, settings, { fetchImpl = fetch, runImpl = run, detectFfmpegImpl = detectFfmpeg } = {}) {
  if (!post || post.kind === 'live' || post.kind === 'profile') {
    return { ok: false, message: '直播间或主页没有可提取的原声 BGM' }
  }
  const dir = tmpDirOf(api)
  mkdirSync(dir, { recursive: true })
  const platform = String(post.platform || '')
  const referer = REFERER[platform] || REFERER.douyin
  const cookie = cookieFor(platform, settings)
  const ffmpeg = detectFfmpegImpl(settings?.ffmpeg, api)
  const cap = Math.max(1, Number(settings.maxMB) || 200) * 1024 * 1024

  try {
    const audio = post.media?.audio
    const audioUrls = audio ? ((Array.isArray(audio.urls) && audio.urls.length) ? audio.urls : (audio.url ? [audio.url] : [])) : []
    const bgmTitle = safeName(audio?.title || post.title) || 'bgm'
    let rawFile = ''
    let rawExt = 'mp3'
    let bufLen = 0

    if (audioUrls.length) {
      const got = await grabAny(audioUrls, { referer, cookie, timeoutMs: 120000, maxBytes: cap, fetchImpl })
      bufLen = got.buf.length
      if (/mp4|m4a|aac/i.test(got.type) || /\.(m4a|m4s)(\?|$)/i.test(audioUrls[0])) rawExt = 'm4a'
      rawFile = join(dir, `${bgmTitle}.${rawExt}`)
      writeFileSync(rawFile, got.buf)
    } else {
      const vUrls = post.media?.video?.urls || (post.media?.video?.url ? [post.media.video.url] : [])
      if (!vUrls.length) return { ok: false, message: '这条作品没有可提取的音频流' }
      if (!ffmpeg) return { ok: false, message: '这条作品没有独立音频直链，需要安装 ffmpeg 才能从视频中抽取音轨' }
      const got = await grabAny(vUrls, { referer, cookie, timeoutMs: 180000, maxBytes: cap, fetchImpl })
      const vFile = join(dir, 'source.mp4')
      writeFileSync(vFile, got.buf)
      rawFile = join(dir, `${bgmTitle}.mp3`)
      await runImpl(ffmpeg, ['-y', '-loglevel', 'error', '-i', vFile, '-vn', '-ac', '1', '-ar', '44100', '-b:a', '128k', rawFile], { timeout: 120000 })
      bufLen = readFileSync(rawFile).length
    }

    const mode = String(settings?.bgmMode || 'auto')
    const durMs = Number(audio?.durationMs || post.durationMs || 0)
    const canVoice = mode !== 'file'
      && typeof api.sendVoiceFile === 'function'
      && bufLen <= BGM_VOICE_MAX_BYTES
      && (!durMs || durMs <= BGM_VOICE_MAX_MS)

    if (canVoice) {
      let voiceFile = rawFile
      if (rawExt !== 'mp3' && ffmpeg) {
        const mp3 = join(dir, `${bgmTitle}-voice.mp3`)
        try {
          await runImpl(ffmpeg, ['-y', '-loglevel', 'error', '-i', rawFile, '-vn', '-ac', '1', '-ar', '44100', '-b:a', '128k', mp3], { timeout: 60000 })
          voiceFile = mp3
        } catch {}
      }
      try {
        await api.sendVoiceFile(chat.chatId, voiceFile, `BGM：${oneLine(audio?.title || post.title, 30)}`)
        return { ok: true, via: 'voice', message: `原声已发成语音条${audio?.title ? `：《${oneLine(audio.title, 40)}》` : ''}` }
      } catch (error) {
        api.log.warn('BGM 语音条发送失败，改发音频文件：', error.message)
      }
    }

    let sendFile = rawFile
    let sendName = `${bgmTitle}.${rawExt}`
    if (rawExt !== 'mp3' && ffmpeg) {
      const mp3 = join(dir, `${bgmTitle}.mp3`)
      try {
        await runImpl(ffmpeg, ['-y', '-loglevel', 'error', '-i', rawFile, '-vn', '-b:a', '192k', mp3], { timeout: 60000 })
        sendFile = mp3
        sendName = `${bgmTitle}.mp3`
      } catch {}
    }
    await api.sendFile(chat.chatId, sendFile, sendName)
    return { ok: true, via: 'file', message: `原声音频已作为文件发送${audio?.title ? `：《${oneLine(audio.title, 40)}》` : ''}` }
  } finally {
    try { rmSync(dir, { recursive: true, force: true }) } catch {}
  }
}

/**
 * douyin_look 的工具结果：一段文字 +（图集时）几张 image 块。
 */
export function lookResultBlocks(_args, value) {
  const text = value && value.ok === false ? '✗ ' + (value.message || '没成功') : (value && value.message) || '✓'
  const blocks = [{ type: 'text', text }]
  for (const img of (value && Array.isArray(value.images) ? value.images : [])) {
    if (img && img.attachment) blocks.push({ ...img, type: 'image' })
  }
  return blocks
}

/** 一条消息装不下就分几条发，别被网关截断。 */
export async function sendLong(api, chat, text) {
  const parts = splitText(text, MSG_CHARS)
  for (const part of parts) await api.sendText(chat.chatId, part)
  return parts.length
}

/**
 * 文字稿发到聊天：短的直接分条发；长的当 txt 文件发，聊天里留一段开头。
 */
export async function deliverTranscript(api, chat, text, meta, settings) {
  const cap = Math.max(500, Number(settings.transcriptChars) || 6000)
  const head = `${meta.title ? `《${oneLine(meta.title, 30)}》` : '这个视频'}的文字稿${meta.dur ? `（${meta.dur}）` : ''}，共 ${text.length} 字`
  if (text.length <= cap) {
    await sendLong(api, chat, `${head}\n\n${text}`)
    return { via: 'chat' }
  }
  const name = `文字稿-${safeName(meta.title) || stamp()}.txt`
  const dir = tmpDirOf(api)
  mkdirSync(dir, { recursive: true })
  try {
    const file = join(dir, name)
    writeFileSync(file, `${head}\n\n${text}\n`, 'utf8')
    await api.sendFile(chat.chatId, file, name)
    await api.sendText(chat.chatId, `${head}，一条发不完，全文当文件发你了。开头是这样：\n\n${text.slice(0, PREVIEW_CHARS)}…`)
  } finally {
    try { rmSync(dir, { recursive: true, force: true }) } catch {}
  }
  return { via: 'file' }
}

/** 图集里的图取下来（最多 n 张），给模型看用。 */
export async function albumImages(api, data, n, { fetchImpl = fetch } = {}) {
  const media = data.media || {}
  const list = (media.images || []).slice(0, Math.max(1, Math.min(HARD_MAX_IMAGES, Number(n) || LOOK_IMAGES)))
  const referer = REFERER[String(data.platform || '')] || REFERER.douyin
  const out = []
  for (const img of list) {
    const urls = (img.urls && img.urls.length) ? img.urls : (img.url ? [img.url] : [])
    if (!urls.length) continue
    try {
      const got = await grabAny(urls, { referer, fetchImpl })
      if (got.buf?.length) out.push(got.buf)
    } catch (error) {
      api.log.debug('图集里有一张没取到（不影响其它）：', error.message)
    }
  }
  return out
}

/** 当前会话的模型能不能看图；拿不到判断就当看不了（宁可不给图也别让整轮请求挂掉）。 */
export async function canSee(api, chat) {
  try {
    const hub = api.core && api.core.hub
    if (!hub || typeof hub.canSeeImages !== 'function') return false
    return (await hub.canSeeImages(chat)) === true
  } catch {
    return false
  }
}

/** 内部缩图 / 附件登记工具；宿主没给就当没有（只给文字）。 */
export function imgLib(api) {
  try { return api.lib('core/img.js') } catch { return null }
}

/**
 * 一张图 → 能交给模型看的图片块。
 */
export async function lookImageBlock(api, img, buf, ffmpegPath) {
  const ffmpeg = detectFfmpeg(ffmpegPath, api)
  const opts = { ffmpegPath: ffmpeg || ffmpegPath, maxSide: LOOK_SIDE, maxBytes: LOOK_BYTES, log: api.log }
  if (isWebp(buf) && typeof img.shrinkImage === 'function') {
    try {
      const resolved = typeof img.findFfmpeg === 'function' ? (img.findFfmpeg(opts.ffmpegPath) || ffmpeg) : ffmpeg
      const jpg = await img.shrinkImage(buf, LOOK_SIDE, resolved)
      if (jpg) return await img.imageToolBlock(api.dsh, jpg, opts)
    } catch (error) {
      api.log.debug('图集的 webp 转 jpeg 没成，退回原图：', error.message)
    }
  }
  return await img.imageToolBlock(api.dsh, buf, opts)
}

/** 缩略图：缩到 360px 再转 data URL；缩不了但本身不大就原样给。 */
export async function thumbOf(api, buf, settings) {
  const img = imgLib(api)
  const detected = detectFfmpeg(settings?.ffmpeg, api)
  let small = null
  if (img && typeof img.shrinkImage === 'function') {
    try {
      const ffmpeg = typeof img.findFfmpeg === 'function' ? (img.findFfmpeg(detected || settings?.ffmpeg) || detected) : detected
      small = await img.shrinkImage(buf, 360, ffmpeg)
    } catch (error) {
      api.log.debug('面板缩略图没缩成：', error.message)
    }
  }
  const use = small || (buf.length <= 400 * 1024 ? buf : null)
  if (!use) return ''
  return `data:${small ? 'image/jpeg' : sniffImage(use)};base64,${use.toString('base64')}`
}
