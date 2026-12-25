// 链接提取、短链展开、平台识别、链接分类与群聊黑名单工具。

export const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
export const MOBILE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1'

/** 下载媒体时按平台带 Referer：抖音 CDN 多数要求，B站直链/分轨也需要。 */
export const REFERER = {
  douyin: 'https://www.douyin.com/',
  bilibili: 'https://www.bilibili.com/',
}

// 仅匹配明确白名单域名，防止冒名域名（如 notbilibili.com、fake-b23.tv.example.com）混入。
const LINK_RE = /https?:\/\/(?:(?:[\w-]+\.)?(?:douyin\.com|iesdouyin\.com|bilibili\.com)|(?:b23\.tv|bili2233\.cn))(?:\/[^\s"'<>，。、]*)?/i

/** 从一段话里挑出第一个抖音 / B站链接，并去掉末尾中英文标点。 */
export function pickLink(text) {
  const m = String(text || '').match(LINK_RE)
  if (!m) return ''
  const raw = m[0].replace(/[),.;!?，。、！？）】]+$/, '')
  try {
    const host = new URL(raw).hostname.toLowerCase()
    if (!isSupportedHost(host)) return ''
    return raw
  } catch {
    return ''
  }
}

function isSupportedHost(host) {
  return host === 'douyin.com'
    || host.endsWith('.douyin.com')
    || host === 'iesdouyin.com'
    || host.endsWith('.iesdouyin.com')
    || host === 'bilibili.com'
    || host.endsWith('.bilibili.com')
    || host === 'b23.tv'
    || host === 'bili2233.cn'
}

/** 这个链接属于哪个平台（下载时决定 Referer）。 */
export function platformOf(url) {
  return /bilibili\.com|b23\.tv|bili2233\.cn/i.test(String(url || '')) ? 'bilibili' : 'douyin'
}

/** 是否为需要 3xx 跳转展开的短链。 */
export function isShortLink(url) {
  try {
    const host = new URL(String(url || '')).hostname.toLowerCase()
    return host === 'v.douyin.com' || host === 'b23.tv' || host === 'bili2233.cn'
  } catch {
    return false
  }
}

const nativeFetch = (url, init) => fetch(url, init)

/**
 * 展开短链：手动跟随 3xx Location（最多 5 跳），支持相对路径跳转。
 * 抖音短链用移动端 UA 才能准确拿到 share/video 或 share/note 地址。
 */
export async function expandShortUrl(url, { fetchImpl = nativeFetch, timeoutMs = 10000 } = {}) {
  let current = String(url || '').trim()
  if (!current) throw new Error('短链为空')
  const ua = platformOf(current) === 'douyin' ? MOBILE_UA : UA

  for (let hop = 0; hop < 5; hop++) {
    let res
    try {
      res = await fetchImpl(current, {
        redirect: 'manual',
        headers: {
          'user-agent': ua,
          'accept-language': 'zh-CN,zh;q=0.9',
        },
        signal: AbortSignal.timeout(timeoutMs),
      })
    } catch (error) {
      throw new Error(`短链展开失败（${error.message || '网络异常'}）`)
    }
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location')
      if (!loc) break
      current = new URL(loc, current).href
      if (!isShortLink(current)) return current
      continue
    }
    return res.url || current
  }
  return current
}

/**
 * 识别已展开链接的平台、内容类型与核心 ID。
 * 返回 { platform, targetKind, id, aid, bvid, page, url }。
 */
export function classifyLink(url) {
  const raw = String(url || '').trim()
  let u
  try {
    u = new URL(raw)
  } catch {
    throw new Error('链接格式无效')
  }
  const host = u.hostname.toLowerCase()
  const path = u.pathname

  if (host === 'b23.tv' || host === 'bili2233.cn') {
    return { platform: 'bilibili', targetKind: 'short', id: path.replace(/^\/+/, ''), aid: '', bvid: '', page: 1, url: raw }
  }

  if (host === 'bilibili.com' || host.endsWith('.bilibili.com')) {
    if (host === 'live.bilibili.com') {
      const m = path.match(/^\/(?:h5\/)?(\d+)/)
      return { platform: 'bilibili', targetKind: 'live', id: m ? m[1] : '', aid: '', bvid: '', page: 1, url: raw }
    }
    if (host === 'space.bilibili.com') {
      const m = path.match(/^\/(\d+)/)
      return { platform: 'bilibili', targetKind: 'profile', id: m ? m[1] : '', aid: '', bvid: '', page: 1, url: raw }
    }
    const bv = path.match(/\/video\/(BV[0-9A-Za-z]{10})/i) || raw.match(/\b(BV[0-9A-Za-z]{10})\b/)
    const av = path.match(/\/video\/av(\d+)/i) || raw.match(/\bav(\d+)\b/i)
    const pParam = Number(u.searchParams.get('p'))
    const page = Number.isFinite(pParam) && pParam >= 1 ? Math.floor(pParam) : 1
    if (bv || av) {
      const bvid = bv ? bv[1] : ''
      const aid = av ? av[1] : ''
      return { platform: 'bilibili', targetKind: 'video', id: bvid || `av${aid}`, aid, bvid, page, url: raw }
    }
    // B站移动端短链跳转后有时落在 /h5/share? 或其他路径，但通常含 BV/av；否则兜底标为 unknown
    return { platform: 'bilibili', targetKind: 'unknown', id: '', aid: '', bvid: '', page: 1, url: raw }
  }

  if (host === 'v.douyin.com') {
    return { platform: 'douyin', targetKind: 'short', id: path.replace(/^\/+|\/+$/g, ''), aid: '', bvid: '', page: 1, url: raw }
  }

  if (host === 'live.douyin.com') {
    const m = path.match(/^\/(\d+)/)
    return { platform: 'douyin', targetKind: 'live', id: m ? m[1] : '', aid: '', bvid: '', page: 1, url: raw }
  }

  if (host === 'douyin.com' || host.endsWith('.douyin.com') || host === 'iesdouyin.com' || host.endsWith('.iesdouyin.com')) {
    if (/\/webcast\/reflow\/(\d+)/.test(path)) {
      const m = path.match(/\/webcast\/reflow\/(\d+)/)
      return { platform: 'douyin', targetKind: 'live', id: m[1], aid: '', bvid: '', page: 1, url: raw }
    }
    const roomId = u.searchParams.get('room_id')
    if (roomId && /^\d+$/.test(roomId)) {
      return { platform: 'douyin', targetKind: 'live', id: roomId, aid: '', bvid: '', page: 1, url: raw }
    }
    const userMatch = path.match(/\/(?:share\/)?user\/([^/?#]+)/)
    if (userMatch) {
      return { platform: 'douyin', targetKind: 'profile', id: userMatch[1], aid: '', bvid: '', page: 1, url: raw }
    }
    const noteMatch = path.match(/\/(?:share\/)?(?:note|slides)\/(\d+)/)
    if (noteMatch) {
      return { platform: 'douyin', targetKind: 'image_album', id: noteMatch[1], aid: '', bvid: '', page: 1, url: raw }
    }
    const videoMatch = path.match(/\/(?:share\/)?video\/(\d+)/)
    if (videoMatch) {
      return { platform: 'douyin', targetKind: 'video', id: videoMatch[1], aid: '', bvid: '', page: 1, url: raw }
    }
    const modalId = u.searchParams.get('modal_id')
    if (modalId && /^\d+$/.test(modalId)) {
      return { platform: 'douyin', targetKind: 'video', id: modalId, aid: '', bvid: '', page: 1, url: raw }
    }
    return { platform: 'douyin', targetKind: 'unknown', id: '', aid: '', bvid: '', page: 1, url: raw }
  }

  throw new Error('不支持的链接域名')
}

/** 解析 ID 列表：群号或 QQ，空格 / 逗号 / 顿号 / 分号分隔。 */
export function parseIdList(text) {
  return String(text || '').split(/[\s,，、;；]+/).map((s) => s.trim()).filter(Boolean)
}

/** 群聊黑名单：群号或 QQ，空格 / 逗号 / 顿号 / 分号分隔；默认全放行，手动往里加才拦。 */
export function parseBlacklist(text) {
  return parseIdList(text)
}

/** 这条消息的群号是否在指定群列表中？ */
export function inGroupList(list, msg) {
  if (!Array.isArray(list) || !list.length || !msg) return false
  const gid = String(msg.groupId || '')
  if (!gid) return false
  return new Set(list.map(String)).has(gid)
}

/** 这条消息的群号或发信人在黑名单里吗？两边任一命中就跳过。 */
export function inBlacklist(list, msg) {
  if (!Array.isArray(list) || !list.length || !msg) return false
  const ids = new Set(list.map(String))
  return ids.has(String(msg.groupId || '')) || ids.has(String(msg.userId || ''))
}
