// 软依赖 video-understand 桥接：B 站优先拉免费字幕，其余走宿主 ASR / 抽帧理解，缺失时不阻塞安装。

import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { REFERER } from './links.mjs'
import { grabAnyToFile, mmss } from './media.mjs'

/** 现取 video-understand 导出（不长期缓存，尊重宿主热重载或开关）。 */
export function getVideoUnderstand(api) {
  try {
    const mod = api?.use?.('video-understand')
    return mod && typeof mod.understand === 'function' ? mod : null
  } catch {
    return null
  }
}

/** 供面板自检卡读取的 video-understand 可用状态。 */
export function understandStatus(api) {
  const vu = getVideoUnderstand(api)
  if (!vu) return { available: false, status: null }
  try {
    return { available: true, status: typeof vu.status === 'function' ? vu.status() : { enabled: true } }
  } catch {
    return { available: true, status: null }
  }
}

/**
 * 获取视频文字稿：
 * 1) 图集 / 直播 / 主页直接返回可读提示；
 * 2) B 站先免费拉字幕（无需 video-understand）；
 * 3) 其余走软依赖 video-understand：若传入已落盘的 localVideoPath，直接传给
 *    vu.understand({ path: localVideoPath }) 跳过重复下载与直链过期风险；
 *    B 站无本地文件传视频 URL，抖音无本地文件带 Referer 流式落盘临时文件并在 finally 清理。
 */
export async function transcribePost({ api, post, resolver, settings, localVideoPath = '', fetchImpl = fetch } = {}) {
  if (!post) return { ok: false, message: '缺少作品信息' }
  if (post.kind === 'image_album') return { ok: false, message: '这是图集，没有声音可以转' }
  if (post.kind === 'live' || post.kind === 'profile') {
    return { ok: false, message: `${post.kind === 'live' ? '直播间' : '作者主页'}没法提取文字稿` }
  }

  const dur = mmss(Number(post.durationMs) || 0)

  // B 站免费字幕优先：零模型开销，即使未启用 video-understand 也能用
  if (post.platform === 'bilibili' && typeof resolver?.subtitle === 'function') {
    const sub = await resolver.subtitle(post).catch(() => '')
    if (sub && String(sub).trim()) {
      return { ok: true, body: String(sub).trim(), source: 'subtitle', dur }
    }
  }

  const vu = getVideoUnderstand(api)
  if (!vu) {
    return {
      ok: false,
      missingModule: true,
      message: '未启用内置模块「视频理解（video-understand）」，无法进行语音转写；请在面板「已安装」页开启它（B 站自带字幕的视频无需开启也能直接读稿）',
    }
  }

  // 草稿箱已有落盘本地视频时直接本地转写，免去二次下载与 CDN 直链过期问题
  const localPath = String(localVideoPath || '').trim()
  if (localPath && existsSync(localPath)) {
    const r = await vu.understand({ path: localPath }, { preferSubtitle: false, preferAsr: true })
    const body = String(r?.transcript?.text || r?.visual?.description || '').trim()
    if (!body) return { ok: false, message: '这个视频里没识别出人声（可能只有 BGM）' }
    const source = r?.transcript?.text ? (r.transcript.source || 'asr') : 'frames'
    return { ok: true, body, source, dur: dur || mmss((Number(r?.meta?.durationSec) || 0) * 1000) }
  }

  if (post.platform === 'bilibili') {
    const r = await vu.understand(post.url, { preferSubtitle: true, preferAsr: true })
    const body = String(r?.transcript?.text || r?.visual?.description || '').trim()
    if (!body) return { ok: false, message: '这个视频里没识别出人声（可能只有 BGM）' }
    const source = r?.transcript?.text ? (r.transcript.source || 'asr') : 'frames'
    return { ok: true, body, source, dur: dur || mmss((Number(r?.meta?.durationSec) || 0) * 1000) }
  }

  const vUrls = post.media?.video?.urls || (post.media?.video?.url ? [post.media.video.url] : [])
  if (!vUrls.length) {
    return { ok: false, message: '没取到播放地址（可能要登录才能看，或者这条已经失效）' }
  }

  const cap = Math.max(1, Number(settings?.maxMB) || 200) * 1024 * 1024
  const tmpDir = api.dataDir('_tmp_asr')
  mkdirSync(tmpDir, { recursive: true })
  const tmpFile = join(tmpDir, `dy-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.mp4`)

  try {
    await grabAnyToFile(vUrls, tmpFile, {
      referer: REFERER.douyin,
      cookie: String(settings?.douyinCookie || ''),
      timeoutMs: 120000,
      maxBytes: cap,
      fetchImpl,
    })

    const r = await vu.understand({ path: tmpFile }, { preferSubtitle: false, preferAsr: true })
    const body = String(r?.transcript?.text || r?.visual?.description || '').trim()
    if (!body) return { ok: false, message: '这个视频里没识别出人声（可能只有 BGM）' }
    const source = r?.transcript?.text ? (r.transcript.source || 'asr') : 'frames'
    return { ok: true, body, source, dur: dur || mmss((Number(r?.meta?.durationSec) || 0) * 1000) }
  } finally {
    try { rmSync(tmpFile, { force: true }) } catch {}
  }
}
