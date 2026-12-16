// 纯观察者 B 站网页端客户端：只看只记（读接口 + 点赞 + 收藏），彻底去除评论、弹幕发送、改资料等公开写入接口。
// 登录态由外部 getCookie 提供；部分接口需 WBI 签名，无 buvid3 时按需申请。

import { createHash } from 'node:crypto'
import { inflateRawSync, inflateSync } from 'node:zlib'
import { parseCookie } from './util.mjs'

export const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36'
export { parseCookie }

const MIXIN = [46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52]

const stripHtml = (s) => String(s || '')
  .replace(/<[^>]+>/g, '')
  .replace(/&quot;/g, '"')
  .replace(/&amp;/g, '&')
  .replace(/&lt;/g, '<')
  .replace(/&gt;/g, '>')
  .replace(/&#39;/g, "'")

/** WBI 签名：按 mixin 表从两段 key 取 32 位，参数排序后拼接取 md5。 */
export function wbiSign(params, imgKey, subKey, now = Date.now()) {
  const raw = imgKey + subKey
  const mixin = MIXIN.map((i) => raw[i]).join('').slice(0, 32)
  const p = { ...params, wts: Math.round(now / 1000) }
  const query = Object.keys(p)
    .sort()
    .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(String(p[k]).replace(/[!'()*]/g, ''))}`)
    .join('&')
  return query + '&w_rid=' + createHash('md5').update(query + mixin).digest('hex')
}

/** 从链接或文字里认出视频号：BV 号、av 号、b23.tv 短链。 */
export function findVideoId(text) {
  const s = String(text || '')
  const bv = s.match(/\b(BV[0-9A-Za-z]{10})\b/)
  if (bv) return { bvid: bv[1] }
  const av = s.match(/\bav(\d{3,})\b/i)
  if (av) return { aid: av[1] }
  const short = s.match(/https?:\/\/b23\.tv\/[0-9A-Za-z]+/)
  if (short) return { short: short[0] }
  return null
}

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

/** 一条动态 → 订阅推送要用的扁平结构。 */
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
    title: stripHtml(archive.title || article.title || opus.title || '').trim(),
    images: [...new Set([...(opus.pics || []).map((p) => p && p.url), ...(draw.items || []).map((p) => p && p.src)].filter((u) => typeof u === 'string' && u))],
    bvid,
    live: kind === 'live' ? { title: stripHtml(live.title || '').trim(), status: Number(live.live_state) || 0 } : null,
    forward: kind === 'forward',
    lottery: additional.type === 'ADDITIONAL_TYPE_UPOWER_LOTTERY' || /抽奖/.test(text),
    hasMore: Boolean(opus.summary?.has_more),
    url: bvid ? `https://www.bilibili.com/video/${bvid}` : id ? `https://www.bilibili.com/opus/${id}` : '',
  }
}

function opusNodesText(nodes) {
  return (nodes || []).map((n) => n?.word?.words || n?.rich?.text || n?.rich?.orig_text || '').join('')
}

/** 专栏 / 图文详情（opus/detail）→ 完整标题、正文与图片列表。 */
export function parseOpusDetail(data = {}) {
  const mods = data?.item?.modules || []
  let title = ''
  const texts = []
  const images = []
  for (const m of mods) {
    if (m.module_type === 'MODULE_TYPE_TITLE') {
      title = stripHtml(m.module_title?.text || '').trim()
      continue
    }
    if (m.module_type === 'MODULE_TYPE_TOP') {
      for (const p of m.module_top?.display?.album?.pics || []) {
        if (typeof p?.url === 'string' && p.url) images.push(p.url)
      }
      continue
    }
    if (m.module_type !== 'MODULE_TYPE_CONTENT') continue
    for (const p of m.module_content?.paragraphs || []) {
      if (p.para_type === 2 && p.pic?.pics) {
        for (const pic of p.pic.pics) {
          if (typeof pic?.url === 'string' && pic.url) images.push(pic.url)
        }
        continue
      }
      const line = opusNodesText(p.text?.nodes || p.heading?.nodes || p.blockquote?.nodes)
      if (line) texts.push(stripHtml(line).trim())
      if (p.list?.items) {
        for (const item of p.list.items) {
          const li = opusNodesText(item?.nodes)
          if (li) texts.push(stripHtml(li).trim())
        }
      }
    }
  }
  const text = texts.join('\n').replace(/\n{3,}/g, '\n\n').trim()
  return { title, text, images: [...new Set(images)] }
}

/** 解压弹幕 XML：兼容 deflate raw / zlib / 明文。 */
export function inflateDanmaku(buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || [])
  for (const fn of [inflateRawSync, inflateSync]) {
    try { return fn(b).toString('utf8') } catch {}
  }
  return b.toString('utf8')
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }

/** 弹幕文本里的 HTML 实体还原。 */
export function decodeEntities(s) {
  return String(s || '').replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (m, code) => {
    if (code[0] === '#') {
      const n = code[1] === 'x' || code[1] === 'X' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10)
      return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m
    }
    return Object.hasOwn(ENTITIES, code) ? ENTITIES[code] : m
  })
}

/** 弹幕 XML → 原始文本数组。 */
export function parseDanmakuXml(buf) {
  const xml = inflateDanmaku(buf)
  return [...xml.matchAll(/<d p="[^"]*">([^<]*)<\/d>/g)].map((m) => decodeEntities(m[1]).trim())
}

/** 筛选并按时间均匀采样弹幕（避免全是「打卡」或纯符号）。 */
export function pickDanmaku(list, limit = 30) {
  const out = []
  const seen = new Set()
  for (const raw of list || []) {
    const t = String(raw ?? '').replace(/\s+/g, ' ').trim()
    if (!t) continue
    const len = [...t].length
    if (len < 2 || len > 30) continue
    if (!/[\p{L}\p{N}]/u.test(t)) continue
    if (/^[\d\s.。,，:：;；%+\-—=~～!！?？]+$/.test(t)) continue
    if (seen.has(t)) continue
    seen.add(t)
    out.push(t)
  }
  const n = Math.max(1, Math.round(Number(limit) || 30))
  if (out.length <= n) return out
  const step = out.length / n
  return Array.from({ length: n }, (_, i) => out[Math.floor(i * step)])
}

export function createBiliApi({ getCookie, log, fetchImpl = fetch } = {}) {
  let wbi = null
  let buvid3 = ''
  let buvid4 = ''
  let spiFetched = false
  let dedeUserId = ''
  let dedeSess = ''
  let dedeCheckedSess = ''

  function cookieHeader() {
    const c = parseCookie(typeof getCookie === 'function' ? getCookie() : '')
    if (!c.buvid3 && buvid3) c.buvid3 = buvid3
    if (!c.buvid4 && buvid4) c.buvid4 = buvid4
    // 按当前 SESSDATA 作用域补全 DedeUserID，防止换号时沿用旧账号 mid
    if (!c.DedeUserID && c.SESSDATA && dedeUserId && dedeSess === c.SESSDATA) c.DedeUserID = dedeUserId
    return Object.entries(c).map(([k, v]) => `${k}=${v}`).join('; ')
  }

  async function req(url, { method = 'GET', form, timeoutMs = 20000, signal, headers: extraHeaders } = {}) {
    const headers = {
      'user-agent': UA,
      referer: 'https://www.bilibili.com/',
      origin: 'https://www.bilibili.com',
      ...extraHeaders,
      cookie: extraHeaders?.cookie ?? cookieHeader(),
    }
    let body
    if (form) {
      headers['content-type'] = 'application/x-www-form-urlencoded'
      body = new URLSearchParams(form).toString()
    }
    const timeout = AbortSignal.timeout(timeoutMs)
    const r = await fetchImpl(url, { method, headers, body, signal: signal ? AbortSignal.any([signal, timeout]) : timeout })
    const j = await r.json().catch(() => ({ code: r.status, message: 'HTTP ' + r.status }))
    if (j.code !== 0) {
      const e = new Error(`B 站返回 ${j.code}${j.message ? '：' + j.message : ''}`)
      e.code = j.code
      throw e
    }
    return j.data
  }

  /** 没有 buvid3/buvid4 时申请指纹，避免动态/搜索/推荐接口被风控拦截。 */
  async function ensureBuvid({ force = false } = {}) {
    const c = parseCookie(typeof getCookie === 'function' ? getCookie() : '')
    if (!force && ((c.buvid3 && c.buvid4) || (spiFetched && (buvid3 || c.buvid3)))) return
    try {
      const d = await req('https://api.bilibili.com/x/frontend/finger/spi')
      if (d.b_3) buvid3 = d.b_3
      if (d.b_4) buvid4 = d.b_4
      spiFetched = true
    } catch (error) {
      log?.debug?.('申请 buvid 失败：', error.message)
    }
  }

  /** 登录状态 + WBI 签名 key。 */
  async function nav() {
    const sess = parseCookie(typeof getCookie === 'function' ? getCookie() : '').SESSDATA || ''
    const headers = { 'user-agent': UA, referer: 'https://www.bilibili.com/', cookie: cookieHeader() }
    const r = await fetchImpl('https://api.bilibili.com/x/web-interface/nav', { headers, signal: AbortSignal.timeout(15000) })
    const j = await r.json()
    const d = j.data || {}
    const key = (u) => String(u || '').split('/').pop().split('.')[0]
    if (d.wbi_img) wbi = { img: key(d.wbi_img.img_url), sub: key(d.wbi_img.sub_url), at: Date.now() }
    if (sess) {
      dedeCheckedSess = sess
      if (d.isLogin && d.mid) {
        dedeUserId = String(d.mid)
        dedeSess = sess
      } else if (dedeSess === sess) {
        dedeUserId = ''
      }
    }
    return { isLogin: Boolean(d.isLogin), uname: d.uname || '', mid: d.mid || 0 }
  }

  async function signed(base, params, { forceNav = false } = {}) {
    const c = parseCookie(typeof getCookie === 'function' ? getCookie() : '')
    const needDede = Boolean(c.SESSDATA && !c.DedeUserID && dedeCheckedSess !== c.SESSDATA)
    if (forceNav || !wbi || Date.now() - wbi.at > 6 * 3600_000 || needDede) await nav()
    if (!wbi) throw new Error('拿不到 B 站的签名 key')
    return base + '?' + wbiSign(params, wbi.img, wbi.sub)
  }

  /** 动态接口遇到 412 风控时，刷新指纹与登录态后自动重试一次。 */
  async function signedWith412Retry(base, params, reqOpts) {
    await ensureBuvid()
    try {
      return await req(await signed(base, params), reqOpts)
    } catch (error) {
      if (error?.code !== 412) throw error
      log?.debug?.('B 站返回 412，刷新指纹与签名后重试一次')
      wbi = null
      buvid3 = ''
      buvid4 = ''
      spiFetched = false
      dedeCheckedSess = ''
      await ensureBuvid({ force: true })
      return req(await signed(base, params, { forceNav: true }), reqOpts)
    }
  }

  /** 视频信息。 */
  async function view({ bvid, aid }) {
    await ensureBuvid()
    const d = await req(await signed('https://api.bilibili.com/x/web-interface/wbi/view', bvid ? { bvid } : { aid }))
    return {
      bvid: d.bvid, aid: d.aid, cid: d.cid, title: d.title, desc: String(d.desc || '').slice(0, 600),
      author: d.owner?.name, authorMid: d.owner?.mid,
      play: d.stat?.view || 0, like: d.stat?.like || 0, reply: d.stat?.reply || 0,
      pubdate: (d.pubdate || 0) * 1000, duration: d.duration, tname: d.tname,
    }
  }

  /** DASH / 渐进式音视频流地址。 */
  async function playurl({ bvid, aid, cid, qn = 64 }) {
    await ensureBuvid()
    const d = await req(await signed('https://api.bilibili.com/x/player/wbi/playurl', {
      ...(bvid ? { bvid } : { aid }), cid, qn, fnval: 4048, fnver: 0, fourk: 1,
    }))
    const one = (x) => (x ? { id: x.id, width: x.width, height: x.height, codecs: x.codecs || '', bandwidth: x.bandwidth || 0, baseUrl: x.baseUrl || x.base_url || '' } : null)
    const durl = (d.durl || [])
      .map((x) => ({ order: Number(x.order) || 0, url: x.url || '', length: Number(x.length) || 0, size: Number(x.size) || 0 }))
      .filter((x) => x.url)
    return {
      video: (d.dash?.video || []).map(one).filter((v) => v && v.baseUrl),
      audio: (d.dash?.audio || []).map(one).filter((v) => v && v.baseUrl),
      durl,
    }
  }

  /** 字幕全文（优先中文；AI 字幕需登录）。拿不到返回 ''。 */
  async function subtitle({ bvid, aid, cid }) {
    try {
      const d = await req(await signed('https://api.bilibili.com/x/player/wbi/v2', { ...(bvid ? { bvid } : { aid }), cid }))
      const list = d.subtitle?.subtitles || []
      const pick = list.find((s) => /zh|中文/.test(s.lan + s.lan_doc)) || list[0]
      if (!pick?.subtitle_url) return ''
      const url = pick.subtitle_url.startsWith('//') ? 'https:' + pick.subtitle_url : pick.subtitle_url
      const r = await fetchImpl(url, { headers: { 'user-agent': UA, referer: 'https://www.bilibili.com/' }, signal: AbortSignal.timeout(15000) })
      const j = await r.json()
      return (j.body || []).map((x) => x.content).join(' ')
    } catch (error) {
      log?.debug?.('拿字幕失败：', error.message)
      return ''
    }
  }

  /** 搜视频。 */
  async function search(keyword, { page = 1 } = {}) {
    await ensureBuvid()
    const d = await req(await signed('https://api.bilibili.com/x/web-interface/wbi/search/type', { search_type: 'video', keyword, page }))
    return (d.result || []).map((v) => ({
      bvid: v.bvid, aid: v.aid, title: stripHtml(v.title), author: v.author,
      play: Number(v.play) || 0, pubdate: (v.pubdate || 0) * 1000, duration: v.duration,
      desc: stripHtml(v.description).slice(0, 200),
    }))
  }

  /** 热门视频。 */
  async function popular({ ps = 20 } = {}) {
    await ensureBuvid()
    const d = await req(`https://api.bilibili.com/x/web-interface/popular?ps=${ps}&pn=1`)
    return (d.list || []).map((v) => ({
      bvid: v.bvid, aid: v.aid, title: v.title, author: v.owner?.name,
      play: v.stat?.view || 0, pubdate: (v.pubdate || 0) * 1000, desc: String(v.desc || '').slice(0, 200),
    }))
  }

  /** 首页推荐流（只认 goto=av 的普通视频）。 */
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

  /** 热门评论。 */
  async function comments(aid, { limit = 12 } = {}) {
    const d = await req(await signed('https://api.bilibili.com/x/v2/reply/wbi/main', { type: 1, oid: aid, mode: 3, plat: 1, web_location: 1315875 }))
    return (d.replies || []).slice(0, limit).map((r) => ({
      rpid: r.rpid, name: r.member?.uname, mid: r.mid,
      text: String(r.content?.message || '').slice(0, 200), like: r.like, replies: r.rcount || 0,
    }))
  }

  /** 读一个 cid 的弹幕并均匀采样；失败返回 [] 不阻塞刷视频。 */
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

  /** 收藏夹列表（需登录）。 */
  async function favFolders() {
    const { mid } = await nav()
    if (!mid) throw new Error('没登录 B 站，读不到收藏夹')
    const d = await req(`https://api.bilibili.com/x/v3/fav/folder/created/list-all?up_mid=${encodeURIComponent(String(mid))}`)
    return (d.list || []).map((f) => ({ id: f.id, title: f.title, count: f.media_count }))
  }

  /** 私有写入 1/2：点赞视频（仅内部给 worth 视频调用）。 */
  async function likeVideo(aid) {
    const csrf = parseCookie(typeof getCookie === 'function' ? getCookie() : '').bili_jct
    if (!csrf) throw new Error('没登录 B 站')
    await req('https://api.bilibili.com/x/web-interface/archive/like', { method: 'POST', form: { aid, like: 1, csrf } })
    return { ok: true }
  }

  /** 私有写入 2/2：收藏视频到指定收藏夹。 */
  async function favVideo(aid, folderId) {
    const csrf = parseCookie(typeof getCookie === 'function' ? getCookie() : '').bili_jct
    if (!csrf) throw new Error('没登录 B 站（Cookie 里要有 bili_jct）')
    await req('https://api.bilibili.com/x/v3/fav/resource/deal', {
      method: 'POST',
      form: { rid: aid, type: 2, add_media_ids: folderId, csrf },
    })
    return { ok: true }
  }

  /** UP 主动态列表。 */
  async function dynamicFeed(hostMid, { offset = '' } = {}) {
    const mid = String(hostMid)
    const d = await signedWith412Retry('https://api.bilibili.com/x/polymer/web-dynamic/v1/feed/space', {
      host_mid: mid,
      offset,
      timezone_offset: -480,
      features: 'itemOpusStyle,listOnlyfans,opusBigCover,onlyfansVote',
    }, {
      headers: {
        referer: `https://space.bilibili.com/${encodeURIComponent(mid)}/dynamic`,
        origin: 'https://space.bilibili.com',
      },
    })
    return (d.items || []).map(parseDynamic)
  }

  /** UP 主名片。 */
  async function card(mid) {
    const d = await req(`https://api.bilibili.com/x/web-interface/card?mid=${encodeURIComponent(String(mid))}`)
    return { mid: String(d.card?.mid || mid), name: String(d.card?.name || ''), face: String(d.card?.face || '') }
  }

  /** 按昵称搜 UP 主。 */
  async function searchUser(keyword, { limit = 5 } = {}) {
    await ensureBuvid()
    const d = await req(await signed('https://api.bilibili.com/x/web-interface/wbi/search/type', { search_type: 'bili_user', keyword: String(keyword), page: 1 }))
    return (d.result || []).slice(0, limit).map((u) => ({
      mid: String(u.mid), name: stripHtml(u.uname), fans: Number(u.fans) || 0, sign: stripHtml(u.usign || '').slice(0, 60),
    }))
  }

  /** 按动态 id 反查作者。 */
  async function dynamicAuthor(dynId) {
    const d = await signedWith412Retry('https://api.bilibili.com/x/polymer/web-dynamic/v1/detail', {
      id: String(dynId), features: 'itemOpusStyle,opusBigCover',
    })
    const a = d.item?.modules?.module_author || {}
    if (!a.mid) throw new Error('这条动态里没读到作者')
    return { mid: String(a.mid), name: String(a.name || '') }
  }

  /** 拉取长专栏 / 图文动态完整正文与配图。 */
  async function opusDetail(id) {
    const d = await signedWith412Retry('https://api.bilibili.com/x/polymer/web-dynamic/v1/opus/detail', {
      id: String(id),
      features: 'itemOpusStyle,opusBigCover',
    }, {
      headers: { referer: `https://www.bilibili.com/opus/${encodeURIComponent(String(id))}` },
    })
    return parseOpusDetail(d)
  }

  /** b23.tv 短链跳转。 */
  async function resolveShort(url) {
    const r = await fetchImpl(url, { redirect: 'manual', headers: { 'user-agent': UA }, signal: AbortSignal.timeout(10000) })
    return r.headers?.get?.('location') || ''
  }

  return {
    nav, search, popular, recommend, view, playurl, subtitle, comments, danmakuText,
    favFolders, likeVideo, favVideo, dynamicFeed, card, searchUser, dynamicAuthor, opusDetail, resolveShort,
  }
}
