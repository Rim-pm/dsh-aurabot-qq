const __lib = globalThis.aurabot.lib // 插件内部源码（复制出来后靠它找到插件里的文件）
// 看画面：从 B 站 DASH 流里按时间点抽几帧，交给视觉模型描述画面。
//
// ffmpeg 直接读取 CDN 流并定位抽帧；下载量和耗时取决于视频与 CDN 的 seek 支持。
// 没开开关 / 没 ffmpeg / 没 cid / 流地址取不到 / 没有能看图的模型（聊天模型看不见、也没配识图模型）时跳过，
// 不影响原来「标题 + 简介 + 字幕 + 热评」的文本流程。

const { canSeeImages, canUnderstandImages } = __lib('core/llm.js')
const { findFfmpeg } = __lib('core/img.js')
const { assertPublicUrl } = __lib('core/net.js')
const {
  frameTimes, pickVideoStream, hasProxy, withoutProxy, frameArgs, grabFrame, describeFrames,
} = __lib('modules/video-understand/bili.js')

// 抽帧与画面描述工具已经与 video-understand/bili.js 共享；这里保留导出，原有引用不受影响
export {
  findFfmpeg, frameTimes, pickVideoStream, hasProxy, withoutProxy, frameArgs, grabFrame, describeFrames,
}

/** 面板用：开关 + ffmpeg 找到了没。 */
export function visionState(biliCfg) {
  const ffmpeg = findFfmpeg(biliCfg && biliCfg.ffmpegPath)
  return { enabled: Boolean(biliCfg && biliCfg.vision), ffmpeg, ready: Boolean(biliCfg && biliCfg.vision && ffmpeg) }
}

/**
 * 没有 DASH 时用渐进式 MP4（durl）的几段来抽帧：每段带 length（毫秒），按顺序拼起来是全片。
 * 返回 [{ url, startMs, endMs }]；length 未知时这一段算到结尾。
 */
export function progressiveWindows(list = []) {
  let start = 0
  const out = []
  for (const x of list || []) {
    if (!x || !x.url) continue
    const lenMs = Number(x.length) || 0
    out.push({ url: x.url, startMs: start, endMs: lenMs > 0 ? start + lenMs : Infinity })
    if (!(lenMs > 0)) break
    start += lenMs
  }
  return out
}

/** 第 sec 秒落在哪一段 durl 里。 */
export function windowAt(windows, sec) {
  const ms = Math.max(0, Number(sec) || 0) * 1000
  if (!windows || !windows.length) return null
  return windows.find((w) => ms >= w.startMs && ms < w.endMs) || windows[windows.length - 1]
}

/**
 * 看画面主流程：取流 → 抽帧 → 视觉描述。
 * 返回 { text, frames }：text 是画面描述（不可用时为空串），frames 是 [{sec, buf}] 抽到的帧
 * （调用方可以存下来当截图用；关掉看画面时两个都为空）。
 */
export async function lookWithVision({ dsh, api, info, getConfig, log, model, deps = {} }) {
  const empty = { text: '', frames: [] }
  const full = getConfig()
  const c = (full && full.bili) || {}
  if (!c.vision || !dsh || !api || typeof api.playurl !== 'function') return empty
  if (!info || !info.cid) return empty
  const ffmpeg = (deps.findFfmpeg || findFfmpeg)(c.ffmpegPath)
  if (!ffmpeg) {
    log?.debug('看画面跳过：没找到 ffmpeg')
    return empty
  }
  const assertUrl = deps.assertPublicUrl || assertPublicUrl
  const target = model && model.provider && model.model ? model : null
  const frames = []
  try {
    // 指定了模型（刷 B 站时单独选过）就按那个模型判断能不能看图；
    // 没指定才走 canUnderstandImages：它会先看「识图模型」有没有单独配（配了就等于能看图）。
    const canSee = deps.canSeeImages || (target ? canSeeImages : canUnderstandImages)
    if (await canSee(dsh, full, target) === false) {
      log?.debug('B 站抽帧跳过：当前没有能看图的模型')
      return empty
    }
    const pu = await api.playurl({ bvid: info.bvid, aid: info.aid, cid: info.cid })
    // 优先 DASH；很多账号 / 视频只回 durl（渐进式 MP4），这时按段落定位照样能抽帧。
    const stream = pickVideoStream(pu && pu.video)
    const windows = stream ? [] : progressiveWindows(pu && pu.durl)
    if (stream) await assertUrl(stream.baseUrl)
    else if (windows.length) await assertUrl(windows[0].url)
    else {
      log?.debug('看画面跳过：拿不到可抽帧的流地址')
      return empty
    }
    // durl 有时只覆盖前面一段（常见：一段 MP4 十几分钟），在这一段里均匀抽，别把时间点丢到没覆盖的地方。
    const covered = windows.length ? windows[windows.length - 1].endMs : Infinity
    const span = Number.isFinite(covered) ? Math.min(Number(info.duration) || 0, covered / 1000) : Number(info.duration)
    // 整段抽帧最多 60 秒，避免坏流按帧数倍增等待时间。
    const deadline = Date.now() + 60_000
    for (const t of frameTimes(span > 0 ? span : info.duration, c.visionFrames)) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) break
      let url = stream && stream.baseUrl
      let at = t
      if (!url) {
        const win = windowAt(windows, t)
        if (!win) continue
        url = win.url
        at = Math.max(0, t - win.startMs / 1000) // 段内相对时间
        await assertUrl(url)
      }
      const buf = await (deps.grabFrame || grabFrame)(ffmpeg, url, at, { timeoutMs: Math.min(15000, remaining), log })
      if (buf) frames.push({ sec: t, buf })
    }
    if (!frames.length) {
      log?.debug('看画面跳过：一帧都没抽出来')
      return empty
    }
    const text = await (deps.describeFrames || describeFrames)(dsh, { info, frames: frames.map((f) => f.buf), cfg: full, model: target })
    return { text: String(text || '').trim(), frames }
  } catch (error) {
    log?.debug('看画面失败，退回文字：', error.message)
    return { text: '', frames }
  }
}
