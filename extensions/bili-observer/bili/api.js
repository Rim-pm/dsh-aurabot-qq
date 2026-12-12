const __lib = globalThis.aurabot.lib // 插件内部源码（复制出来后靠它找到插件里的文件）
// B 站网页端接口：搜视频、看视频信息 / 字幕 / 评论 / 弹幕、读推荐流，点赞和收藏。
// 登录靠用户在面板里填的 Cookie（SESSDATA、bili_jct）；部分接口要 WBI 签名，buvid3 没有就自己申请一个。
// 登录凭证由配置提供，接口不刷新或保存账号。
//
// 写闸门：账号对外只有「点赞」和「收藏」两种私有写入。observer 下其余写方法（评论、改资料、弹幕）
// 直接返回 { ok: false, blocked: 'observer' }，一个网络请求都不发——策略不依赖面板有没有点错。

import { inflateRawSync, inflateSync } from 'node:zlib'
const { cleanOutboundText } = __lib('chat/reply.js')
const { UA, parseCookie, wbiSign, findVideoId, createBiliApi: createReadonlyBiliApi } = __lib('modules/video-understand/bili.js')

export { UA, parseCookie, wbiSign, findVideoId }

const stripHtml = (s) => String(s || '').replace(/<[^>]+>/g, '').replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#39;/g, "'")

// 动态的类型码 → 订阅里用的短名。认不出的当纯文字。
const DYNAMIC_KIND = {
  DYNAMIC_TYPE_DRAW: 'draw',
  DYNAMIC_TYPE_WORD: 'word',
  DYNAMIC_TYPE_AV: 'video',
  DYNAMIC_TYPE_PGC: 'video',
  DYNAMIC_TYPE_UGC_SEASON: 'video',
  DYNAMIC_TYPE_ARTICLE: 'article',
  DYNAMIC_TYPE_FORWARD: 'forward',
  DYNAMIC_TYPE_LIVE: 'live',
  DYNAMIC_TYPE_LIVE_RCMD: 'live',
}

/**
 * 一条动态 → 订阅推送要用的样子。动态 JSON 的字段散在 modules 里好几层，这里一次摊平。
 * 拿不到就留空，别抛：一条动态结构怪不该让整轮订阅挂掉。
 */
export function parseDynamic(it = {}) {
  const m = it.modules || {}
  const author = m.module_author || {}
  const dyn = m.module_dynamic || {}
  const major = dyn.major || {}
  const opus = major.opus || {}
  const draw = major.draw || {}
  const archive = major.archive || {}
  const article = major.article || {}
  const live = major.live || {}
  const additional = dyn.additional || {}
  const id = String(it.id_str || '')
  const bvid = archive.bvid || ''
  const kind = DYNAMIC_KIND[it.type] || 'word'
  const text = stripHtml(dyn.desc?.text || opus.summary?.text || '').trim()
  return {
    id,
    kind,
    text,
    author: author.name || '',
    mid: String(author.mid || ''),
    pubTs: (Number(author.pub_ts) || 0) * 1000,
    title: stripHtml(archive.title || article.title || '').trim(),
    // opus 是新版图文，draw 是老版图片动态，两种都收
    images: [...(opus.pics || []).map((p) => p && p.url), ...(draw.items || []).map((p) => p && p.src)].filter((u) => typeof u === 'string' && u),
    bvid,
    live: kind === 'live' ? { title: stripHtml(live.title || '').trim(), status: Number(live.live_state) || 0 } : null,
    forward: kind === 'forward',
    lottery: additional.type === 'ADDITIONAL_TYPE_UPOWER_LOTTERY' || /抽奖/.test(text),
    url: bvid ? `https://www.bilibili.com/video/${bvid}` : id ? `https://www.bilibili.com/opus/${id}` : '',
  }
}

const FACE_MAX = 2 * 1024 * 1024

/** 有的图床（含 QQ multimedia.nt.qq.com）Content-Type 会给 application/octet-stream，按文件头认一下。 */
export function sniffImageType(buf) {
  const b = buf instanceof Uint8Array ? buf : new Uint8Array(buf || [])
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png'
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg'
  if (b.length >= 6 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) return 'image/gif'
  if (b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'image/webp'
  return ''
}

/** 写操作分类：observer 下只有 like / fav 放行，其余一律在发请求前拒绝。 */
export const WRITE_KINDS = ['comment', 'danmaku', 'profile', 'like', 'fav']

/** 解压弹幕 XML：B 站不同 CDN 会给 deflate raw / zlib / 明文三种，三种都试。 */
export function inflateDanmaku(buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || [])
  for (const fn of [inflateRawSync, inflateSync]) {
    try { return fn(b).toString('utf8') } catch (error) {}
  }
  return b.toString('utf8')
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }

/** 弹幕文本里的 HTML 实体：命名实体和 &#123; / &#x1F600; 都还原。 */
export function decodeEntities(s) {
  return String(s || '').replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (m, code) => {
    if (code[0] === '#') {
      const n = code[1] === 'x' || code[1] === 'X' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10)
      return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m
    }
    return Object.hasOwn(ENTITIES, code) ? ENTITIES[code] : m
  })
}

/** 弹幕 XML → 原始文本数组。返回 HTML 错误页时没有 <d>，自然是空数组。 */
export function parseDanmakuXml(buf) {
  const xml = inflateDanmaku(buf)
  return [...xml.matchAll(/<d p="[^"]*">([^<]*)<\/d>/g)].map((m) => decodeEntities(m[1]).trim())
}

/**
 * 从一堆弹幕里挑几条给人看：去掉太短 / 太长 / 纯数字 / 纯符号 / 重复的，
 * 再按时间顺序均匀采样（不是取最新 30 条，避免全是「打卡」）。
 */
export function pickDanmaku(list, limit = 30) {
  const out = []
  const seen = new Set()
  for (const raw of list || []) {
    const t = String(raw ?? '').replace(/\s+/g, ' ').trim()
    if (!t) continue
    const len = [...t].length
    if (len < 2 || len > 30) continue
    if (!/[\p{L}\p{N}]/u.test(t)) continue // 纯符号
    if (/^[\d\s.。,，:：;；%+\-—=~～!！?？]+$/.test(t)) continue // 纯数字 / 纯符号
    if (seen.has(t)) continue
    seen.add(t)
    out.push(t)
  }
  const n = Math.max(1, Math.round(Number(limit) || 30))
  if (out.length <= n) return out
  const step = out.length / n
  return Array.from({ length: n }, (_, i) => out[Math.floor(i * step)])
}

export function createBiliApi({ getCookie, log, fetchImpl = fetch, allowWrite = () => true }) {
  // 只读接口与 WBI / buvid 缓存复用 core 模块，保持单份实现且零写能力侵入核心。
  const ro = createReadonlyBiliApi({ getCookie, log, fetchImpl })
  const { cookieHeader, ensureBuvid, nav, signed, view, playurl, subtitle, resolveShort } = ro

  /** 写闸门：null = 放行；否则返回拒绝结果，调用方直接返回它，一个请求都不发。 */
  const deny = (kind) => (!allowWrite(kind) ? { ok: false, blocked: 'observer', kind } : null)

  async function req(url, { method = 'GET', form, multipart, timeoutMs = 20000, signal, envelope = false } = {}) {
    const headers = { 'user-agent': UA, referer: 'https://www.bilibili.com/', origin: 'https://www.bilibili.com', cookie: cookieHeader() }
    let body
    if (multipart) {
      body = multipart // FormData：content-type 带 boundary 由 fetch 自己填
    } else if (form) {
      headers['content-type'] = 'application/x-www-form-urlencoded'
      body = new URLSearchParams(form).toString()
    }
    const timeout = AbortSignal.timeout(timeoutMs)
    const r = await fetchImpl(url, { method, headers, body, signal: signal ? AbortSignal.any([signal, timeout]) : timeout })
    const j = await r.json().catch(() => ({ code: r.status, message: 'HTTP ' + r.status }))
    if (envelope) return j
    if (j.code !== 0) {
      const e = new Error(`B 站返回 ${j.code}${j.message ? '：' + j.message : ''}`)
      e.code = j.code
      throw e
    }
    return j.data
  }

  /** 搜视频：[{bvid, aid, title, author, play, pubdate, duration, desc}] */
  async function search(keyword, { page = 1 } = {}) {
    await ensureBuvid()
    const d = await req(await signed('https://api.bilibili.com/x/web-interface/wbi/search/type', { search_type: 'video', keyword, page }))
    return (d.result || []).map((v) => ({
      bvid: v.bvid, aid: v.aid, title: stripHtml(v.title), author: v.author, play: Number(v.play) || 0, pubdate: (v.pubdate || 0) * 1000, duration: v.duration, desc: stripHtml(v.description).slice(0, 200),
    }))
  }

  /** 热门视频。 */
  async function popular({ ps = 20 } = {}) {
    await ensureBuvid()
    const d = await req(`https://api.bilibili.com/x/web-interface/popular?ps=${ps}&pn=1`)
    return (d.list || []).map((v) => ({ bvid: v.bvid, aid: v.aid, title: v.title, author: v.owner?.name, play: v.stat?.view || 0, pubdate: (v.pubdate || 0) * 1000, desc: String(v.desc || '').slice(0, 200) }))
  }

  /** 首页推荐流（按账号画像）。没登录也能返回，但内容偏泛；只认 goto=av 的普通视频。 */
  async function recommend({ ps = 30 } = {}) {
    await ensureBuvid()
    const d = await req(await signed('https://api.bilibili.com/x/web-interface/wbi/index/top/feed/rcmd', {
      web_location: 1430654, y_num: 5, fresh_type: 4, feed_version: 'V8',
      fresh_idx: 1, fresh_idx_1h: 1, brush: 0, homepage_ver: 1, ps,
    }))
    return (d.item || [])
      .filter((v) => v.goto === 'av' && v.bvid)
      .map((v) => ({
        bvid: v.bvid, aid: v.id,
        title: stripHtml(v.title), author: v.owner?.name,
        play: v.stat?.view || 0, pubdate: (v.pubdate || 0) * 1000,
        duration: v.duration, desc: stripHtml(v.desc || '').slice(0, 200),
      }))
  }

  /** 热门评论：[{rpid, name, mid, text, like, replies}] */
  async function comments(aid, { limit = 12 } = {}) {
    const d = await req(await signed('https://api.bilibili.com/x/v2/reply/wbi/main', { type: 1, oid: aid, mode: 3, plat: 1, web_location: 1315875 }))
    return (d.replies || []).slice(0, limit).map((r) => ({ rpid: r.rpid, name: r.member?.uname, mid: r.mid, text: String(r.content?.message || '').slice(0, 200), like: r.like, replies: r.rcount || 0 }))
  }

  /**
   * 读一个 cid 的弹幕（前 limit 条，按时间均匀采样）。只读接口，失败返回 []，不抛：
   * 弹幕挂了不该让整轮刷视频失败。
   */
  async function danmakuText(cid, { limit = 30 } = {}) {
    if (!cid) return []
    try {
      const r = await fetchImpl(`https://api.bilibili.com/x/v1/dm/list.so?oid=${encodeURIComponent(cid)}`, {
        headers: { 'user-agent': UA, referer: 'https://www.bilibili.com/' },
        signal: AbortSignal.timeout(15000),
      })
      if (r.ok === false) return []
      const buf = Buffer.from(await r.arrayBuffer())
      return pickDanmaku(parseDanmakuXml(buf), limit)
    } catch (error) {
      log?.debug?.('读弹幕失败：', error.message)
      return []
    }
  }

  /** 按昵称精确找用户，找不到返回 0。 */
  async function findUser(name) {
    await ensureBuvid()
    const d = await req(await signed('https://api.bilibili.com/x/web-interface/wbi/search/type', { search_type: 'bili_user', keyword: name }))
    return (d.result || []).find((u) => stripHtml(u.uname) === name)?.mid || 0
  }

  /** 把文字里的 @昵称 换成接口要的 { 昵称: mid }；光写文字 B 站不算 @。查不到的留作普通文字。 */
  async function resolveAts(message) {
    const names = [...new Set([...message.matchAll(/@([^\s@:：,，。!！?？]+)/g)].map((m) => m[1]))]
    const map = {}
    for (const name of names) {
      try {
        const mid = await findUser(name)
        if (mid) map[name] = mid
      } catch (error) { log?.debug?.(`查 B 站用户「${name}」失败：`, error.message) }
    }
    return { map, missed: names.filter((n) => !map[n]) }
  }

  /** 发评论；root/parent 不传就是一级评论。要登录。observer 下恒拒绝。 */
  async function postComment(aid, rawMessage, { root, parent } = {}) {
    const blocked = deny('comment')
    if (blocked) return blocked
    const message = cleanOutboundText(rawMessage, { warn: (message) => log?.warn?.(`B 站评论：${message}`) }).replace(/＠/g, '@')
    if (!message.trim()) return { silent: true, rpid: '', at: [], missed: [] }
    const csrf = parseCookie(getCookie()).bili_jct
    if (!csrf) throw new Error('没登录 B 站（Cookie 里要有 bili_jct）')
    const { map, missed } = await resolveAts(message)
    const at = Object.keys(map)
    const d = await req('https://api.bilibili.com/x/v2/reply/add', { method: 'POST', form: { type: 1, oid: aid, message, plat: 1, csrf, ...(root ? { root, parent: parent || root } : {}), ...(at.length ? { at_name_to_mid: JSON.stringify(map) } : {}) } })
    return { rpid: d.rpid, at, missed }
  }

  /** 点赞视频。要登录。observer 下放行（kind = like）。 */
  async function likeVideo(aid) {
    const blocked = deny('like')
    if (blocked) return blocked
    const csrf = parseCookie(getCookie()).bili_jct
    if (!csrf) throw new Error('没登录 B 站')
    await req('https://api.bilibili.com/x/web-interface/archive/like', { method: 'POST', form: { aid, like: 1, csrf } })
    return { ok: true }
  }

  /** 收藏夹列表：[{id, title, count}]。面板下拉用。没登录读不到。 */
  async function favFolders() {
    const { mid } = await nav()
    if (!mid) throw new Error('没登录 B 站，读不到收藏夹')
    const d = await req(`https://api.bilibili.com/x/v3/fav/folder/created/list-all?up_mid=${encodeURIComponent(String(mid))}`)
    return (d.list || []).map((f) => ({ id: f.id, title: f.title, count: f.media_count }))
  }

  /** 收藏一个视频到指定收藏夹。要 bili_jct。observer 下放行（kind = fav）。 */
  async function favVideo(aid, folderId) {
    const blocked = deny('fav')
    if (blocked) return blocked
    const csrf = parseCookie(getCookie()).bili_jct
    if (!csrf) throw new Error('没登录 B 站（Cookie 里要有 bili_jct）')
    await req('https://api.bilibili.com/x/v3/fav/resource/deal', {
      method: 'POST',
      form: { rid: aid, type: 2, add_media_ids: folderId, csrf },
    })
    return { ok: true }
  }

  /** 改自己的个性签名（B 站上限 70 字）。要登录。observer 下恒拒绝。 */
  async function setSign(sign) {
    const blocked = deny('profile')
    if (blocked) return blocked
    sign = cleanOutboundText(sign, { warn: (message) => log?.warn?.(`B 站签名：${message}`) })
    if (!sign.trim()) return
    const csrf = parseCookie(getCookie()).bili_jct
    if (!csrf) throw new Error('没登录 B 站（Cookie 里要有 bili_jct）')
    await req('https://api.bilibili.com/x/member/web/sign/update', { method: 'POST', form: { user_sign: sign, csrf } })
  }

  /**
   * 换头像：image 可以是图片地址，也可以是图片 Buffer（比如生图 / 别人发来的图）。
   * 地址先下载（限 2MB，只认图片），Buffer 直接按文件头判类型。observer 下拒绝。
   */
  async function setFace(image) {
    const blocked = deny('profile')
    if (blocked) return blocked

    const csrf = parseCookie(getCookie()).bili_jct
    if (!csrf) throw new Error('没登录 B 站（Cookie 里要有 bili_jct）')
    let buf
    let type = ''
    if (Buffer.isBuffer(image)) {
      buf = image
      if (!buf.length) throw new Error('图片是空的')
      if (buf.length > FACE_MAX) throw new Error('图片超过 2MB，B 站不收')
      type = sniffImageType(buf)
      if (!type) throw new Error('这不是图片')
    } else {
      const r = await fetchImpl(image, { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(20000) })
      if (r.ok === false || (typeof r.status === 'number' && (r.status < 200 || r.status >= 300))) throw new Error('图片下载失败：HTTP ' + r.status)
      type = String(r.headers?.get?.('content-type') || '').split(';')[0].trim()
      buf = Buffer.from(await r.arrayBuffer())
      if (!buf.length) throw new Error('图片是空的')
      if (buf.length > FACE_MAX) throw new Error('图片超过 2MB，B 站不收')
      if (!/^image\//i.test(type)) type = sniffImageType(buf)
      if (!type) throw new Error('这个网址不是图片')
    }
    const fd = new FormData()
    fd.append('dopost', 'save')
    fd.append('DisplayRank', '10000')
    fd.append('face', new Blob([buf], { type }), 'face.' + (type.split('/')[1] || 'jpg').replace(/[^a-z0-9]/gi, ''))
    await req(`https://api.bilibili.com/x/member/web/face/update?csrf=${encodeURIComponent(csrf)}`, { method: 'POST', multipart: fd, timeoutMs: 30000 })
  }

  /** 别人回复她的消息：[{id, time, name, mid, text, myText, oid, root, parent, title, uri}] */
  async function replyFeed() {
    const d = await req('https://api.bilibili.com/x/msgfeed/reply?platform=web&build=0&mobi_app=web')
    return (d.items || []).map((x) => ({
      id: String(x.id), time: (x.reply_time || 0) * 1000, name: x.user?.nickname, mid: x.user?.mid,
      text: String(x.item?.source_content || '').slice(0, 300), myText: String(x.item?.target_reply_content || x.item?.root_reply_content || '').slice(0, 300),
      oid: x.item?.subject_id, root: x.item?.root_id || x.item?.source_id, parent: x.item?.source_id, title: x.item?.title || '', uri: x.item?.uri || '', type: x.item?.business_id,
    }))
  }

  /**
   * 某个 UP 主的动态列表（网页端 feed/space）。游客身份（只有 buvid3）也能读，
   * 但 B 站会随机给空列表或 -352，所以这里只如实返回，是不是「真的没发」交给上面判断。
   */
  async function dynamicFeed(hostMid, { offset = '' } = {}) {
    await ensureBuvid()
    const d = await req(await signed('https://api.bilibili.com/x/polymer/web-dynamic/v1/feed/space', {
      host_mid: String(hostMid),
      offset,
      timezone_offset: -480,
      // 网页端现在带的就是这几个；少一个就容易只回老格式或者直接空
      features: 'itemOpusStyle,listOnlyfans,opusBigCover,onlyfansVote',
    }))
    return (d.items || []).map(parseDynamic)
  }

  /** UP 主名片（订阅列表里显示是谁）。没登录也能查。 */
  async function card(mid) {
    const d = await req(`https://api.bilibili.com/x/web-interface/card?mid=${encodeURIComponent(String(mid))}`)
    return { mid: String(d.card?.mid || mid), name: String(d.card?.name || ''), face: String(d.card?.face || '') }
  }

  /** 按名字搜 UP 主（订阅时懒得找 UID 用）。搜不到返回空数组。 */
  async function searchUser(keyword, { limit = 5 } = {}) {
    await ensureBuvid()
    const d = await req(await signed('https://api.bilibili.com/x/web-interface/wbi/search/type', { search_type: 'bili_user', keyword: String(keyword), page: 1 }))
    return (d.result || []).slice(0, limit).map((u) => ({
      mid: String(u.mid), name: stripHtml(u.uname), fans: Number(u.fans) || 0, sign: stripHtml(u.usign || '').slice(0, 60),
    }))
  }

  /** 一条动态的作者（手里只有动态链接时反查 UP 主）。 */
  async function dynamicAuthor(dynId) {
    await ensureBuvid()
    const d = await req(await signed('https://api.bilibili.com/x/polymer/web-dynamic/v1/detail', {
      id: String(dynId), features: 'itemOpusStyle,opusBigCover',
    }))
    const a = d.item?.modules?.module_author || {}
    if (!a.mid) throw new Error('这条动态里没读到作者')
    return { mid: String(a.mid), name: String(a.name || '') }
  }

  // 发弹幕的接口（x/v2/dm/post）连同分P / 番剧元数据一起删掉了：观察者不产生任何公开内容。
  // 闸门里仍然留着 danmaku 这个分类，以后谁再写弹幕写入必须先过 deny('danmaku')。

  return { nav, search, popular, recommend, view, playurl, subtitle, comments, danmakuText, favFolders, favVideo, postComment, likeVideo, setSign, setFace, replyFeed, dynamicFeed, card, searchUser, dynamicAuthor, resolveShort }
}
