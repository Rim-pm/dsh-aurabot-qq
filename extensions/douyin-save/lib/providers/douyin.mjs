// 抖音移动端分享页（_ROUTER_DATA）免签名解析与可选评论/直播/主页识别。

import { MOBILE_UA, UA } from '../links.mjs'

let ttwidCache = { value: '', at: 0 }
const TTWID_TTL_MS = 6 * 3600_000

/** 清空内存中的匿名 ttwid 缓存（供单元测试隔离）。 */
export function resetTtwidCache() {
  ttwidCache = { value: '', at: 0 }
}

/**
 * 免登录申请匿名访客 ttwid（缓存 6 小时）：
 * 2025/2026 年起 iesdouyin 分享页需要 ttwid Cookie 才会下发 videoInfoRes，否则只吐空壳 SSR。
 */
export async function ensureTtwid({ fetchImpl = fetch, timeoutMs = 8000, force = false } = {}) {
  if (!force && ttwidCache.value && Date.now() - ttwidCache.at < TTWID_TTL_MS) {
    return ttwidCache.value
  }
  try {
    const res = await fetchImpl('https://ttwid.bytedance.com/ttwid/union/register/', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'user-agent': MOBILE_UA,
      },
      body: JSON.stringify({
        region: 'cn',
        aid: 1768,
        needFid: false,
        service: 'www.ixigua.com',
        migrate_info: { ticket: '', source: 'node' },
        cbUrlProtocol: 'https',
        union: true,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    })
    const sc = String(res.headers?.get?.('set-cookie') || '')
    const m = sc.match(/ttwid=([^;\s]+)/)
    if (m && m[1]) {
      ttwidCache = { value: m[1], at: Date.now() }
      return m[1]
    }
  } catch {
    // 离线测试或网络受限环境下不强阻断，交由后续分享页响应决定
  }
  return ''
}

function mergeCookie(userCookie, ttwid) {
  const raw = String(userCookie || '').trim()
  if (!ttwid || /(?:^|;\s*)ttwid=/.test(raw)) return raw
  return raw ? `${raw}; ttwid=${ttwid}` : `ttwid=${ttwid}`
}

/** 把抖音带水印播放链接转换为无水印直链。 */
export function toNoWatermarkUrl(url) {
  return String(url || '').replace(/\/playwm\b/g, '/play')
}

/**
 * 展开抖音播放链接列表：去水印并补全国内/海外备用线路。
 * 实测代理环境下 `line=0` 易被调度到海外节点并中途卡死，优先补 `line=1` 走国内节点，原链接留作兜底。
 */
export function expandDouyinPlayUrls(rawUrls) {
  const out = []
  const seen = new Set()
  const add = (u) => {
    const s = String(u || '').trim()
    if (!s || seen.has(s)) return
    seen.add(s)
    out.push(s)
  }

  for (const raw of (Array.isArray(rawUrls) ? rawUrls : [rawUrls])) {
    const clean = toNoWatermarkUrl(raw).trim()
    if (!clean) continue
    let handled = false
    try {
      const u = new URL(clean)
      if (u.hostname.toLowerCase() === 'aweme.snssdk.com' && u.pathname.startsWith('/aweme/v1/play')) {
        const line = u.searchParams.get('line')
        if (line === '0') {
          const alt = new URL(u.href)
          alt.searchParams.set('line', '1')
          add(alt.href)
          add(clean)
          handled = true
        } else if (line === '1') {
          const alt = new URL(u.href)
          alt.searchParams.set('line', '0')
          add(clean)
          add(alt.href)
          handled = true
        } else if (line === null) {
          const alt = new URL(u.href)
          alt.searchParams.set('line', '1')
          add(clean)
          add(alt.href)
          handled = true
        }
      }
    } catch {}
    if (!handled) add(clean)
  }
  return out
}

/** 从移动端分享页 HTML 提取 window._ROUTER_DATA（兼容末尾分号）或 RENDER_DATA。 */
export function extractRouterData(html) {
  const src = String(html || '')
  const routerMatch = src.match(/window\._ROUTER_DATA\s*=\s*(\{[\s\S]*?\})\s*;?\s*<\/script>/i)
  if (routerMatch) {
    try {
      return JSON.parse(routerMatch[1])
    } catch {
      // 继续尝试兜底解析
    }
  }
  const renderMatch = src.match(/<script[^>]*id="RENDER_DATA"[^>]*>([\s\S]*?)<\/script>/i)
  if (renderMatch) {
    try {
      return JSON.parse(decodeURIComponent(renderMatch[1].trim()))
    } catch {
      return null
    }
  }
  return null
}

function findAwemeItem(routerData) {
  let filterReason = ''
  const loader = routerData?.loaderData
  if (loader && typeof loader === 'object') {
    for (const val of Object.values(loader)) {
      if (!val || typeof val !== 'object') continue
      const list = val.videoInfoRes?.item_list || val.noteInfoRes?.item_list || (val.aweme_detail ? [val.aweme_detail] : null)
      if (Array.isArray(list) && list[0]) {
        return { item: list[0], rawComments: val.commentInfoRes?.comments || val.comments || null, filterReason: '' }
      }
      const fl = val.videoInfoRes?.filter_list || val.noteInfoRes?.filter_list
      if (!filterReason && Array.isArray(fl) && fl[0]?.filter_reason) {
        filterReason = String(fl[0].filter_reason)
      }
    }
  }
  if (routerData?.aweme?.detail) return { item: routerData.aweme.detail, rawComments: null, filterReason: '' }
  if (routerData?.item_list?.[0]) return { item: routerData.item_list[0], rawComments: null, filterReason: '' }
  return { item: null, rawComments: null, filterReason }
}

function findUserInfo(routerData) {
  const loader = routerData?.loaderData
  if (!loader || typeof loader !== 'object') return null
  for (const val of Object.values(loader)) {
    if (!val || typeof val !== 'object') continue
    const user = val.userInfoRes?.user_info || val.userInfoRes?.user || val.user_info || val.user
    if (user && (user.nickname || user.sec_uid || user.uid)) return user
  }
  return null
}

function extractTags(desc, textExtra) {
  const tags = []
  const seen = new Set()
  const add = (t) => {
    const clean = String(t || '').replace(/^#/, '').trim()
    if (!clean || seen.has(clean)) return
    seen.add(clean)
    tags.push(clean)
  }
  for (const ex of (Array.isArray(textExtra) ? textExtra : [])) {
    if (ex?.hashtag_name) add(ex.hashtag_name)
  }
  for (const m of String(desc || '').matchAll(/#([^\s#@]+)/g)) add(m[1])
  return tags
}

/** 把抖音原始 item 归一化为统一 MediaPost 结构。 */
export function normalizeDouyinItem(item, sourceUrl = '') {
  if (!item || typeof item !== 'object') throw new Error('抖音作品数据为空')
  const awemeId = String(item.aweme_id || item.id || '')
  const rawImages = Array.isArray(item.images) ? item.images : []
  const isAlbum = rawImages.length > 0 || item.aweme_type === 68 || item.aweme_type === 150
  const kind = isAlbum ? 'image_album' : 'video'
  const desc = String(item.desc || item.title || '').trim()
  const title = desc || (isAlbum ? '抖音图集' : '抖音视频')

  const coverUrls = item.video?.cover?.url_list || item.video?.origin_cover?.url_list || rawImages[0]?.url_list || []
  const cover = String(coverUrls[0] || '')

  const rawPlayUrls = item.video?.play_addr?.url_list || item.video?.play_addr_h264?.url_list || []
  const cleanVideoUrls = expandDouyinPlayUrls(rawPlayUrls)
  const video = !isAlbum && cleanVideoUrls.length
    ? {
      url: cleanVideoUrls[0],
      urls: cleanVideoUrls,
      width: Number(item.video?.width) || 0,
      height: Number(item.video?.height) || 0,
      size: Number(item.video?.play_addr?.data_size) || 0,
    }
    : null

  const images = isAlbum
    ? rawImages.map((img) => {
      const urls = (Array.isArray(img?.url_list) ? img.url_list : []).filter(Boolean)
      return urls.length
        ? { url: urls[0], urls, width: Number(img.width) || 0, height: Number(img.height) || 0 }
        : null
    }).filter(Boolean)
    : []

  const musicUrls = (Array.isArray(item.music?.play_url?.url_list) ? item.music.play_url.url_list : []).filter(Boolean)
  const audio = musicUrls.length
    ? {
      title: String(item.music?.title || '').trim(),
      author: String(item.music?.author || '').trim(),
      url: musicUrls[0],
      urls: musicUrls,
      durationMs: (Number(item.music?.duration) || 0) * 1000,
    }
    : null

  const st = item.statistics || {}
  const durationRaw = Number(item.video?.duration || item.duration || 0)
  const durationMs = durationRaw > 0 && durationRaw < 1000 && item.video?.duration === undefined
    ? durationRaw * 1000
    : durationRaw

  return {
    platform: 'douyin',
    kind,
    contentId: awemeId,
    url: sourceUrl || (awemeId ? `https://www.douyin.com/${isAlbum ? 'note' : 'video'}/${awemeId}` : ''),
    title,
    description: desc,
    tags: extractTags(desc, item.text_extra),
    author: {
      name: String(item.author?.nickname || '').trim(),
      uid: String(item.author?.uid || item.author?.sec_uid || '').trim(),
      avatar: String(item.author?.avatar_thumb?.url_list?.[0] || '').trim(),
    },
    publishedAt: item.create_time ? Number(item.create_time) * 1000 : 0,
    durationMs,
    stats: {
      likes: Number(st.digg_count) || 0,
      comments: Number(st.comment_count) || 0,
      favorites: Number(st.collect_count) || 0,
      shares: Number(st.share_count) || 0,
      views: Number(st.play_count) || 0,
    },
    cover,
    media: { video, images, audio },
    live: null,
    profile: null,
    notes: [],
  }
}

function makeHeaders(cookie = '', ua = MOBILE_UA, referer = 'https://www.iesdouyin.com/') {
  const h = {
    'user-agent': ua,
    'accept-language': 'zh-CN,zh;q=0.9',
    referer,
  }
  const c = String(cookie || '').trim()
  if (c) h.cookie = c
  return h
}

function isRiskPage(html, router) {
  // 正常分享页内联 SDK 脚本会包含 captcha 配置字样；已解析出 _ROUTER_DATA 时不当作验证页拦截
  if (router) return false
  const s = String(html || '')
  const title = s.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || ''
  if (/验证|captcha/i.test(title)) return true
  return /verifycenter|请完成安全验证|滑块验证|_\$jsvmprt/i.test(s)
}

async function fetchSharePage(url, { cookie, fetchImpl, timeoutMs }) {
  let lastErr = null
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetchImpl(url, {
        redirect: 'follow',
        headers: makeHeaders(cookie, MOBILE_UA),
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (res.ok) return await res.text()
      const err = new Error(`抖音分享页返回 HTTP ${res.status}`)
      if (attempt === 0 && (res.status >= 500 || res.status === 429)) {
        lastErr = err
        await new Promise((resolve) => setTimeout(resolve, 600))
        continue
      }
      throw err
    } catch (err) {
      if (attempt === 0 && !/抖音分享页返回 HTTP 4\d\d/.test(String(err?.message || ''))) {
        lastErr = err
        await new Promise((resolve) => setTimeout(resolve, 600))
        continue
      }
      throw err
    }
  }
  throw lastErr || new Error('抖音分享页请求失败')
}

/** 解析抖音链接（视频 / 图集 / 直播间 / 主页）。 */
export async function parseDouyin(classified, { cookie = '', fetchImpl = fetch, timeoutMs = 15000 } = {}) {
  if (classified.targetKind === 'live') {
    return await parseDouyinLive(classified, { cookie, fetchImpl, timeoutMs })
  }
  if (classified.targetKind === 'profile') {
    return await parseDouyinProfile(classified, { cookie, fetchImpl, timeoutMs })
  }
  if (!classified.id) {
    throw new Error('没从抖音链接里认出作品 ID（可能是合集或活动页）')
  }

  const userHasTtwid = /(?:^|;\s*)ttwid=/.test(String(cookie || ''))
  let reqCookie = userHasTtwid ? String(cookie).trim() : mergeCookie(cookie, await ensureTtwid({ fetchImpl }))

  const isAlbum = classified.targetKind === 'image_album'
  const primary = isAlbum
    ? `https://www.iesdouyin.com/share/note/${classified.id}/`
    : `https://www.iesdouyin.com/share/video/${classified.id}/`
  const backup = isAlbum
    ? `https://www.iesdouyin.com/share/video/${classified.id}/`
    : `https://www.iesdouyin.com/share/note/${classified.id}/`

  let html = await fetchSharePage(primary, { cookie: reqCookie, fetchImpl, timeoutMs })
  let router = extractRouterData(html)
  let found = findAwemeItem(router)

  // 匿名 ttwid 过期导致有 _ROUTER_DATA 但没有 item_list 和 filterReason 时，刷新一次重试
  if (!found.item && !found.filterReason && !userHasTtwid && router) {
    const refreshed = await ensureTtwid({ fetchImpl, force: true })
    if (refreshed) {
      reqCookie = mergeCookie(cookie, refreshed)
      html = await fetchSharePage(primary, { cookie: reqCookie, fetchImpl, timeoutMs })
      router = extractRouterData(html)
      found = findAwemeItem(router)
    }
  }

  if (!found.item && !found.filterReason) {
    html = await fetchSharePage(backup, { cookie: reqCookie, fetchImpl, timeoutMs }).catch(() => html)
    router = extractRouterData(html)
    found = findAwemeItem(router)
  }

  if (!found.item) {
    if (found.filterReason) {
      throw new Error(`该抖音作品已删除、设为私密或暂不可访问（${found.filterReason}）`)
    }
    if (isRiskPage(html, router)) {
      throw new Error('抖音分享页触发了安全验证（滑块/验证码），可在面板设置填入可选 douyinCookie 或稍后再试')
    }
    throw new Error('抖音分享页里没有作品数据（作品可能已删除、私密或页面结构已变动）')
  }

  const post = normalizeDouyinItem(found.item, classified.url)
  if (Array.isArray(found.rawComments) && found.rawComments.length) {
    post._rawComments = found.rawComments
  }
  return post
}

async function parseDouyinLive(classified, { cookie, fetchImpl, timeoutMs }) {
  const id = classified.id
  const basePost = {
    platform: 'douyin',
    kind: 'live',
    contentId: id,
    url: classified.url || `https://live.douyin.com/${id}`,
    title: id ? `抖音直播间 ${id}` : '抖音直播间',
    description: '',
    tags: [],
    author: { name: '', uid: '', avatar: '' },
    publishedAt: 0,
    durationMs: 0,
    stats: { likes: 0, comments: 0, favorites: 0, shares: 0, views: 0 },
    cover: '',
    media: { video: null, images: [], audio: null },
    live: { title: id ? `抖音直播间 ${id}` : '抖音直播间', status: -1, roomId: id, cover: '', viewers: 0 },
    profile: null,
    notes: [],
  }

  if (!id) {
    basePost.notes.push('未提取到直播间号')
    return basePost
  }

  const endpoints = [
    `https://live.douyin.com/webcast/room/web/enter/?aid=6383&app_name=douyin_web&live_id=1&device_platform=web&web_rid=${encodeURIComponent(id)}`,
    `https://webcast.amemv.com/webcast/room/reflow/info/?type_id=0&live_id=1&room_id=${encodeURIComponent(id)}&app_id=1128`,
  ]
  for (const ep of endpoints) {
    try {
      const res = await fetchImpl(ep, {
        headers: makeHeaders(cookie, UA, 'https://live.douyin.com/'),
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (!res.ok) continue
      const json = await res.json().catch(() => null)
      const room = json?.data?.data?.[0] || json?.data?.room || json?.data
      if (!room || (!room.title && !room.owner && !room.id_str)) continue
      const owner = room.owner || json?.data?.user || {}
      const status = Number(room.status) === 2 ? 1 : Number(room.status) === 4 ? 0 : (room.status ?? -1)
      const cover = String(room.cover?.url_list?.[0] || owner.avatar_thumb?.url_list?.[0] || '')
      return {
        ...basePost,
        title: String(room.title || basePost.title).trim(),
        author: {
          name: String(owner.nickname || '').trim(),
          uid: String(owner.sec_uid || owner.id_str || '').trim(),
          avatar: String(owner.avatar_thumb?.url_list?.[0] || '').trim(),
        },
        cover,
        live: {
          title: String(room.title || basePost.title).trim(),
          status,
          roomId: String(room.id_str || id),
          cover,
          viewers: Number(room.user_count || room.room_view_stats?.display_value || 0),
        },
      }
    } catch {
      // 尝试下一个端点
    }
  }
  basePost.notes.push('抖音直播间公开接口受限，仅识别链接与房间号')
  return basePost
}

async function parseDouyinProfile(classified, { cookie, fetchImpl, timeoutMs }) {
  const secUid = classified.id
  const basePost = {
    platform: 'douyin',
    kind: 'profile',
    contentId: secUid,
    url: classified.url || `https://www.douyin.com/user/${secUid}`,
    title: '抖音作者主页',
    description: '',
    tags: [],
    author: { name: '', uid: secUid, avatar: '' },
    publishedAt: 0,
    durationMs: 0,
    stats: { likes: 0, comments: 0, favorites: 0, shares: 0, views: 0 },
    cover: '',
    media: { video: null, images: [], audio: null },
    live: null,
    profile: { name: '', bio: '', followers: 0, works: 0, likes: 0, avatar: '' },
    notes: [],
  }
  if (!secUid) {
    basePost.notes.push('未提取到作者 ID')
    return basePost
  }
  try {
    const html = await fetchSharePage(`https://www.iesdouyin.com/share/user/${encodeURIComponent(secUid)}`, { cookie, fetchImpl, timeoutMs })
    const router = extractRouterData(html)
    const user = findUserInfo(router)
    if (user) {
      const name = String(user.nickname || '').trim()
      const avatar = String(user.avatar_larger?.url_list?.[0] || user.avatar_thumb?.url_list?.[0] || '').trim()
      const bio = String(user.signature || '').trim()
      return {
        ...basePost,
        title: name ? `${name} 的抖音主页` : '抖音作者主页',
        description: bio,
        author: { name, uid: secUid, avatar },
        cover: avatar,
        profile: {
          name,
          bio,
          followers: Number(user.follower_count || user.mplatform_followers_count) || 0,
          works: Number(user.aweme_count) || 0,
          likes: Number(user.total_favorited) || 0,
          avatar,
        },
      }
    }
  } catch {
    // 主页被风控时优雅降级
  }
  basePost.notes.push('抖音主页受风控或仅支持 App 内查看，无法直接转存；请点进具体作品再复制链接')
  return basePost
}

function normalizeComments(list) {
  return (Array.isArray(list) ? list : []).map((c) => ({
    id: String(c.cid || c.id || ''),
    author: {
      nickname: String(c.user?.nickname || c.author?.nickname || '匿名').trim(),
      uid: String(c.user?.uid || c.author?.uid || ''),
    },
    text: String(c.text || '').trim(),
    digg_count: Number(c.digg_count) || 0,
    reply_count: Number(c.reply_comment_total ?? c.reply_count) || 0,
    is_pinned: Boolean(c.stick_position || c.is_pinned),
  })).filter((c) => c.text)
}

/** 读取抖音热评；遇到风控或需要登录时返回清晰降级提示，不抛未捕获异常。 */
export async function fetchDouyinComments(post, { count = 10, cookie = '', fetchImpl = fetch, timeoutMs = 12000 } = {}) {
  const n = Math.max(1, Math.min(30, Number(count) || 10))
  const awemeId = String(post?.contentId || '')
  if (!awemeId) return { ok: false, message: '缺少抖音作品 ID，没法查评论' }

  const url = `https://www.douyin.com/aweme/v1/web/comment/list/?device_platform=webapp&aid=6383&aweme_id=${encodeURIComponent(awemeId)}&cursor=0&count=${n}`
  try {
    const res = await fetchImpl(url, {
      headers: makeHeaders(cookie, UA, `https://www.douyin.com/video/${awemeId}`),
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (res.ok) {
      const json = await res.json().catch(() => null)
      if (json && Number(json.status_code) === 0 && Array.isArray(json.comments)) {
        const items = normalizeComments(json.comments).slice(0, n)
        return { ok: true, items }
      }
    }
  } catch {
    // 走内嵌热评兜底或降级提示
  }

  if (Array.isArray(post?._rawComments) && post._rawComments.length) {
    const items = normalizeComments(post._rawComments).slice(0, n)
    if (items.length) return { ok: true, items, fromCache: true }
  }

  return {
    ok: false,
    riskControl: true,
    message: '抖音评论区触发风控或需要登录，可在面板设置填入可选的 douyinCookie 后再试',
  }
}
