// 抖音转存业务动作：今日计数、最近链接去重、历史记录、转存/BGM/转写/评论/试看/状态编排。

import { pickLink } from './links.mjs'
import { createHistoryStore } from './history.mjs'
import { transcribePost, understandStatus } from './understand.mjs'
import {
  QUIET_CHARS, LOOK_CHARS, LOOK_IMAGES, HARD_MAX_IMAGES,
  oneLine, mmss, cutText, formatComments, formatPostMeta, fetchCoverThumb, detectFfmpeg,
  deliver, deliverBgm, sendLong, deliverTranscript, albumImages, canSee, imgLib, lookImageBlock, thumbOf,
} from './media.mjs'

/** 自动转存过的链接记多久：这段时间里主人说「这个」，指的就是它。 */
const RECENT_MS = 30 * 60 * 1000
/** 同一条链接刚发过就不重复发（链接和「你看看这个」并成一条时，模型容易再调一次工具）。 */
export const DEDUPE_MS = 2 * 60 * 1000
/** 主人明说要再发一遍时，上面的去重让路。 */
export const RESEND_RE = /再发|重发|重新发|再来一遍|再发一次|再发一遍/

function chatFromId(chatId) {
  const id = String(chatId || '').trim()
  if (id.startsWith('group:')) return { chatId: id, kind: 'group', groupId: id.slice(6), userId: '' }
  if (id.startsWith('private:')) return { chatId: id, kind: 'private', userId: id.slice(8), groupId: '' }
  return null
}

function platformNameOf(platform) {
  return platform === 'bilibili' ? 'B站' : '抖音'
}

/** 创建抖音转存业务动作集。 */
export function createDouyinActions({ api, settings, resolver, history: givenHistory, fetchImpl = fetch }) {
  const history = givenHistory || createHistoryStore({ api })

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

  // 群里的「最近一条链接」按「群 + 发信人」记：同一个人先发链接、再 @ 它说下载才算数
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
  const clearGroupLink = (msg) => {
    groupRecent.delete(groupKey(msg))
  }

  /** 带短时缓存的统一解析（同一个链接 5 分钟内查评论 / 转写 / 试看不重复拉页）。 */
  const resolvePost = async (text) => {
    const link = pickLink(text)
    if (!link) throw new Error('这段话里没有抖音 / B站链接')
    const cached = history.getCached(link)
    if (cached) return { post: cached, link }
    const res = await resolver.resolve(text)
    if (res?.post) {
      history.setCached(link, res.post)
      if (res.post.url && res.post.url !== link) history.setCached(res.post.url, res.post)
    }
    return { post: res.post, link: res.link || link }
  }

  const sendSpecialCard = async (chat, post, link, { recordHistory = true } = {}) => {
    const name = platformNameOf(post.platform)
    const label = post.kind === 'live' ? '直播间' : '作者主页'
    const meta = formatPostMeta(post)
    const noteLine = Array.isArray(post.notes) && post.notes.length ? post.notes.join('；') : ''
    const tip = post.kind === 'profile' ? '（这是主页链接，要转存具体作品请点进单条作品复制链接）' : ''
    const lines = [
      `【${name}${label}】${oneLine(post.title, 80)}`,
      meta,
      noteLine || tip,
      post.url || link,
    ].filter(Boolean)

    if (post.cover && typeof api.sendImage === 'function') {
      await api.sendImage(chat.chatId, post.cover).catch(() => {})
    }
    await api.sendText(chat.chatId, lines.join('\n'))
    const summary = `${name}${label}：${oneLine(post.title, 40)}${meta ? `（${oneLine(meta, 40)}）` : ''}`
    if (recordHistory) {
      history.record({
        action: 'save',
        platform: post.platform,
        kind: post.kind,
        contentId: post.contentId,
        url: link,
        title: oneLine(post.title, 60),
        author: oneLine(post.author?.name, 30),
        cover: post.cover,
        durationMs: 0,
        chatId: chat.chatId,
        ok: true,
        summary,
      })
    }
    return {
      ok: true,
      link,
      title: oneLine(post.title, 60),
      platform: String(post.platform || ''),
      kind: String(post.kind || ''),
      message: summary,
    }
  }

  const saveNow = async (chat, text, { recordHistory = true } = {}) => {
    const { post: data, link } = await resolvePost(text)
    if (!data || !data.kind) {
      return { ok: false, message: '没解析出这个作品' }
    }
    if (data.kind === 'live' || data.kind === 'profile') {
      return await sendSpecialCard(chat, data, link, { recordHistory })
    }
    const out = await deliver(api, chat, data, settings(), { fetchImpl })
    if (out.ok && recordHistory) {
      remember(chat.chatId, data, link)
      history.bumpSaved()
      history.record({
        action: 'save',
        platform: data.platform,
        kind: data.kind,
        contentId: data.contentId,
        url: link,
        title: oneLine(data.title, 60),
        author: oneLine(data.author?.name, 30),
        cover: data.cover,
        durationMs: Number(data.durationMs) || 0,
        chatId: chat.chatId,
        ok: true,
        summary: out.message,
      })
    }
    return { ...out, link, title: oneLine(data.title, 60), platform: String(data.platform || ''), kind: String(data.kind || '') }
  }

  /**
   * 刚自动转存过的同一条链接，模型再调 douyin_save 就别重发了。
   */
  const alreadySent = (chat, text) => {
    const prev = recentOf(chat.chatId)
    if (!prev || prev.link !== pickLink(text)) return null
    if (Date.now() - prev.at >= DEDUPE_MS || RESEND_RE.test(String(text || ''))) return null
    return { ok: true, message: `刚才已经发过《${prev.title || '这条'}》了，没重复发`, link: prev.link, title: prev.title, platform: prev.platform, kind: prev.kind }
  }

  /** 转存视频 / 图集或识别直播 / 主页。 */
  const save = async (chat, text, opts = {}) => {
    if (!pickLink(text)) return { ok: false, message: '这段话里没有抖音 / B站链接' }
    try {
      return await saveNow(chat, text, opts)
    } catch (error) {
      return { ok: false, message: error.message }
    }
  }

  /** 提取原声 / BGM。 */
  const bgm = async (chat, text) => {
    if (!pickLink(text)) return { ok: false, message: '这段话里没有抖音 / B站链接' }
    try {
      const { post, link } = await resolvePost(text)
      const out = await deliverBgm(api, chat, post, settings(), { fetchImpl })
      if (out.ok) {
        history.record({
          action: 'bgm',
          platform: post.platform,
          kind: post.kind,
          contentId: post.contentId,
          url: link,
          title: oneLine(post.media?.audio?.title || post.title, 60),
          author: oneLine(post.media?.audio?.author || post.author?.name, 30),
          cover: post.cover,
          durationMs: Number(post.media?.audio?.durationMs || post.durationMs) || 0,
          chatId: chat.chatId,
          ok: true,
          summary: out.message,
        })
      }
      return { ...out, link, title: oneLine(post.title, 60), platform: String(post.platform || '') }
    } catch (error) {
      return { ok: false, message: error.message }
    }
  }

  const transcriptOf = async (data) => await transcribePost({
    api,
    post: data,
    resolver,
    settings: settings(),
    fetchImpl,
  })

  /** 读文字稿：quiet 时不往聊天发，直接交给模型。 */
  const transcriptNow = async (chat, text, { quiet = false } = {}) => {
    const s = settings()
    const { post: data } = await resolvePost(text)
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
        source: r.source,
      }
    }
    const sent = await deliverTranscript(api, chat, r.body, meta, s)
    return {
      ok: true,
      source: r.source,
      message: `文字稿发过去了${title}（${r.body.length} 字${meta.dur ? '，' + meta.dur : ''}${sent.via === 'file' ? '，全文在 txt 里' : ''}）`,
    }
  }

  const transcript = async (chat, text, opts = {}) => {
    if (!pickLink(text)) return { ok: false, message: '这段话里没有抖音 / B站链接' }
    try {
      return await transcriptNow(chat, text, opts)
    } catch (error) {
      return { ok: false, message: error.message }
    }
  }

  const commentsOf = async (data, count) => {
    const n = Math.max(1, Math.min(30, Number(count) || 10))
    const out = await resolver.comments(data, { count: n })
    if (!out.ok) return { ok: false, riskControl: Boolean(out.riskControl), message: out.message || '评论没取到' }
    const body = formatComments({ data: { items: out.items } }, { max: n, title: String(data.title || '') })
    if (!body) return { ok: false, message: '这条还没人评论' }
    return { ok: true, body, count: (out.items || []).length }
  }

  const commentsNow = async (chat, text, { quiet = false } = {}) => {
    const s = settings()
    const { post: data } = await resolvePost(text)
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
   * 一次把这条东西看清楚：富元数据 / 时长 / 文字稿 / 热评，图集还能真看图。
   */
  const lookNow = async (chat, text, { comments: wantComments = 0, transcript: wantTranscript = true, images: wantImages = LOOK_IMAGES } = {}) => {
    const s = settings()
    const { post: data, link } = await resolvePost(text)
    const kind = String(data.kind || '')
    const media = data.media || {}
    const album = kind === 'image_album' || (Array.isArray(media.images) && media.images.length)
    const dur = mmss(Number(data.durationMs) || 0)
    const name = platformNameOf(data.platform)
    const kindLabel = kind === 'live' ? '直播间' : kind === 'profile' ? '作者主页' : album ? '图集' : '视频'
    const head = [
      data.title ? `《${oneLine(data.title, 60)}》` : '（没有标题）',
      `${name}${kindLabel}${dur ? '，' + dur : ''}`,
    ].join('\n')
    const parts = [head]
    const metaLine = formatPostMeta(data)
    if (metaLine) parts.push(metaLine)

    const out = { ok: true, title: oneLine(data.title, 60), platform: String(data.platform || ''), kind, link }

    if (kind === 'live' || kind === 'profile') {
      if (Array.isArray(data.notes) && data.notes.length) parts.push(data.notes.join('；'))
      out.message = parts.join('\n\n')
      return out
    }

    if (album) out.images = []
    let trouble = ''

    if (album) {
      const total = (media.images || []).length
      if ((await canSee(api, chat)) !== true) {
        trouble = '你现在的模型看不了图'
        parts.push(`图集共 ${total} 张（你现在的模型看不了图，只能看到标题）`)
      } else {
        const cap = Math.max(1, Math.min(HARD_MAX_IMAGES, Number(wantImages) || LOOK_IMAGES))
        const bufs = await albumImages(api, data, cap, { fetchImpl })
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
   * 面板试看：返回富元数据、封面/图集缩略图、BGM 信息、文字稿、热评（只读不发 QQ）。
   */
  const preview = async (text, { comments: wantComments = 0, transcript: wantTranscript = true, images: wantImages = LOOK_IMAGES } = {}) => {
    const s = settings()
    const { post: data, link } = await resolvePost(text)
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
      author: data.author?.name || '',
      stats: data.stats || {},
      tags: Array.isArray(data.tags) ? data.tags.slice(0, 8) : [],
      metaLine: formatPostMeta(data),
      audio: media.audio ? { title: media.audio.title || '', author: media.audio.author || '', dur: mmss(media.audio.durationMs || 0) } : null,
      live: data.live || null,
      profile: data.profile || null,
      parts: Array.isArray(data.parts) && data.parts.length > 1 ? { current: data.partIndex || 1, total: data.parts.length, title: data.partTitle || '' } : null,
      notes: Array.isArray(data.notes) ? [...data.notes] : [],
    }

    if (kind === 'live' || kind === 'profile') {
      const thumb = await fetchCoverThumb(api, data, s, { fetchImpl })
      if (thumb) out.thumbs = [thumb]
      return out
    }

    if (album) {
      out.imageTotal = (media.images || []).length
      const cap = Math.max(1, Math.min(HARD_MAX_IMAGES, Number(wantImages) || LOOK_IMAGES))
      const bufs = await albumImages(api, data, cap, { fetchImpl })
      out.thumbs = []
      for (const buf of bufs) {
        const url = await thumbOf(api, buf, s)
        if (url) out.thumbs.push(url)
      }
      if (!out.thumbs.length) out.notes.push('图一张都没取到')
    } else {
      const coverThumb = await fetchCoverThumb(api, data, s, { fetchImpl })
      if (coverThumb) out.thumbs = [coverThumb]
      if (wantTranscript !== false) {
        const r = await transcriptOf(data)
        if (r.ok) {
          const cut = cutText(r.body, LOOK_CHARS)
          out.transcript = cut.text
          out.transcriptTotal = r.body.length
          out.transcriptMore = cut.more
          out.transcriptDur = r.dur || out.dur
          out.transcriptSource = r.source || ''
        } else out.notes.push(r.message)
      }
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

  /** 面板环境自检卡。 */
  const status = () => {
    const s = settings() || {}
    const ffmpeg = detectFfmpeg(s.ffmpeg, api)
    const vu = understandStatus(api)
    return {
      ok: true,
      parser: 'builtin-js',
      ffmpeg: { available: Boolean(ffmpeg), path: ffmpeg || '' },
      videoUnderstand: vu,
      cookies: {
        douyin: Boolean(String(s.douyinCookie || '').trim()),
        bilibili: Boolean(String(s.biliCookie || '').trim()),
      },
      todaySaved: history.savedToday(),
      historyCount: history.list().length,
    }
  }

  const historyList = (limit = 50) => history.list(limit)

  const resend = async (idOrUrl, targetChatId) => {
    const raw = String(idOrUrl || '').trim()
    const item = history.get(raw)
    const link = item?.url || pickLink(raw)
    if (!link) return { ok: false, message: '没找到要重发的历史记录或链接' }
    const ownerQQ = String(api.config()?.ownerQQ || '').trim()
    const resolvedChatId = String(targetChatId || item?.chatId || (ownerQQ ? `private:${ownerQQ}` : '')).trim()
    const chat = chatFromId(resolvedChatId)
    if (!chat) return { ok: false, message: '缺少有效的目标聊天（请先在设置里配置主人 QQ 或指定聊天）' }
    if (item?.action === 'bgm') return await bgm(chat, link)
    return await save(chat, link)
  }

  const stats = async () => ({
    todaySaved: history.savedToday(),
    queue: null,
    queueAt: null,
  })

  return {
    recentOf,
    alreadySent,
    rememberGroupLink,
    groupLinkOf,
    clearGroupLink,
    save,
    bgm,
    transcript,
    comments,
    look,
    preview,
    previewNow: preview,
    status,
    historyList,
    resend,
    stats,
  }
}
