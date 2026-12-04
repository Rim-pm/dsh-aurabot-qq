// Aurabot 用户扩展：抖音 / B站链接 → 视频 / 图集，直接发回 QQ；主人要的时候还能读文字稿、读评论。
//
// 解析走本机的 DouYinDownload（dtk）MCP：http://127.0.0.1:8000/mcp/
// 它只负责「这个链接是什么、媒体地址在哪」；下载和发到 QQ 都在插件这边做，
// 因为 MCP 把文件存在服务端磁盘上，不会自己传过来。
//
// 转写和评论反过来：文字本来就是服务端算的（download_media → transcribe_video，
// list_comments），插件只把结果整理成聊天里能看的样子。
// 默认只发媒体；读稿 / 读评论要主人明说，或者敲 /dy 转写、/dy 评论。
// 支持抖音（含 v.douyin.com 短链）和 B站（含 b23.tv 短链）；TikTok 还没接。

import { mkdirSync, writeFileSync, rmSync, readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { homedir } from 'node:os'
import { execFile, execFileSync, spawn } from 'node:child_process'
import { promisify } from 'node:util'

const run = promisify(execFile)
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36'
// 抖音（含 v.douyin.com 短链）和 B站（含 b23.tv / bili2233.cn 短链）。TikTok 暂时不接。
const LINK_RE = /https?:\/\/(?:(?:[\w-]+\.)?(?:douyin\.com|iesdouyin\.com|bilibili\.com)|(?:b23\.tv|bili2233\.cn))\/[^\s"'<>，。、]+/i
/** 下载媒体时按平台带 Referer：抖音 CDN 要，B站 大多不校验但带了更稳。 */
const REFERER = { douyin: 'https://www.douyin.com/', bilibili: 'https://www.bilibili.com/' }
const WORKSPACE = join(homedir(), 'Aurabot', 'qq-chats')
/** 一条 QQ 消息最多带多少字；文字稿超过就分几条发。 */
const MSG_CHARS = 1500
/** 文字稿太长当文件发时，聊天里留的开头预览。 */
const PREVIEW_CHARS = 500
/** 自动转存过的链接记多久：这段时间里主人说「这个」，指的就是它。 */
const RECENT_MS = 30 * 60 * 1000
/** 同一条链接刚发过就不重复发（链接和「你看看这个」并成一条时，模型容易再调一次工具）。 */
const DEDUPE_MS = 2 * 60 * 1000
/** 主人明说要再发一遍时，上面的去重让路。 */
const RESEND_RE = /再发|重发|重新发|再来一遍|再发一次|再发一遍/
/** 群里 @ 它说这些词，才算「要把刚才那条链接下载发出来」；只发链接 / 只 @ 都不算。 */
const GROUP_DOWNLOAD_RE = /下载|下一下|发我|发给我|存一下|存下来|转存|保存|取下来|取一下|来一份|要一份|帮我下/i
/** quiet 模式（不往聊天里发）一次给模型多少字：多了白烧 token，后面省略。 */
const QUIET_CHARS = 3000
/** douyin_look 一次给模型看多少：文字稿最多这么多字（后面省略）。 */
const LOOK_CHARS = 1200
/** douyin_look 图集最多把几张图交给她看（每张都要占视觉 token，别贪多）。 */
const LOOK_IMAGES = 3
/** 交给她看的图缩到多大：图集原图常常 2~4 MB，不缩会占满上下文。 */
const LOOK_SIDE = 768
const LOOK_BYTES = 300 * 1024

let seq = 0

/** 从一段话里挑出第一个抖音 / B站链接。 */
export function pickLink(text) {
  const m = String(text || '').match(LINK_RE)
  return m ? m[0].replace(/[),.;!?，。、！？）】]+$/, '') : ''
}

/** 这个链接属于哪个平台（下载时决定 Referer；作品数据里另有 platform 字段为准）。 */
export function platformOf(url) {
  return /bilibili\.com|b23\.tv|bili2233\.cn/i.test(String(url || '')) ? 'bilibili' : 'douyin'
}

/** 群聊黑名单：群号或 QQ，空格 / 逗号 / 顿号 / 分号分隔；默认全放行，手动往里加才拦。 */
export function parseBlacklist(text) {
  return String(text || '').split(/[\s,，、;；]+/).map((s) => s.trim()).filter(Boolean)
}

/** 这条消息的群号或发信人在黑名单里吗？两边任一命中就跳过。 */
export function inBlacklist(list, msg) {
  if (!Array.isArray(list) || !list.length || !msg) return false
  const ids = new Set(list)
  return ids.has(String(msg.groupId || '')) || ids.has(String(msg.userId || ''))
}

/** MCP 地址（…/mcp/）→ 控制台根地址（/readyz、/api/v1/… 都挂在它下面）。 */
export function serviceBase(mcpUrl) {
  return String(mcpUrl || '').trim().replace(/\/+$/, '').replace(/\/mcp$/, '')
}

/** 服务在不在：和 dtk 自己判断「就绪」用的是同一个探针。 */
export async function serviceUp(settings, timeoutMs = 2500) {
  const base = serviceBase(settings?.mcpUrl)
  if (!base) return false
  try {
    const res = await fetch(base + '/readyz', { signal: AbortSignal.timeout(timeoutMs) })
    if (!res.ok) return false
    const json = await res.json().catch(() => null)
    return json?.status === 'ok'
  } catch (error) {
    return false
  }
}

/** 跑一条 dtk 子命令（start / stop），不占她的回复，不等它跑完。 */
function runDtk(args, log) {
  const exe = process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'DouYinDownload', 'dtk.exe') : ''
  const cmd = exe && existsSync(exe) ? exe : 'dtk'
  try {
    const child = spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true })
    child.on('error', (error) => log?.warn?.(`跑 dtk ${args[0]} 没成功：`, error.message))
    child.unref()
    return true
  } catch (error) {
    log?.warn?.(`跑 dtk ${args[0]} 没成功：`, error.message)
    return false
  }
}

/** 服务里还有没有在跑的下载（有就先别关，等它下完）。 */
async function busyElsewhere(settings) {
  const base = serviceBase(settings?.mcpUrl)
  const key = apiKeyOf(settings)
  if (!base || !key) return false
  try {
    const res = await fetch(base + '/api/v1/downloads/storage', {
      headers: { 'x-api-key': key },
      signal: AbortSignal.timeout(4000),
    })
    if (!res.ok) return false
    const json = await res.json().catch(() => null)
    const d = json?.data || {}
    const dl = d.downloader || {}
    return Number(d.in_flight || 0) > 0 || Number(dl.queued || 0) > 0 || Number(dl.running || 0) > 0
  } catch (error) {
    return false
  }
}

/** 压成一行、截断：评论和标题里常有换行，直接拼进消息会乱。 */
function oneLine(value, max) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, Math.max(1, Number(max) || 80))
}

/** 毫秒 → 3:05；没有时长就返回空串。 */
function mmss(ms) {
  const total = Math.round((Number(ms) || 0) / 1000)
  if (total <= 0) return ''
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`
}

/** 文件名里不能有的字符去掉，免得写盘失败。 */
function safeName(value) {
  return String(value || '').replace(/[\\/:*?"<>|\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 40)
}

/** 从 dtk 自己的项目目录里找账号文件（`dtk where` 第一行就是）。 */
function keyFromDtkRoot() {
  try {
    const out = execFileSync('dtk', ['where'], { encoding: 'latin1', timeout: 8000, windowsHide: true })
    const root = (String(out).match(/[A-Za-z]:[\\/][^\r\n]+/) || [])[0]
    if (!root) return ''
    const file = join(root.trim(), 'console-account.txt')
    if (!existsSync(file)) return ''
    const m = readFileSync(file, 'utf8').match(/api-key[^:]*:\s*(dtk_\S+)/i)
    return m ? m[1] : ''
  } catch (error) {
    return ''
  }
}

let cachedKey = ''

/** MCP 的 key：设置里填了就用；没填先看账号文件，再问 dtk 的项目目录。 */
export function apiKeyOf(settings) {
  const own = String(settings?.apiKey || '').trim()
  if (own) return own
  const file = String(settings?.accountFile || '').trim()
  if (file && existsSync(file)) {
    try {
      const m = readFileSync(file, 'utf8').match(/api-key[^:]*:\s*(dtk_\S+)/i)
      if (m) return m[1]
    } catch (error) {}
  }
  if (!cachedKey) cachedKey = keyFromDtkRoot()
  return cachedKey
}

/** MCP 回的是 SSE（event: message / data: {...}）或者裸 JSON，两种都认。 */
export function parseMcpResponse(text) {
  const raw = String(text || '').trim()
  const payload = raw.startsWith('event:')
    ? raw.split(/\r?\n/).filter((l) => l.startsWith('data: ')).map((l) => l.slice(6)).join('')
    : raw
  return JSON.parse(payload)
}

/** 调一次 dtk 的 MCP 工具，返回它的 JSON 结果。 */
export async function mcpCall(settings, name, args, timeoutMs = 60000) {
  const url = String(settings?.mcpUrl || '').trim()
  const key = apiKeyOf(settings)
  if (!url) throw new Error('没配 MCP 地址')
  if (!key) throw new Error('没找到 dtk 的 API Key（面板里填一个，或改 accountFile 路径）')
  let res
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + key,
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++seq, method: 'tools/call', params: { name, arguments: args } }),
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (error) {
    throw new Error(`连不上抖音下载服务（${url}）。先在终端跑 dtk start，看到「已就绪」再试`)
  }
  if (!res.ok) {
    const body = await res.text().catch(() => '')
    throw new Error(`抖音下载服务回了 HTTP ${res.status}${body ? '：' + body.slice(0, 120) : ''}`)
  }
  let json
  try {
    json = parseMcpResponse(await res.text())
  } catch (error) {
    throw new Error('抖音下载服务回的内容看不懂')
  }
  if (json.error) throw new Error(json.error.message || 'MCP 调用失败')
  const out = json.result || {}
  const body = (out.content || []).map((c) => c.text || '').join('\n')
  if (out.isError) throw new Error(body.slice(0, 300) || 'MCP 工具报错')
  try {
    return JSON.parse(body)
  } catch (error) {
    return { raw: body }
  }
}

/**
 * 服务端一次工具调用最多等 api.mcp_tool_timeout（默认 60 秒），
 * 视频大一点、转写长一点就会回 status: "pending" 加一个 task_id。
 * 这里用 get_task_result 接着等，别让主人自己再喊一遍（那样会重复排队）。
 */
export async function settleTask(settings, out, { tries = 40, gapMs = 1500, sleep } = {}) {
  const wait = sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))
  let cur = out
  for (let i = 0; cur && cur.status === 'pending' && cur.task_id && i < tries; i++) {
    await wait(gapMs)
    let next
    try {
      next = await mcpCall(settings, 'get_task_result', { task_id: cur.task_id }, 120000)
    } catch (error) {
      return { ...cur, status: 'error', message: error.message }
    }
    // 下载 / 转写的 id 在 pending 那次也带着，收结果时别弄丢
    cur = {
      ...cur,
      ...next,
      download_id: next.download_id || cur.download_id,
      transcription_id: next.transcription_id || cur.transcription_id,
    }
  }
  return cur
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

const MODE_WORDS = [
  { mode: 'comments', re: /^(评论|热评|留言)/ },
  { mode: 'transcript', re: /^(转写|转文字|文字稿|文字|字幕|总结|摘要|概括)/ },
]

/**
 * 这句话是不是在要文字稿 / 评论（不要求开头就是动词，正常说话也算）。
 * 「收到链接就自动发」开着时靠它让路：主人说要转写，就不能被自动转存吞掉。
 */
export function wantsRead(text) {
  return /转写|转文字|文字稿|字幕|讲了什么|讲了啥|说了什么|说啥|总结|摘要|概括|评论|热评|留言/.test(String(text || ''))
}

/**
 * 这句话是不是在跟主人聊那条视频（而不是单纯要文件）。
 * 抖音分享文案里自带「看看【…】」，所以不能拿裸「看看」当信号，得是「你看看」「看看这个」这种。
 */
export function chatIntent(text) {
  return /你看看|看看这个|看看那条|看下这个|看一下这个|你觉得|你怎么看|怎么样|好看吗|什么感觉|有意思吗|评价一下|说说这个|聊聊/.test(String(text || ''))
}

/** 解析 /dy 的参数：默认是转存，开头有「转写 / 评论」这类词就换成对应的活。 */
export function parseCommand(arg) {
  const raw = String(arg || '').trim()
  if (!raw) return { mode: 'save', text: '' }
  for (const { mode, re } of MODE_WORDS) {
    const m = raw.match(re)
    if (!m) continue
    // 「评论」后面得真跟了点东西才算；光一个词当作没链接，交回去报错更清楚
    return { mode, text: raw.slice(m[0].length).replace(/^[:：\s]+/, '') }
  }
  return { mode: 'save', text: raw }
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

function stamp() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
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
async function deliver(api, chat, data, settings) {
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
async function sendLong(api, chat, text) {
  const parts = splitText(text, MSG_CHARS)
  for (const part of parts) await api.sendText(chat.chatId, part)
  return parts.length
}

/**
 * 文字稿发到聊天：短的直接分条发；长的当 txt 文件发，聊天里留一段开头。
 * 口播 30 分钟能有一万多字，糊一屏没法看。
 */
async function deliverTranscript(api, chat, text, meta, settings) {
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

export default {
  id: 'douyin-save',
  name: '抖音 / B站链接转存',
  version: '0.7.0',
  api: 1,
  panel: 'panel.js',
  description: '主人发来抖音 / B站链接时，把视频 / 图集取下来直接发回 QQ；明确要的时候还能读文字稿、读评论。下载服务按需启动、空闲自动关闭（走本机 DouYinDownload 的 MCP）',
  defaults: {
    mcpUrl: 'http://127.0.0.1:8000/mcp/',
    apiKey: '',
    accountFile: '',
    auto: false,
    groupAuto: false,
    groupBlacklist: '',
    videoMode: 'video',
    maxImages: 9,
    maxMB: 200,
    ffmpeg: 'ffmpeg',
    readAuto: false,
    transcriptChars: 6000,
    commentCount: 10,
    quietRead: false,
    lookComments: 0,
    lookTranscript: true,
    lookImages: 3,
    autoStart: true,
    idleMinutes: 30,
  },
  settings: [
    { key: 'mcpUrl', label: 'MCP 地址', type: 'text', hint: 'DouYinDownload 的 MCP 接入点，末尾斜杠要保留', placeholder: 'http://127.0.0.1:8000/mcp/' },
    { key: 'apiKey', label: 'API Key', type: 'password', hint: '留空 = 从下面的账号文件里读' },
    { key: 'accountFile', label: '账号文件', type: 'text', hint: '留空 = 自动用 dtk 项目目录里的 console-account.txt' },
    { key: 'auto', label: '收到链接就自动发', type: 'switch', hint: '关着时只有主人明确让她「下载发我」才会做' },
    { key: 'groupAuto', label: '群聊里 @我 下载链接', type: 'switch', hint: '开着时：群里先有人发了链接，再由同一个人 @她 说「下载 / 发我 / 存一下」，才把媒体发到那个群；只发链接或只 @ 都不动。默认关' },
    { key: 'groupBlacklist', label: '群聊下载黑名单', type: 'text', hint: '群号或 QQ，空格 / 逗号分隔；命中的群或人不触发。默认全放行，手动往这里加才拦' },
    { key: 'videoMode', label: '视频怎么发', type: 'select', options: [{ value: 'video', label: '视频消息（发不了自动改文件）' }, { value: 'file', label: '当文件发' }] },
    { key: 'maxImages', label: '图集最多发几张', type: 'number', min: 1, max: 30, step: 1 },
    { key: 'maxMB', label: '视频大小上限（MB）', type: 'number', min: 1, max: 500, step: 1 },
    { key: 'ffmpeg', label: 'ffmpeg 路径', type: 'text', hint: '留空用 PATH 里的；图集的 webp 靠它转 jpg' },
    { key: 'readAuto', label: '允许她自己判断读稿 / 读评论', type: 'switch', hint: '关着（默认）时只有主人明说要转写、要看评论，或者敲 /dy 转写，她才会做；只发链接永远只发媒体' },
    { key: 'transcriptChars', label: '文字稿多少字以内直接发', type: 'number', min: 500, max: 20000, step: 500, hint: '超过就当 txt 文件发，聊天里留一段开头' },
    { key: 'commentCount', label: '读几条评论', type: 'number', min: 1, max: 30, step: 1 },
    { key: 'quietRead', label: '读稿 / 读评论时默认不刷进聊天', type: 'switch', hint: '开着时 douyin_transcript / douyin_comments 默认 quiet：内容只交给她，她自己决定怎么说；关着（默认）时照旧直接发到聊天。她每次调用时仍可以自己覆盖' },
    { key: 'lookComments', label: '「你看看这个」默认顺带看几条热评', type: 'number', min: 0, max: 30, step: 1, hint: '0 = 默认不看（省时间也省 token）；她这次想多看会自己加' },
    { key: 'lookTranscript', label: '「你看看这个」默认读文字稿', type: 'switch', hint: '关掉后她默认只看标题 / 图，需要时才读稿（视频转写要几十秒）' },
    { key: 'lookImages', label: '图集最多给她看几张', type: 'number', min: 1, max: 9, step: 1, hint: '每张都占视觉 token；默认 3 张，缩到 768px' },
    { key: 'autoStart', label: '服务没开就自动启动', type: 'switch', hint: '关掉后服务没运行时会直接告诉你「先跑 dtk start」' },
    { key: 'idleMinutes', label: '空闲多久自动关闭服务', type: 'number', min: 0, max: 1440, step: 5, hint: '分钟；0 = 一直开着。关掉能省下 WSL 那 2~3 GB，下次用会自己再起来' },
  ],

  setup(api) {
    const settings = () => api.settings()

    // ---------- 给手机 App 的只读计数（/open/app/platforms 聚合，不新增路由） ----------
    const statsFile = () => api.dataDir('douyin-saved.json')
    const todayKey = () => {
      const d = new Date()
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
    }
    const readSaved = () => { try { return JSON.parse(readFileSync(statsFile(), 'utf8')) } catch (error) { return null } }
    const savedToday = () => {
      const cur = readSaved()
      return cur && cur.day === todayKey() ? Math.max(0, Number(cur.saved) || 0) : 0
    }
    const bumpSaved = () => {
      const day = todayKey()
      const cur = readSaved()
      const saved = (cur && cur.day === day ? Number(cur.saved) || 0 : 0) + 1
      try { writeFileSync(statsFile(), JSON.stringify({ day, saved })) } catch (error) { api.log.debug('今日保存计数没写下来：', error.message) }
    }
    // 队列数来自 dtk 的下载状态接口；连不上就是 null（不是 0），App 才能区分「没在跑」和「服务没开」。
    let queueCache = { at: 0, value: null }
    const queueSnapshot = async () => {
      const now = Date.now()
      if (now - queueCache.at < 5000) return queueCache.value
      const s = settings()
      const base = serviceBase(s?.mcpUrl)
      const key = apiKeyOf(s)
      let value = null
      if (base && key) {
        try {
          const res = await fetch(base + '/api/v1/downloads/storage', { headers: { 'x-api-key': key }, signal: AbortSignal.timeout(2500) })
          if (res.ok) {
            const json = await res.json().catch(() => null)
            const d = json?.data || {}
            const dl = d.downloader || {}
            const n = Number(d.in_flight || 0) + Number(dl.queued || 0) + Number(dl.running || 0)
            value = { queue: Number.isFinite(n) ? Math.max(0, n) : 0, queueAt: now }
          }
        } catch (error) {}
      }
      queueCache = { at: now, value }
      return value
    }

    // ---------- 按需启停：不用的时候 WSL + 6 个容器一直占着 2~3 GB，太亏 ----------
    let starting = null // 正在启动时共用一个 Promise，别并发拉两次 dtk start
    let idleTimer = null
    let busy = 0 // 正在处理的请求数：干活的时候绝不关服务

    // 最近自动转存过的链接（按 chatId）：主人紧接着说「你看看这个」时，得让她知道指的是哪条
    const recent = new Map()
    const remember = (chatId, data, link) => {
      recent.set(String(chatId), {
        link,
        title: oneLine(data.title, 60),
        platform: String(data.platform || ''),
        kind: String(data.kind || ''),
        at: Date.now(),
      })
    }
    const recentOf = (chatId) => {
      const r = recent.get(String(chatId))
      if (!r) return null
      if (Date.now() - r.at > RECENT_MS) { recent.delete(String(chatId)); return null }
      return r
    }

    // 群里的「最近一条链接」按「群 + 发信人」记：同一个人先发链接、再 @ 它说下载才算数，
    // 别人 @ 也调不动这条链接（避免拿别人发的链接乱刷）。30 分钟有效，跟私聊的 recent 同一个窗口。
    const groupRecent = new Map()
    const groupKey = (msg) => `${msg.chatId}|${msg.userId}`
    const rememberGroupLink = (msg, link) => {
      groupRecent.set(groupKey(msg), { link, at: Date.now() })
      if (groupRecent.size > 500) groupRecent.delete(groupRecent.keys().next().value)
    }
    const groupLinkOf = (msg) => {
      const r = groupRecent.get(groupKey(msg))
      if (!r) return ''
      if (Date.now() - r.at > RECENT_MS) { groupRecent.delete(groupKey(msg)); return '' }
      return r.link
    }

    const idleMs = () => Math.max(0, Number(settings().idleMinutes) || 0) * 60000

    /** 每次用完重置空闲计时；到点还没人用就把整栈关掉。 */
    const scheduleIdle = () => {
      if (idleTimer) { clearTimeout(idleTimer); idleTimer = null }
      const ms = idleMs()
      if (ms <= 0) return
      idleTimer = setTimeout(() => { idleTimer = null; idleStop().catch(() => {}) }, ms)
      idleTimer.unref?.()
    }

    const idleStop = async () => {
      if (busy > 0) return scheduleIdle() // 还有活没干完，往后挪
      if (await busyElsewhere(settings())) return scheduleIdle() // 控制台/终端里还有下载在跑
      if (!(await serviceUp(settings()))) return // 本来就没开
      const mins = idleMs() / 60000
      const howLong = mins >= 1 ? `${Math.round(mins)} 分钟` : `${Math.max(1, Math.round(mins * 60))} 秒`
      api.log.info(`抖音下载服务空闲 ${howLong}，关掉回收内存（下次用会自动再起）`)
      runDtk(['stop'], api.log)
    }

    /** 服务没开就拉起来；没开自动启动的话返回 false，让调用方给一句人话。 */
    const ensureUp = async () => {
      const s = settings()
      if (await serviceUp(s)) return true
      if (!s.autoStart) return false
      if (!starting) {
        api.log.info('抖音下载服务没在运行，正在启动（第一次要等 WSL 和容器起来）…')
        starting = (async () => {
          if (!runDtk(['start'], api.log)) return false
          const deadline = Date.now() + 240000
          while (Date.now() < deadline) {
            await new Promise((resolve) => setTimeout(resolve, 2000))
            if (await serviceUp(settings())) {
              api.log.info('抖音下载服务已就绪')
              return true
            }
          }
          api.log.warn('抖音下载服务 4 分钟内没起来，看看终端里 dtk start 的输出')
          return false
        })().finally(() => { starting = null })
      }
      return starting
    }

    /** 把一次操作包起来：保证服务在跑，干完顺手重置空闲计时。 */
    const withService = async (fn) => {
      busy += 1
      try {
        if (!(await ensureUp())) {
          return {
            ok: false,
            message: '抖音下载服务没在运行，自动启动也没起来。终端里跑一下 dtk start 看看报什么错。',
          }
        }
        return await fn()
      } finally {
        busy -= 1
        scheduleIdle()
      }
    }

    /** 短链展开偶尔会失败（服务端说 retryable），隔一秒再试一次，别让她自己重来。 */
    const parseUrl = async (link) => {
      let last
      for (let i = 0; i < 2; i++) {
        try {
          return await mcpCall(settings(), 'parse_url', { url: link })
        } catch (error) {
          last = error
          if (!/retryable|INTERNAL|short link/i.test(error.message)) throw error
          if (i === 0) await new Promise((resolve) => setTimeout(resolve, 1200))
        }
      }
      throw last
    }

    /** 调一次工具并等它真的出结果（服务端排队时会回 pending）。 */
    const call = async (name, args, timeoutMs) => settleTask(settings(), await mcpCall(settings(), name, args, timeoutMs))

    /** 链接 → 作品数据。不是单个作品（主页 / 直播 / 合集）就抛一句能看懂的话。 */
    const resolve = async (text) => {
      const link = pickLink(text)
      if (!link) throw new Error('这段话里没有抖音 / B站链接')
      const post = await parseUrl(link)
      const data = post.data || post
      if (!data || !data.kind) {
        throw new Error(data?.sec_uid ? '这是作者主页，不是单个作品，点进具体那条再复制链接' : '没解析出这个作品（可能是直播或合集）')
      }
      return { data, link }
    }

    const saveNow = async (chat, text) => {
      const link = pickLink(text)
      const post = await parseUrl(link)
      const data = post.data || post
      if (!data || !data.kind) {
        return { ok: false, message: data?.sec_uid ? '这是作者主页，不是单个作品' : '没解析出这个作品（可能是主页、直播或合集）' }
      }
      const out = await deliver(api, chat, data, settings())
      if (out.ok) { remember(chat.chatId, data, link); bumpSaved() }
      return { ...out, link, title: oneLine(data.title, 60), platform: String(data.platform || ''), kind: String(data.kind || '') }
    }

    /**
     * 刚自动转存过的同一条链接，模型再调 douyin_save 就别重发了：
     * 链接和「你看看这个」并成一条时，它很容易照着规则再发一遍。
     */
    const alreadySent = (chat, text) => {
      const prev = recentOf(chat.chatId)
      if (!prev || prev.link !== pickLink(text)) return null
      if (Date.now() - prev.at >= DEDUPE_MS || RESEND_RE.test(String(text || ''))) return null
      return { ok: true, message: `刚才已经发过《${prev.title || '这条'}》了，没重复发`, link: prev.link, title: prev.title, platform: prev.platform, kind: prev.kind }
    }

    /** 转存：先确认链接存在，再确保服务在跑（没开就自动起）。 */
    const save = async (chat, text) => {
      if (!pickLink(text)) return { ok: false, message: '这段话里没有抖音 / B站链接' }
      return withService(() => saveNow(chat, text))
    }

    /** 视频 → 文字稿正文（不发聊天）。失败时给一句能看懂的 message。 */
    const transcriptOf = async (data) => {
      if (String(data.kind) === 'image_album') return { ok: false, message: '这是图集，没有声音可以转' }
      const hasVideo = Boolean((data.media?.video?.urls || []).length || data.media?.video?.url)
      if (!hasVideo) return { ok: false, message: '没取到播放地址（可能要登录才能看，或者这条已经失效）' }

      const dl = await call('download_media', { platform: data.platform, content_id: data.content_id, skip_existing: true }, 120000)
      const downloadId = String(dl.download_id || dl.data?.download_id || '')
      if (!downloadId) return { ok: false, message: '服务端没存下这个视频：' + (dl.message || '没给 download_id') }
      if (dl.status === 'error') return { ok: false, message: '视频没存到服务端：' + (dl.message || '未知原因') }
      // 还在存就别往下走：转写要读那个文件，现在读只会报「没存过」
      if (dl.status === 'pending') return { ok: false, message: '视频还在往服务端存（有点大），过一会儿再让我看看' }

      const tr = await call('transcribe_video', { download_id: downloadId }, 180000)
      if (tr.status === 'pending') return { ok: false, message: '转写还在跑（视频有点长），过一会儿再让我看看' }
      if (tr.status === 'error') return { ok: false, message: '转写没成：' + (tr.message || '未知原因') }
      if (tr.data?.state === 'failed') return { ok: false, message: '转写没成：' + oneLine(tr.data.error, 120) }

      const body = transcriptText(tr)
      if (!body) return { ok: false, message: '这个视频里没识别出人声（可能只有 BGM）' }

      return {
        ok: true,
        body,
        dur: mmss(Number(data.duration_ms) || Number(tr.data?.duration_ms) || 0),
      }
    }

    /**
     * 读文字稿：先让服务端把视频存一份（同一个作品第二次是复用的），
     * 再调本地 ASR 转写，最后按长短决定直接发还是当文件发。
     * quiet: true 时不往聊天里发，把正文放进返回值交给模型自己看（她要在回复里聊内容时用）。
     */
    const transcriptNow = async (chat, text, { quiet = false } = {}) => {
      const s = settings()
      const { data } = await resolve(text)
      const r = await transcriptOf(data)
      if (!r.ok) return r
      const meta = { title: data.title, dur: r.dur }
      const title = meta.title ? `：《${oneLine(meta.title, 30)}》` : ''
      if (quiet) {
        const cut = cutText(r.body, QUIET_CHARS)
        return {
          ok: true,
          message: `${meta.title ? `《${oneLine(meta.title, 60)}》` : '这个视频'}的文字稿${meta.dur ? `（${meta.dur}）` : ''}，共 ${r.body.length} 字${cut.more ? `，后面还有 ${cut.more} 字没给你` : ''}：\n\n${cut.text}`,
          title: oneLine(data.title, 60),
          dur: meta.dur,
        }
      }
      const sent = await deliverTranscript(api, chat, r.body, meta, s)
      return { ok: true, message: `文字稿发过去了${title}（${r.body.length} 字${meta.dur ? '，' + meta.dur : ''}${sent.via === 'file' ? '，全文在 txt 里' : ''}）` }
    }

    /** 转写：同样先确认链接，再确保服务在跑。 */
    const transcript = async (chat, text, opts = {}) => {
      if (!pickLink(text)) return { ok: false, message: '这段话里没有抖音 / B站链接' }
      return withService(() => transcriptNow(chat, text, opts))
    }

    /** 读评论（不发聊天），返回整理好的那段话。 */
    const commentsOf = async (data, count) => {
      const n = Math.max(1, Math.min(30, Number(count) || 10))
      const out = await call('list_comments', { platform: data.platform, content_id: data.content_id, count: n }, 90000)
      if (out.status === 'pending') return { ok: false, message: '评论还在取，过一会儿再让我看看' }
      if (out.status === 'error') return { ok: false, message: '评论没取到：' + (out.message || '未知原因') }
      const body = formatComments(out, { max: n, title: String(data.title || '') })
      if (!body) return { ok: false, message: '这条还没人评论' }
      return { ok: true, body, count: (out.data?.items || []).length }
    }

    /** 读评论：默认热度最高的那几条，带点赞数。quiet 时不发聊天，正文交给模型。 */
    const commentsNow = async (chat, text, { quiet = false } = {}) => {
      const s = settings()
      const { data } = await resolve(text)
      const r = await commentsOf(data, s.commentCount)
      if (!r.ok) return r
      if (quiet) {
        const cut = cutText(r.body, QUIET_CHARS)
        return { ok: true, message: `${cut.text}${cut.more ? `\n（后面还有 ${cut.more} 字没给你）` : ''}`, count: r.count, title: oneLine(data.title, 60) }
      }
      await sendLong(api, chat, r.body)
      return { ok: true, message: `评论发过去了（${r.count} 条）` }
    }

    const comments = async (chat, text, opts = {}) => {
      if (!pickLink(text)) return { ok: false, message: '这段话里没有抖音 / B站链接' }
      return withService(() => commentsNow(chat, text, opts))
    }

    /** 图集里的图取下来（最多 n 张），给模型看用。 */
    const albumImages = async (data, n) => {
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

    /**
     * 一次把这条东西看清楚：标题 / 类型 / 时长 / 文字稿 / 热评，图集还能真看图。
     * 全程不往聊天里发东西 —— 主人说「你看看这个」时，她要的是看法，不是一堆文件。
     */
    const lookNow = async (chat, text, { comments: wantComments = 0, transcript: wantTranscript = true, images: wantImages = LOOK_IMAGES } = {}) => {
      const s = settings()
      const { data } = await resolve(text)
      const kind = String(data.kind || '')
      const media = data.media || {}
      const album = kind === 'image_album' || (Array.isArray(media.images) && media.images.length)
      const dur = mmss(Number(data.duration_ms) || 0)
      const head = [
        data.title ? `《${oneLine(data.title, 60)}》` : '（没有标题）',
        `${data.platform === 'bilibili' ? 'B站' : '抖音'}${album ? '图集' : '视频'}${dur ? '，' + dur : ''}`,
      ].join('\n')
      const parts = [head]
      const out = { ok: true, title: oneLine(data.title, 60), platform: String(data.platform || ''), kind, link: pickLink(text) }
      if (album) out.images = []
      let trouble = ''

      if (album) {
        const total = (media.images || []).length
        if ((await canSee(chat)) !== true) {
          trouble = '你现在的模型看不了图'
          parts.push(`图集共 ${total} 张（你现在的模型看不了图，只能看到标题）`)
        } else {
          const bufs = await albumImages(data, Math.max(1, Math.min(9, Number(wantImages) || LOOK_IMAGES)))
          if (!bufs.length) trouble = '图集里的图一张都没取到'
          else {
            const img = imgLib()
            for (const buf of bufs) {
              const block = img ? await lookImageBlock(img, buf, s.ffmpeg) : null
              if (block) out.images.push(block)
            }
            if (!out.images.length) trouble = '图取到了，但这次没能交给你看'
            else parts.push(`图集共 ${total} 张，给你看了前 ${out.images.length} 张（图在上面）`)
          }
        }
      } else if (wantTranscript !== false) {
        const r = await transcriptOf(data)
        if (r.ok) {
          const cut = cutText(r.body, LOOK_CHARS)
          parts.push(`文字稿${r.dur ? `（${r.dur}）` : ''}，共 ${r.body.length} 字${cut.more ? `，这里只给你前 ${cut.text.length} 字` : ''}：\n${cut.text}`)
        } else trouble = r.message
      }

      const n = Math.max(0, Math.min(30, Number(wantComments) || 0))
      if (n > 0) {
        const r = await commentsOf(data, n)
        if (r.ok) {
          const cut = cutText(r.body, LOOK_CHARS)
          parts.push(`热评：\n${cut.text}${cut.more ? `\n（后面还有 ${cut.more} 字没给你）` : ''}`)
        } else if (!trouble) trouble = r.message
      }

      if (trouble) parts.push(`（${trouble}）`)
      out.message = parts.join('\n\n')
      return out
    }

    const look = async (chat, text, opts) => {
      if (!pickLink(text)) return { ok: false, message: '这段话里没有抖音 / B站链接' }
      return withService(() => lookNow(chat, text, opts))
    }

    /** 当前会话的模型能不能看图；拿不到判断就当看不了（宁可不给图也别让整轮请求挂掉）。 */
    const canSee = async (chat) => {
      try {
        const hub = api.core && api.core.hub
        if (!hub || typeof hub.canSeeImages !== 'function') return false
        return (await hub.canSeeImages(chat)) === true
      } catch (error) {
        return false
      }
    }

    /** 内部缩图 / 附件登记工具；宿主没给就当没有（只给文字）。 */
    const imgLib = () => {
      try { return api.lib('core/img.js') } catch (error) { return null }
    }

    /**
     * 一张图 → 能交给模型看的图片块。
     * 抖音图集基本是 webp，很多模型接口不认，所以先自己转成 jpeg 再登记（转不了就原样试一次）。
     */
    const lookImageBlock = async (img, buf, ffmpegPath) => {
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

    /**
     * 面板试看：跟 douyin_look 一样把一条链接看清楚，但结果只回给面板（不发聊天、不登记附件），
     * 图缩成小缩略图用 data URL 直接给浏览器看。
     */
    const previewNow = async (text, { comments: wantComments = 0, transcript: wantTranscript = true, images: wantImages = LOOK_IMAGES } = {}) => {
      const { data, link } = await resolve(text)
      const kind = String(data.kind || '')
      const media = data.media || {}
      const album = kind === 'image_album' || (Array.isArray(media.images) && media.images.length)
      const out = {
        ok: true,
        link,
        title: oneLine(data.title, 120),
        platform: String(data.platform || ''),
        kind,
        dur: mmss(Number(data.duration_ms) || 0),
        notes: [],
      }
      if (album) {
        out.imageTotal = (media.images || []).length
        const bufs = await albumImages(data, Math.max(1, Math.min(9, Number(wantImages) || LOOK_IMAGES)))
        out.thumbs = []
        for (const buf of bufs) {
          const url = await thumbOf(buf)
          if (url) out.thumbs.push(url)
        }
        if (!out.thumbs.length) out.notes.push('图一张都没取到')
      } else if (wantTranscript !== false) {
        const r = await transcriptOf(data)
        if (r.ok) {
          const cut = cutText(r.body, LOOK_CHARS)
          out.transcript = cut.text
          out.transcriptTotal = r.body.length
          out.transcriptMore = cut.more
          out.transcriptDur = r.dur || out.dur
        } else out.notes.push(r.message)
      }
      const n = Math.max(0, Math.min(30, Number(wantComments) || 0))
      if (n > 0) {
        const r = await commentsOf(data, n)
        if (r.ok) {
          const cut = cutText(r.body, LOOK_CHARS)
          out.comments = cut.text
          out.commentsCount = r.count
          out.commentsMore = cut.more
        } else out.notes.push(r.message)
      }
      return out
    }

    /** 缩略图：缩到 360px 再转 data URL；缩不了但本身不大就原样给。 */
    const thumbOf = async (buf) => {
      const img = imgLib()
      let small = null
      if (img && typeof img.shrinkImage === 'function') {
        try {
          const ffmpeg = typeof img.findFfmpeg === 'function' ? img.findFfmpeg(settings().ffmpeg) : ''
          small = await img.shrinkImage(buf, 360, ffmpeg)
        } catch (error) {
          api.log.debug('面板缩略图没缩成：', error.message)
        }
      }
      const use = small || (buf.length <= 400 * 1024 ? buf : null)
      if (!use) return ''
      return `data:${small ? 'image/jpeg' : sniffImage(use)};base64,${use.toString('base64')}`
    }

    /** 面板「试看」：只读，不发 QQ、不改配置。 */
    api.route('/look', async (req) => {
      const body = await api.core.http.body(req)
      const text = String(body.url || body.text || '')
      if (!pickLink(text)) return { ok: false, message: '这段话里没有抖音 / B站链接' }
      return withService(() => previewNow(text, {
        comments: body.comments === undefined ? 0 : body.comments,
        transcript: body.transcript === undefined ? true : body.transcript === true,
        images: body.images === undefined ? settings().lookImages : body.images,
      }))
    })

    api.tool(({ chat, level }) => {
      if (chat.kind === 'system' || level !== 'full') return []
      const s = settings()
      // 默认（readAuto 关）只认「主人明说」；开了才允许她自己判断值不值得读。
      const readHint = s.readAuto
        ? '主人问起视频讲了什么、或者想知道评论区怎么样时可以用；主人只发链接说要下载时不要用。'
        : '只有主人明确说要「转写」「文字稿」「字幕」「总结」，问「这条讲了什么」，或者拿着刚发来的链接说「你看看这个」「你觉得怎么样」时，才用；主人只发链接、说要下载时绝对不要用。'
      const urlProp = { type: 'string', description: '抖音或 B站链接（含 v.douyin.com / b23.tv 短链），或者包含链接的整段分享文案' }
      const quietOn = s.quietRead === true
      const quietProp = {
        type: 'boolean',
        description: `默认 ${quietOn ? 'true（不发聊天，内容只给你）' : 'false（直接把结果发到这个聊天）'}。不想让主人看到这一屏原文时就传 true，只把内容拿给你自己看。`,
      }
      const lookComments = Math.max(0, Math.min(30, Number(s.lookComments) || 0))
      const lookTranscript = s.lookTranscript !== false
      const lookImages = Math.max(1, Math.min(9, Number(s.lookImages) || LOOK_IMAGES))
      return [
        api.defineTool({
          name: 'douyin_save',
          description: '把主人发来的抖音或 B站链接里的视频 / 图集取下来，直接发到这个聊天。主人发链接并说「下载」「发我」「存一下」时用；链接里是视频就发视频，是图文就发图。刚自动转存过同一条链接时不用再调，会直接告诉你不重复发。',
          properties: { url: urlProp },
          required: ['url'],
          execute: async ({ url }) => alreadySent(chat, url) || save(chat, url),
        }),
        api.defineTool({
          name: 'douyin_transcript',
          description: `把主人发来的抖音或 B站链接里的视频转成文字。默认${quietOn ? '不发聊天、只把文字稿交给你自己看' : '把文字稿直接发到这个聊天'}；quiet 反过来时按 quiet 说的做。转写要先把视频存到本机服务、再跑语音识别，通常几十秒，长视频更久。图集没有声音，别调这个。` + readHint,
          properties: { url: urlProp, quiet: quietProp },
          required: ['url'],
          slow: true,
          execute: async ({ url, quiet }) => transcript(chat, url, { quiet: quiet === undefined ? quietOn : quiet === true }),
        }),
        api.defineTool({
          name: 'douyin_comments',
          description: `把主人发来的抖音或 B站视频下面的评论读出来（带点赞数）。默认${quietOn ? '不发聊天、只把评论交给你自己看' : '直接发到这个聊天'}；quiet 反过来时按 quiet 说的做。` + readHint,
          properties: { url: urlProp, quiet: quietProp },
          required: ['url'],
          execute: async ({ url, quiet }) => comments(chat, url, { quiet: quiet === undefined ? quietOn : quiet === true }),
        }),
        api.defineTool({
          name: 'douyin_look',
          description: '看一条抖音 / B站链接里的东西：一次拿到标题、类型、时长、文字稿和热评，图集还能真看图。全程不往聊天里发任何东西，内容只交给你自己看。主人说「你看看这个」「你觉得怎么样」「这条讲了什么」时优先用这个，看完用自己的话跟他聊，别把内容原样贴出来。',
          properties: {
            url: urlProp,
            comments: { type: 'integer', description: `顺带看几条热评，0 = 不看（默认 ${lookComments}）`, minimum: 0, maximum: 30 },
            transcript: { type: 'boolean', description: `视频要不要读文字稿（默认 ${lookTranscript ? 'true' : 'false'}）；图集本来就没声音，会自动跳过` },
          },
          required: ['url'],
          slow: '我看看这条讲什么，稍等一下。',
          render: lookResultBlocks,
          execute: async ({ url, comments, transcript }) => look(chat, url, {
            comments: comments === undefined ? lookComments : comments,
            transcript: transcript === undefined ? lookTranscript : transcript,
            images: lookImages,
          }),
        }),
      ]
    })

    api.command({
      name: 'dy',
      aliases: ['抖音'],
      desc: '抖音 / B站链接 → 视频 / 图集；也可以「/dy 转写 <链接>」「/dy 评论 <链接>」',
      run: async (arg, msg) => {
        try {
          const { mode, text } = parseCommand(arg)
          const r = mode === 'transcript' ? await transcript(msg, text)
            : mode === 'comments' ? await comments(msg, text)
              : await save(msg, text)
          return r.message
        } catch (error) {
          return '没成：' + error.message
        }
      },
    })

    // 私聊：主人发链接就自动发（默认关；只发媒体，不读稿不读评论）
    // 群聊：先发链接、再由同一个人 @它 说「下载 / 发我 / 存一下」，才发到那个群（默认关，带黑名单）
    api.on('message', async (msg) => {
      if (!msg) return false
      const s = settings()

      if (msg.kind === 'group') {
        if (!s.groupAuto) return false
        if (inBlacklist(parseBlacklist(s.groupBlacklist), msg)) return false
        // 群里看到链接就先记着（不管 @ 没 @），供下一条「@它下载」用
        const here = pickLink(msg.text)
        if (here) rememberGroupLink(msg, here)
        // 只 @ 不说下载、或者只发链接不 @，都不接管
        if (!msg.mentioned || !GROUP_DOWNLOAD_RE.test(String(msg.text || ''))) return false
        const link = here || groupLinkOf(msg)
        if (!link) return false
        try {
          const r = await save(msg, link)
          if (r.ok) api.log.info('群链接已转存：' + r.message)
          else {
            api.log.info('群链接没转成：' + r.message)
            await api.sendText(msg.chatId, `这个链接没转成：${r.message}`).catch(() => {})
          }
        } catch (error) {
          api.log.warn('群链接自动转存失败：', error.message)
          return false
        }
        return true
      }

      if (!s.auto) return false
      if (msg.chatId !== 'private:' + String(api.config().ownerQQ || '')) return false
      const link = pickLink(msg.text)
      if (!link) return false
      // 这条是在要文字稿 / 评论：别接管，交给她自己按工具描述去做
      if (wantsRead(msg.text)) return false
      // 链接 + 「你看看这个」：先转存，再交给她接话（上下文里会带上这条）
      const talk = chatIntent(msg.text)
      // 同一条链接刚发过就别再发一遍（分享文案会重复触发），但主人明说「再发一遍」时照发
      const prev = recentOf(msg.chatId)
      if (prev && prev.link === link && Date.now() - prev.at < DEDUPE_MS && !RESEND_RE.test(String(msg.text || ''))) {
        api.log.info(`同一条链接 ${DEDUPE_MS / 60000} 分钟内已经发过，这次不重复发`)
        return !talk
      }
      try {
        const r = await save(msg, msg.text)
        if (r.ok) api.log.info('链接已自动转存：' + r.message)
        else api.log.info('链接没转成：' + r.message)
        if (!r.ok && !talk) {
          await api.sendText(msg.chatId, `这个链接没转成：${r.message}`).catch(() => {})
          return true
        }
      } catch (error) {
        api.log.warn('链接自动转存失败：', error.message)
        return false
      }
      return !talk
    })

    // 自动转存完，主人接着说「你看看这个」：把刚才那条塞进上下文，她才知道在说哪条
    api.context(({ chat }) => {
      if (!chat || chat.kind !== 'private') return ''
      if (chat.chatId !== 'private:' + String(api.config().ownerQQ || '')) return ''
      const r = recentOf(chat.chatId)
      if (!r) return ''
      const what = r.kind === 'image_album' ? '图集' : '视频'
      const name = r.platform === 'bilibili' ? 'B站' : '抖音'
      return `刚才主人发的那条${name}${what}已经自动转存、发到这个聊天里了${r.title ? `：《${r.title}》` : ''}（${r.link}）。`
        + '如果主人这会儿说「这个」「你看看这个」「你觉得怎么样」，指的就是它：'
        + '用 douyin_look 看一眼（能拿到标题、时长、文字稿、热评，图集还能真看图），然后用你自己的话说说感受，别只把文字稿贴一遍。'
        + '想单独看评论就加 comments；想单独要文字稿就加 transcript。'
        + '媒体已经发过了，别再调 douyin_save 重复发一遍。'
    })

    api.rule((kind) => (kind === 'private'
      ? '你会把抖音 / B站链接里的东西发出来：主人发来链接、说要下载或发给他时，用 douyin_save 把视频 / 图集直接发过去，别只贴链接。'
        + '如果上下文里说这条链接已经自动转存过了，就别再调 douyin_save 重发。'
        + '主人说「你看看这个」「你觉得怎么样」时，是想听你的看法：用 douyin_look 看一眼内容，再用你自己的口吻聊两句，别只复述文字稿、也别把文字稿 / 评论列表原样贴进聊天。'
        + '主人明确说要文字稿，才用 douyin_transcript（默认会发到聊天，只要自己看就加 quiet: true）；明确说想看评论、热评，才用 douyin_comments。'
        + '图集没有声音，别调 douyin_transcript。'
        + '跟主人说话时别提工具名，也别汇报「这是图集 / 没声音 / 没取到」这类过程，直接说你看到了什么、怎么想。'
        + '主人只发链接时，不要主动读稿、不要主动读评论。'
      : ''))

    // 给宿主 /open/app/platforms 聚合用：只读，不触发下载、不改设置。
    return {
      stats: async () => {
        const q = await queueSnapshot()
        return { todaySaved: savedToday(), queue: q ? q.queue : null, queueAt: q ? q.queueAt : null }
      },
    }
  },
}
