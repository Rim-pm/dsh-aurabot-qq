// Hybrid 媒体解析路由：链接提取 → 短链展开 → 平台分发 → 统一 MediaPost。

import { pickLink, isShortLink, expandShortUrl, classifyLink } from '../links.mjs'
import { parseDouyin, fetchDouyinComments } from './douyin.mjs'
import { createBiliProvider } from './bilibili.mjs'

/** 创建统一媒体解析器。 */
export function createMediaResolver({ settings, fetchImpl = fetch, log } = {}) {
  const bili = createBiliProvider({
    getCookie: () => settings()?.biliCookie || '',
    fetchImpl,
  })

  async function expandWithRetry(url) {
    let lastError
    for (let i = 0; i < 2; i++) {
      try {
        return await expandShortUrl(url, { fetchImpl })
      } catch (error) {
        lastError = error
        if (i === 0) await new Promise((resolve) => setTimeout(resolve, 600))
      }
    }
    throw lastError
  }

  /** 把用户输入文本或链接解析成统一 MediaPost。 */
  async function resolve(textOrUrl) {
    const link = pickLink(textOrUrl)
    if (!link) throw new Error('这段话里没有抖音 / B站链接')

    const expanded = isShortLink(link) ? await expandWithRetry(link) : link
    let classified = classifyLink(expanded)
    if (classified.targetKind === 'short') {
      const next = await expandWithRetry(expanded)
      classified = classifyLink(next)
    }

    const s = settings?.() || {}
    if (classified.platform === 'bilibili') {
      if (classified.targetKind === 'live') {
        const post = await bili.parseLive(classified)
        return { post, link, expandedUrl: expanded }
      }
      if (classified.targetKind === 'profile') {
        const post = await bili.parseProfile(classified)
        return { post, link, expandedUrl: expanded }
      }
      if (classified.targetKind === 'video') {
        const post = await bili.parseVideo(classified, { maxMB: s.maxMB })
        return { post, link, expandedUrl: expanded }
      }
      throw new Error('没认出这条 B 站链接（支持投稿视频、直播间和 UP 主主页）')
    }

    if (classified.targetKind === 'unknown') {
      throw new Error('没认出这条抖音链接（支持视频、图集、直播间和作者主页）')
    }

    const post = await parseDouyin(classified, {
      cookie: s.douyinCookie || '',
      fetchImpl,
    })
    log?.debug?.(`已解析抖音${post.kind}：${post.contentId || post.url}`)
    return { post, link, expandedUrl: expanded }
  }

  /** 按平台路由拉取热评，返回 { ok, items, riskControl?, message? }。 */
  async function comments(post, { count = 10 } = {}) {
    const s = settings?.() || {}
    if (!post || !post.platform) return { ok: false, message: '缺少作品信息，没法读评论' }
    if (post.kind === 'live' || post.kind === 'profile') {
      return { ok: false, message: `${post.kind === 'live' ? '直播间' : '作者主页'}没有作品评论区` }
    }
    if (post.platform === 'bilibili') return await bili.fetchComments(post, { count })
    return await fetchDouyinComments(post, { count, cookie: s.douyinCookie || '', fetchImpl })
  }

  /** 拉取免费字幕（目前 B 站提供公开字幕）。 */
  async function subtitle(post) {
    if (!post || post.platform !== 'bilibili' || post.kind !== 'video') return ''
    return await bili.fetchSubtitle(post)
  }

  return { resolve, comments, subtitle }
}
