// B 站公开 Web API 解析器（纯 ESM 自包含）：支持单 P / 多 P、码率自适应、音频提取、字幕、热评、直播与 UP 主页。

import { createHash } from 'node:crypto'
import { UA, REFERER } from '../links.mjs'

const MIXIN = [46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52]
const COOKIE_KEYS = new Set(['SESSDATA', 'bili_jct', 'DedeUserID', 'buvid3', 'buvid4', 'DedeUserID__ckMd5', 'sid'])

/** 解析 B 站 Cookie 字符串，只保留必要鉴权键，避免带入无关头。 */
export function parseBiliCookie(raw) {
  const out = {}
  for (const part of String(raw || '').split(/;\s*/)) {
    const i = part.indexOf('=')
    if (i <= 0) continue
    const k = part.slice(0, i).trim()
    if (COOKIE_KEYS.has(k)) out[k] = part.slice(i + 1).trim()
  }
  return out
}

/** WBI 参数签名：按官方 mixin 表重排 key 取 32 位，拼接参数后求 MD5。 */
export function wbiSign(params, imgKey, subKey, now = Date.now()) {
  const raw = String(imgKey || '') + String(subKey || '')
  const mixin = MIXIN.map((i) => raw[i] || '').join('').slice(0, 32)
  const p = { ...params, wts: Math.round(now / 1000) }
  const query = Object.keys(p)
    .sort()
    .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(String(p[k]).replace(/[!'()*]/g, ''))}`)
    .join('&')
  return `${query}&w_rid=${createHash('md5').update(query + mixin).digest('hex')}`
}

function collectUrls(item) {
  if (!item) return []
  return [
    item.baseUrl,
    item.base_url,
    item.url,
    ...(Array.isArray(item.backupUrl) ? item.backupUrl : []),
    ...(Array.isArray(item.backup_url) ? item.backup_url : []),
  ].filter((u) => typeof u === 'string' && u)
}

function estimateBytes(bandwidthBps, durationSec) {
  const bw = Number(bandwidthBps) || 0
  const dur = Number(durationSec) || 0
  if (bw <= 0 || dur <= 0) return 0
  return Math.round((bw / 8) * dur)
}

/**
 * 码率自适应选流：
 * 1) 有未超限的渐进式 MP4（durl）时优先返回，免去 ffmpeg 合并；
 * 2) 否则从 DASH 视频流 + 音频流里挑 H.264 优先、1080p 为上限、估算体积不超预算的最高清晰度。
 */
export function pickBiliStream(playData, { maxMB = 200, durationSec = 0 } = {}) {
  const capBytes = Math.max(1, Number(maxMB) || 200) * 1024 * 1024
  const softCap = Math.floor(capBytes * 0.92)
  const durlList = (Array.isArray(playData?.durl) ? playData.durl : []).filter((d) => d && d.url)
  const dashVideos = (Array.isArray(playData?.dash?.video) ? playData.dash.video : []).filter((v) => v && collectUrls(v).length)
  const dashAudios = (Array.isArray(playData?.dash?.audio) ? playData.dash.audio : []).filter((a) => a && collectUrls(a).length)

  // 选音频：选码率适中且可用的那一路（按带宽降序，方便取到清晰音轨）
  const sortedAudio = dashAudios.slice().sort((a, b) => (b.bandwidth || 0) - (a.bandwidth || 0))
  const audioBest = sortedAudio[0] || null
  const audioLow = sortedAudio[sortedAudio.length - 1] || null
  const audioOut = audioBest
    ? { url: collectUrls(audioBest)[0], urls: collectUrls(audioBest), bandwidth: Number(audioBest.bandwidth) || 0, codecs: String(audioBest.codecs || '') }
    : null

  // 1) 单段 durl 直链且在预算内（或完全没有 DASH 流时），直接走 durl
  if (durlList.length === 1) {
    const d0 = durlList[0]
    const size = Number(d0.size) || 0
    if ((size > 0 && size <= capBytes) || !dashVideos.length) {
      const urls = collectUrls(d0)
      return {
        video: {
          mode: 'durl',
          needMux: false,
          url: urls[0],
          urls,
          size,
          estimatedBytes: size,
          overLimit: size > capBytes,
          quality: Number(playData?.quality) || 0,
        },
        audio: audioOut,
      }
    }
  }

  if (!dashVideos.length) {
    return { video: null, audio: audioOut }
  }

  // 2) DASH 自适应：优先 H.264（avc，QQ 视频消息兼容性最好），控制清晰度 <= 1080p (id <= 80)
  const cappedRes = dashVideos.filter((v) => (Number(v.id) || 0) <= 80)
  const resPool = cappedRes.length ? cappedRes : dashVideos
  const avc = resPool.filter((v) => /^avc/i.test(String(v.codecs || '')))
  const pool = avc.length ? avc : resPool

  const audioBw = Number(audioLow?.bandwidth || audioBest?.bandwidth || 0)
  const candidates = pool
    .map((v) => {
      const est = estimateBytes((Number(v.bandwidth) || 0) + audioBw, durationSec)
      return { raw: v, est, id: Number(v.id) || 0, bw: Number(v.bandwidth) || 0 }
    })
    .sort((a, b) => (b.id - a.id) || (b.bw - a.bw))

  const fitting = candidates.find((c) => !c.est || c.est <= softCap)
  const picked = fitting || candidates[candidates.length - 1]
  const vUrls = collectUrls(picked.raw)
  const pickedAudio = fitting ? (audioBest || audioLow) : (audioLow || audioBest)
  const aUrls = collectUrls(pickedAudio)

  return {
    video: {
      mode: 'dash',
      needMux: Boolean(pickedAudio),
      url: vUrls[0],
      urls: vUrls,
      audioUrl: aUrls[0] || '',
      audioUrls: aUrls,
      width: Number(picked.raw.width) || 0,
      height: Number(picked.raw.height) || 0,
      quality: picked.id,
      estimatedBytes: picked.est,
      overLimit: Boolean(picked.est && picked.est > capBytes),
    },
    audio: audioOut,
  }
}

/** 创建 B 站公开 API 客户端。 */
export function createBiliProvider({ getCookie = () => '', fetchImpl = fetch, timeoutMs = 15000 } = {}) {
  let buvid = ''
  let wbi = null

  function cookieHeader() {
    const parsed = parseBiliCookie(getCookie())
    if (!parsed.buvid3 && buvid) parsed.buvid3 = buvid
    return Object.entries(parsed).map(([k, v]) => `${k}=${v}`).join('; ')
  }

  async function req(url, { timeout = timeoutMs } = {}) {
    const res = await fetchImpl(url, {
      headers: {
        'user-agent': UA,
        referer: REFERER.bilibili,
        origin: 'https://www.bilibili.com',
        cookie: cookieHeader(),
      },
      signal: AbortSignal.timeout(timeout),
    })
    const json = await res.json().catch(() => ({ code: res.status, message: `HTTP ${res.status}` }))
    if (Number(json.code) !== 0) {
      const err = new Error(`B 站返回 ${json.code}${json.message ? '：' + json.message : ''}`)
      err.code = json.code
      throw err
    }
    return json.data
  }

  async function ensureBuvid() {
    if (buvid || parseBiliCookie(getCookie()).buvid3) return
    try {
      const d = await req('https://api.bilibili.com/x/frontend/finger/spi', { timeout: 8000 })
      buvid = String(d?.b_3 || '')
    } catch {
      // 非强阻断：部分接口不带 buvid3 也能通
    }
  }

  async function ensureWbi() {
    if (wbi && Date.now() - wbi.at < 6 * 3600_000) return wbi
    const res = await fetchImpl('https://api.bilibili.com/x/web-interface/nav', {
      headers: { 'user-agent': UA, referer: REFERER.bilibili, cookie: cookieHeader() },
      signal: AbortSignal.timeout(timeoutMs),
    })
    const json = await res.json().catch(() => ({}))
    const imgUrl = json?.data?.wbi_img?.img_url || ''
    const subUrl = json?.data?.wbi_img?.sub_url || ''
    const key = (u) => String(u).split('/').pop().split('.')[0]
    if (!imgUrl || !subUrl) throw new Error('拿不到 B 站 WBI 签名 key')
    wbi = { img: key(imgUrl), sub: key(subUrl), at: Date.now() }
    return wbi
  }

  async function signedUrl(base, params) {
    const k = await ensureWbi()
    return `${base}?${wbiSign(params, k.img, k.sub)}`
  }

  async function parseVideo(classified, { maxMB = 200 } = {}) {
    await ensureBuvid()
    const idQuery = classified.bvid ? { bvid: classified.bvid } : { aid: classified.aid }
    let viewData
    try {
      viewData = await req(await signedUrl('https://api.bilibili.com/x/web-interface/wbi/view', idQuery))
    } catch {
      const qs = new URLSearchParams(idQuery).toString()
      viewData = await req(`https://api.bilibili.com/x/web-interface/view?${qs}`)
    }

    const pages = Array.isArray(viewData.pages) ? viewData.pages : []
    const requestedPage = Math.max(1, Number(classified.page) || 1)
    const pickedPage = pages.find((p) => Number(p.page) === requestedPage) || pages[0] || null
    const cid = Number(pickedPage?.cid || viewData.cid || 0)
    const durationSec = Number(pickedPage?.duration || viewData.duration || 0)
    const partIndex = Number(pickedPage?.page || 1)
    const partTitle = String(pickedPage?.part || '').trim()

    let durlPlay = null
    let dashPlay = null
    if (cid) {
      const qs = new URLSearchParams({ ...(viewData.bvid ? { bvid: viewData.bvid } : { aid: String(viewData.aid) }), cid: String(cid), qn: '64', fnval: '1', platform: 'html5', high_quality: '1' }).toString()
      durlPlay = await req(`https://api.bilibili.com/x/player/playurl?${qs}`).catch(() => null)
      try {
        dashPlay = await req(await signedUrl('https://api.bilibili.com/x/player/wbi/playurl', {
          ...(viewData.bvid ? { bvid: viewData.bvid } : { aid: viewData.aid }),
          cid,
          qn: 80,
          fnval: 16,
          fnver: 0,
          fourk: 0,
        }))
      } catch {
        const dqs = new URLSearchParams({ ...(viewData.bvid ? { bvid: viewData.bvid } : { aid: String(viewData.aid) }), cid: String(cid), qn: '80', fnval: '16' }).toString()
        dashPlay = await req(`https://api.bilibili.com/x/player/playurl?${dqs}`).catch(() => null)
      }
    }

    const combined = {
      quality: dashPlay?.quality || durlPlay?.quality || 0,
      durl: durlPlay?.durl || dashPlay?.durl || [],
      dash: dashPlay?.dash || durlPlay?.dash || null,
    }
    const picked = pickBiliStream(combined, { maxMB, durationSec })

    const bvid = String(viewData.bvid || classified.bvid || '')
    const aid = String(viewData.aid || classified.aid || '')
    const baseTitle = String(viewData.title || '').trim()
    const fullTitle = pages.length > 1 && partTitle ? `${baseTitle} - P${partIndex} ${partTitle}` : baseTitle
    const canonicalUrl = bvid
      ? `https://www.bilibili.com/video/${bvid}${partIndex > 1 ? `?p=${partIndex}` : ''}`
      : classified.url

    const tags = String(viewData.tname || '').trim() ? [String(viewData.tname).trim()] : []
    const st = viewData.stat || {}

    return {
      platform: 'bilibili',
      kind: 'video',
      contentId: bvid || aid,
      aid,
      bvid,
      cid: String(cid || ''),
      url: canonicalUrl,
      title: fullTitle,
      description: String(viewData.desc || '').trim(),
      tags,
      author: {
        name: String(viewData.owner?.name || '').trim(),
        uid: String(viewData.owner?.mid || '').trim(),
        avatar: String(viewData.owner?.face || '').trim(),
      },
      publishedAt: viewData.pubdate ? Number(viewData.pubdate) * 1000 : 0,
      durationMs: durationSec * 1000,
      stats: {
        likes: Number(st.like) || 0,
        comments: Number(st.reply) || 0,
        favorites: Number(st.favorite) || 0,
        shares: Number(st.share) || 0,
        views: Number(st.view) || 0,
      },
      cover: String(viewData.pic || '').trim(),
      parts: pages.map((p) => ({ page: Number(p.page) || 1, cid: String(p.cid || ''), part: String(p.part || ''), durationSec: Number(p.duration) || 0 })),
      partIndex,
      partTitle,
      media: {
        video: picked.video,
        images: [],
        audio: picked.audio ? { ...picked.audio, title: fullTitle, author: String(viewData.owner?.name || '').trim(), durationMs: durationSec * 1000 } : null,
      },
      live: null,
      profile: null,
      notes: [],
    }
  }

  async function parseLive(classified) {
    const roomId = classified.id
    if (!roomId) throw new Error('没从 B 站直播链接里认出房间号')
    const room = await req(`https://api.live.bilibili.com/room/v1/Room/get_info?room_id=${encodeURIComponent(roomId)}`)
    const uid = String(room?.uid || '')
    let anchor = null
    if (uid) {
      anchor = await req(`https://api.live.bilibili.com/live_user/v1/Master/info?uid=${encodeURIComponent(uid)}`).catch(() => null)
    }
    const name = String(anchor?.info?.uname || '').trim()
    const avatar = String(anchor?.info?.face || '').trim()
    const cover = String(room?.user_cover || room?.keyframe || avatar || '').trim()
    const status = Number(room?.live_status) === 1 ? 1 : Number(room?.live_status) === 2 ? 2 : 0
    return {
      platform: 'bilibili',
      kind: 'live',
      contentId: String(room?.room_id || roomId),
      url: `https://live.bilibili.com/${room?.room_id || roomId}`,
      title: String(room?.title || `B站直播间 ${roomId}`).trim(),
      description: String(room?.description || '').replace(/<[^>]+>/g, '').trim(),
      tags: room?.area_name ? [String(room.area_name)] : [],
      author: { name, uid, avatar },
      publishedAt: 0,
      durationMs: 0,
      stats: { likes: 0, comments: 0, favorites: 0, shares: 0, views: Number(room?.online) || 0 },
      cover,
      media: { video: null, images: [], audio: null },
      live: {
        title: String(room?.title || '').trim(),
        status,
        roomId: String(room?.room_id || roomId),
        cover,
        viewers: Number(room?.online) || 0,
      },
      profile: null,
      notes: [],
    }
  }

  async function parseProfile(classified) {
    const mid = classified.id
    if (!mid) throw new Error('没从 B 站主页链接里认出 UP 主 UID')
    const data = await req(`https://api.bilibili.com/x/web-interface/card?mid=${encodeURIComponent(mid)}`)
    const card = data?.card || {}
    const name = String(card.name || `UP主 ${mid}`).trim()
    const bio = String(card.sign || '').trim()
    const avatar = String(card.face || '').trim()
    return {
      platform: 'bilibili',
      kind: 'profile',
      contentId: String(card.mid || mid),
      url: `https://space.bilibili.com/${card.mid || mid}`,
      title: `${name} 的 B 站主页`,
      description: bio,
      tags: [],
      author: { name, uid: String(card.mid || mid), avatar },
      publishedAt: 0,
      durationMs: 0,
      stats: { likes: Number(data?.like_num) || 0, comments: 0, favorites: 0, shares: 0, views: 0 },
      cover: avatar,
      media: { video: null, images: [], audio: null },
      live: null,
      profile: {
        name,
        bio,
        followers: Number(data?.follower) || 0,
        works: Number(data?.archive_count) || 0,
        likes: Number(data?.like_num) || 0,
        avatar,
      },
      notes: [],
    }
  }

  async function fetchComments(post, { count = 10 } = {}) {
    await ensureBuvid()
    const aid = String(post?.aid || post?.contentId || '')
    if (!aid || !/^\d+$/.test(aid)) return { ok: false, message: '缺少 B 站稿件 aid，没法拉评论' }
    const n = Math.max(1, Math.min(30, Number(count) || 10))
    let data = null
    try {
      data = await req(await signedUrl('https://api.bilibili.com/x/v2/reply/wbi/main', { type: 1, oid: aid, mode: 3, plat: 1, ps: n }))
    } catch {
      try {
        data = await req(`https://api.bilibili.com/x/v2/reply?type=1&oid=${encodeURIComponent(aid)}&sort=2&ps=${n}&pn=1`)
      } catch (error) {
        return { ok: false, message: `B 站评论读取失败：${error.message}` }
      }
    }
    const rawList = [
      ...(data?.top_replies || []).map((c) => ({ ...c, _pinned: true })),
      ...(data?.replies || []),
    ]
    const seen = new Set()
    const items = []
    for (const c of rawList) {
      const id = String(c.rpid_str || c.rpid || '')
      if (id && seen.has(id)) continue
      if (id) seen.add(id)
      const text = String(c.content?.message || '').trim()
      if (!text) continue
      items.push({
        id,
        author: { nickname: String(c.member?.uname || '匿名').trim(), uid: String(c.mid || '') },
        text,
        digg_count: Number(c.like) || 0,
        reply_count: Number(c.rcount) || 0,
        is_pinned: Boolean(c._pinned),
      })
      if (items.length >= n) break
    }
    return { ok: true, items }
  }

  async function fetchSubtitle(post) {
    const cid = String(post?.cid || '')
    if (!cid) return ''
    const params = { ...(post.bvid ? { bvid: post.bvid } : { aid: post.aid }), cid }
    let data = null
    try {
      data = await req(await signedUrl('https://api.bilibili.com/x/player/wbi/v2', params))
    } catch {
      const qs = new URLSearchParams(params).toString()
      data = await req(`https://api.bilibili.com/x/player/v2?${qs}`).catch(() => null)
    }
    const list = data?.subtitle?.subtitles || []
    const pick = list.find((s) => /zh|中文/i.test(`${s.lan || ''}${s.lan_doc || ''}`)) || list[0]
    if (!pick?.subtitle_url) return ''
    const subUrl = pick.subtitle_url.startsWith('//') ? `https:${pick.subtitle_url}` : pick.subtitle_url
    try {
      const res = await fetchImpl(subUrl, { headers: { 'user-agent': UA, referer: REFERER.bilibili }, signal: AbortSignal.timeout(timeoutMs) })
      if (!res.ok) return ''
      const json = await res.json().catch(() => null)
      return (Array.isArray(json?.body) ? json.body : []).map((x) => String(x.content || '').trim()).filter(Boolean).join(' ')
    } catch {
      return ''
    }
  }

  return {
    parseVideo,
    parseLive,
    parseProfile,
    fetchComments,
    fetchSubtitle,
  }
}
