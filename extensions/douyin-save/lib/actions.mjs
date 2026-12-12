// 抖音转存业务动作：今日计数、最近链接去重、转存/转写/评论/试看主流程。

import { writeFileSync, readFileSync } from 'node:fs'
import { pickLink } from './links.mjs'
import {
  QUIET_CHARS, LOOK_CHARS, LOOK_IMAGES,
  oneLine, mmss, cutText, transcriptText, formatComments,
  deliver, sendLong, deliverTranscript, albumImages, canSee, imgLib, lookImageBlock, thumbOf,
} from './media.mjs'

/** 自动转存过的链接记多久：这段时间里主人说「这个」，指的就是它。 */
const RECENT_MS = 30 * 60 * 1000
/** 同一条链接刚发过就不重复发（链接和「你看看这个」并成一条时，模型容易再调一次工具）。 */
export const DEDUPE_MS = 2 * 60 * 1000
/** 主人明说要再发一遍时，上面的去重让路。 */
export const RESEND_RE = /再发|重发|重新发|再来一遍|再发一次|再发一遍/

/** 创建抖音转存业务动作集。 */
export function createDouyinActions({ api, settings, resolver }) {
  // 给手机 App 的只读计数（/open/app/platforms 聚合，不新增路由）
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

  const saveNow = async (chat, text) => {
    const { post: data, link } = await resolver.resolve(text)
    if (!data || data.kind === 'live' || data.kind === 'profile') {
      return { ok: false, message: data?.kind === 'profile' ? '这是作者主页，不是单个作品' : '这是直播间，暂不支持直接转存为视频' }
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

  /** 转存：先确认链接存在，再走纯 JS 解析。 */
  const save = async (chat, text) => {
    if (!pickLink(text)) return { ok: false, message: '这段话里没有抖音 / B站链接' }
    try {
      return await saveNow(chat, text)
    } catch (error) {
      return { ok: false, message: error.message }
    }
  }

  /** 视频 → 文字稿正文（不发聊天）。Phase 1 过渡：B 站优先字幕，其余走 video-understand（Phase 2 细化）。 */
  const transcriptOf = async (data) => {
    if (String(data.kind) === 'image_album') return { ok: false, message: '这是图集，没有声音可以转' }
    if (data.platform === 'bilibili') {
      const sub = await resolver.subtitle(data)
      if (sub) return { ok: true, body: sub, dur: mmss(Number(data.durationMs) || 0) }
    }
    const vu = api.use?.('video-understand')
    if (!vu || typeof vu.understand !== 'function') {
      return { ok: false, message: '未启用视频理解模块（video-understand），暂无法转写语音' }
    }
    const target = data.platform === 'bilibili' ? data.url : (data.media?.video?.url || data.url)
    if (!target) return { ok: false, message: '没取到播放地址（可能要登录才能看，或者这条已经失效）' }
    const r = await vu.understand(target, { preferSubtitle: true, preferAsr: true })
    const body = String(r?.transcript?.text || r?.visual?.description || '').trim()
    if (!body) return { ok: false, message: '这个视频里没识别出人声（可能只有 BGM）' }
    return { ok: true, body, dur: mmss(Number(data.durationMs) || (Number(r?.meta?.durationSec) || 0) * 1000) }
  }

  /**
   * 读文字稿：先让服务端把视频存一份（同一个作品第二次是复用的），
   * 再调本地 ASR 转写，最后按长短决定直接发还是当文件发。
   * quiet: true 时不往聊天里发，把正文放进返回值交给模型自己看（她要在回复里聊内容时用）。
   */
  const transcriptNow = async (chat, text, { quiet = false } = {}) => {
    const s = settings()
    const { post: data } = await resolver.resolve(text)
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

  const transcript = async (chat, text, opts = {}) => {
    if (!pickLink(text)) return { ok: false, message: '这段话里没有抖音 / B站链接' }
    try {
      return await transcriptNow(chat, text, opts)
    } catch (error) {
      return { ok: false, message: error.message }
    }
  }

  /** 读评论（不发聊天），返回整理好的那段话。 */
  const commentsOf = async (data, count) => {
    const n = Math.max(1, Math.min(30, Number(count) || 10))
    const out = await resolver.comments(data, { count: n })
    if (!out.ok) return { ok: false, message: out.message || '评论没取到' }
    const body = formatComments({ data: { items: out.items } }, { max: n, title: String(data.title || '') })
    if (!body) return { ok: false, message: '这条还没人评论' }
    return { ok: true, body, count: (out.items || []).length }
  }

  /** 读评论：默认热度最高的那几条，带点赞数。quiet 时不发聊天，正文交给模型。 */
  const commentsNow = async (chat, text, { quiet = false } = {}) => {
    const s = settings()
    const { post: data } = await resolver.resolve(text)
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
    try {
      return await commentsNow(chat, text, opts)
    } catch (error) {
      return { ok: false, message: error.message }
    }
  }

  /**
   * 一次把这条东西看清楚：标题 / 类型 / 时长 / 文字稿 / 热评，图集还能真看图。
   * 全程不往聊天里发东西 —— 主人说「你看看这个」时，她要的是看法，不是一堆文件。
   */
  const lookNow = async (chat, text, { comments: wantComments = 0, transcript: wantTranscript = true, images: wantImages = LOOK_IMAGES } = {}) => {
    const s = settings()
    const { post: data, link } = await resolver.resolve(text)
    const kind = String(data.kind || '')
    const media = data.media || {}
    const album = kind === 'image_album' || (Array.isArray(media.images) && media.images.length)
    const dur = mmss(Number(data.durationMs) || 0)
    const head = [
      data.title ? `《${oneLine(data.title, 60)}》` : '（没有标题）',
      `${data.platform === 'bilibili' ? 'B站' : '抖音'}${album ? '图集' : '视频'}${dur ? '，' + dur : ''}`,
    ].join('\n')
    const parts = [head]
    const out = { ok: true, title: oneLine(data.title, 60), platform: String(data.platform || ''), kind, link }
    if (album) out.images = []
    let trouble = ''

    if (album) {
      const total = (media.images || []).length
      if ((await canSee(api, chat)) !== true) {
        trouble = '你现在的模型看不了图'
        parts.push(`图集共 ${total} 张（你现在的模型看不了图，只能看到标题）`)
      } else {
        const bufs = await albumImages(api, data, Math.max(1, Math.min(9, Number(wantImages) || LOOK_IMAGES)))
        if (!bufs.length) trouble = '图集里的图一张都没取到'
        else {
          const img = imgLib(api)
          for (const buf of bufs) {
            const block = img ? await lookImageBlock(api, img, buf, s.ffmpeg) : null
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
    try {
      return await lookNow(chat, text, opts)
    } catch (error) {
      return { ok: false, message: error.message }
    }
  }

  /**
   * 面板试看：跟 douyin_look 一样把一条链接看清楚，但结果只回给面板（不发聊天、不登记附件），
   * 图缩成小缩略图用 data URL 直接给浏览器看。
   */
  const previewNow = async (text, { comments: wantComments = 0, transcript: wantTranscript = true, images: wantImages = LOOK_IMAGES } = {}) => {
    const s = settings()
    const { post: data, link } = await resolver.resolve(text)
    const kind = String(data.kind || '')
    const media = data.media || {}
    const album = kind === 'image_album' || (Array.isArray(media.images) && media.images.length)
    const out = {
      ok: true,
      link,
      title: oneLine(data.title, 120),
      platform: String(data.platform || ''),
      kind,
      dur: mmss(Number(data.durationMs) || 0),
      notes: [],
    }
    if (album) {
      out.imageTotal = (media.images || []).length
      const bufs = await albumImages(api, data, Math.max(1, Math.min(9, Number(wantImages) || LOOK_IMAGES)))
      out.thumbs = []
      for (const buf of bufs) {
        const url = await thumbOf(api, buf, s)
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

  const stats = async () => ({
    todaySaved: savedToday(),
    queue: null,
    queueAt: null,
  })

  return {
    recentOf,
    alreadySent,
    rememberGroupLink,
    groupLinkOf,
    save,
    transcript,
    comments,
    look,
    previewNow,
    stats,
  }
}
