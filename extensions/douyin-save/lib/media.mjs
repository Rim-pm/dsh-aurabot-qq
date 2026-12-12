// 媒体下载、图集转码/缩放、文本分段与发送辅助。

import { mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { homedir } from 'node:os'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { UA, REFERER } from './dtk-client.mjs'

const run = promisify(execFile)
const WORKSPACE = join(homedir(), 'Aurabot', 'qq-chats')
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
    if (cut < limit * 0.5) cut = limit - 1 // 一句都断不开就硬切
    const part = rest.slice(0, cut + 1).trim()
    if (part) out.push(part)
    rest = rest.slice(cut + 1).trim()
  }
  if (rest) out.push(rest)
  return out
}

/**
 * 截到 max 字以内，尽量断在句子 / 换行处；返回正文和还剩多少字（给模型看时别一次灌几千字）。
 * 不超长就原样返回，more 为 0。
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

async function grab(url, { referer = REFERER.douyin, timeoutMs = 60000 } = {}) {
  const res = await fetch(url, {
    headers: { 'user-agent': UA, referer },
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!res.ok) throw new Error(`下载媒体失败：HTTP ${res.status}`)
  return { buf: Buffer.from(await res.arrayBuffer()), type: String(res.headers.get('content-type') || '') }
}

/** 图集里的图多半是 webp，QQ 那边不一定认，转成 jpg 再发。 */
async function toJpeg(file, out, ffmpeg) {
  try {
    await run(ffmpeg || 'ffmpeg', ['-y', '-loglevel', 'error', '-i', file, '-frames:v', '1', '-q:v', '3', out], { timeout: 30000 })
    return true
  } catch (error) {
    return false
  }
}

/** 是不是 webp（看文件头）：webp 很多模型接口不认，交给模型看之前得转成 jpeg。 */
function isWebp(buf) {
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

/** 把作品里的媒体发到聊天里，返回一句给模型看的结果。 */
export async function deliver(api, chat, data, settings) {
  const dir = join(String(api.config()?.workspaceDir || '').trim() || WORKSPACE, '_douyin_tmp', stamp())
  mkdirSync(dir, { recursive: true })
  const title = String(data.title || '').replace(/\s+/g, ' ').slice(0, 60)
  const kind = String(data.kind || '')
  const media = data.media || {}
  const referer = REFERER[String(data.platform || '')] || REFERER.douyin
  const partNote = Array.isArray(data.parts) && data.parts.length > 1 ? `（多 P 视频，共 ${data.parts.length} P）` : ''
  let sent = 0
  try {
    if (kind === 'image_album' || (Array.isArray(media.images) && media.images.length)) {
      const images = (media.images || []).slice(0, Math.max(1, Number(settings.maxImages) || 9))
      const files = []
      for (const [i, img] of images.entries()) {
        const url = (img.urls && img.urls[0]) || img.url
        if (!url) continue
        const got = await grab(url, { referer })
        const webp = /webp/i.test(got.type) || /\.webp(\?|$)/i.test(url)
        const raw = join(dir, `image-${String(i + 1).padStart(2, '0')}.${webp ? 'webp' : 'jpg'}`)
        writeFileSync(raw, got.buf)
        let file = raw
        if (webp) {
          const jpg = raw.replace(/\.webp$/, '.jpg')
          if (await toJpeg(raw, jpg, settings.ffmpeg)) file = jpg
        }
        files.push(file)
      }
      if (!files.length) return { ok: false, message: '这个图集没取到图片' }
      sent = files.length
      // 群里尽量把多张图塞进同一条消息；私聊保持一张一条，行为不变。
      if (chat.kind === 'group' && files.length > 1 && typeof api.sendSegments === 'function') {
        const segs = files.map((f) => ({ type: 'image', data: { file: pathToFileURL(f).href } }))
        try {
          await api.sendSegments(chat.chatId, segs)
        } catch (error) {
          api.log.warn('多张图合并发送失败，改逐张发：', error.message)
          for (const f of files) await api.sendImage(chat.chatId, f)
        }
      } else {
        for (const f of files) await api.sendImage(chat.chatId, f)
      }
      return { ok: true, message: `发了 ${sent} 张图${title ? `：《${title}》` : ''}` }
    }

    const videoUrl = (media.video && ((media.video.urls && media.video.urls[0]) || media.video.url)) || ''
    if (!videoUrl) {
      return {
        ok: false,
        message: data.platform === 'bilibili'
          ? '没取到 B 站的播放地址（老视频、充电专属或者要登录才能看的拿不到）'
          : '这个链接里没有能发的视频或图片',
      }
    }
    const got = await grab(videoUrl, { referer, timeoutMs: 180000 })
    const cap = Math.max(1, Number(settings.maxMB) || 200) * 1024 * 1024
    if (got.buf.length > cap) return { ok: false, message: `视频太大（${(got.buf.length / 1024 / 1024).toFixed(0)} MB）` }
    const file = join(dir, 'video.mp4')
    writeFileSync(file, got.buf)

    if (String(settings.videoMode || 'video') === 'video') {
      const isGroup = chat.kind === 'group'
      const uri = 'file:///' + file.replace(/\\/g, '/')
      const params = isGroup
        ? { group_id: Number(chat.groupId), message: [{ type: 'video', data: { file: uri } }] }
        : { user_id: Number(chat.userId), message: [{ type: 'video', data: { file: uri } }] }
      try {
        await api.core.onebot.call(isGroup ? 'send_group_msg' : 'send_private_msg', params, { timeoutMs: 180000 })
        return { ok: true, message: `视频发出去了${title ? `：《${title}》` : ''}（${(got.buf.length / 1024 / 1024).toFixed(1)} MB）${partNote}` }
      } catch (error) {
        api.log.warn('视频消息发不出去，改当文件发：', error.message)
      }
    }
    await api.sendFile(chat.chatId, file, (title || 'video') + '.mp4')
    return { ok: true, message: `视频当文件发出去了${title ? `：《${title}》` : ''}（${(got.buf.length / 1024 / 1024).toFixed(1)} MB）${partNote}` }
  } finally {
    try { rmSync(dir, { recursive: true, force: true }) } catch (error) {}
  }
}

/**
 * douyin_look 的工具结果：一段文字 +（图集时）几张 image 块。
 * 图块是宿主登记过的附件块，原样透传；没有就只回文字。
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
 * 口播 30 分钟能有一万多字，糊一屏没法看。
 */
export async function deliverTranscript(api, chat, text, meta, settings) {
  const cap = Math.max(500, Number(settings.transcriptChars) || 6000)
  const head = `${meta.title ? `《${oneLine(meta.title, 30)}》` : '这个视频'}的文字稿${meta.dur ? `（${meta.dur}）` : ''}，共 ${text.length} 字`
  if (text.length <= cap) {
    await sendLong(api, chat, `${head}\n\n${text}`)
    return { via: 'chat' }
  }
  const name = `文字稿-${safeName(meta.title) || stamp()}.txt`
  const dir = join(String(api.config()?.workspaceDir || '').trim() || WORKSPACE, '_douyin_tmp', stamp())
  mkdirSync(dir, { recursive: true })
  try {
    const file = join(dir, name)
    writeFileSync(file, `${head}\n\n${text}\n`, 'utf8')
    await api.sendFile(chat.chatId, file, name)
    await api.sendText(chat.chatId, `${head}，一条发不完，全文当文件发你了。开头是这样：\n\n${text.slice(0, PREVIEW_CHARS)}…`)
  } finally {
    try { rmSync(dir, { recursive: true, force: true }) } catch (error) {}
  }
  return { via: 'file' }
}

/** 图集里的图取下来（最多 n 张），给模型看用。 */
export async function albumImages(api, data, n) {
  const media = data.media || {}
  const list = (media.images || []).slice(0, Math.max(1, Number(n) || LOOK_IMAGES))
  const referer = REFERER[String(data.platform || '')] || REFERER.douyin
  const out = []
  for (const img of list) {
    const url = (img.urls && img.urls[0]) || img.url
    if (!url) continue
    try {
      const got = await grab(url, { referer })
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
  } catch (error) {
    return false
  }
}

/** 内部缩图 / 附件登记工具；宿主没给就当没有（只给文字）。 */
export function imgLib(api) {
  try { return api.lib('core/img.js') } catch (error) { return null }
}

/**
 * 一张图 → 能交给模型看的图片块。
 * 抖音图集基本是 webp，很多模型接口不认，所以先自己转成 jpeg 再登记（转不了就原样试一次）。
 */
export async function lookImageBlock(api, img, buf, ffmpegPath) {
  const opts = { ffmpegPath, maxSide: LOOK_SIDE, maxBytes: LOOK_BYTES, log: api.log }
  if (isWebp(buf) && typeof img.shrinkImage === 'function') {
    try {
      const ffmpeg = typeof img.findFfmpeg === 'function' ? img.findFfmpeg(ffmpegPath) : ''
      const jpg = await img.shrinkImage(buf, LOOK_SIDE, ffmpeg)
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
  let small = null
  if (img && typeof img.shrinkImage === 'function') {
    try {
      const ffmpeg = typeof img.findFfmpeg === 'function' ? img.findFfmpeg(settings?.ffmpeg) : ''
      small = await img.shrinkImage(buf, 360, ffmpeg)
    } catch (error) {
      api.log.debug('面板缩略图没缩成：', error.message)
    }
  }
  const use = small || (buf.length <= 400 * 1024 ? buf : null)
  if (!use) return ''
  return `data:${small ? 'image/jpeg' : sniffImage(use)};base64,${use.toString('base64')}`
}
