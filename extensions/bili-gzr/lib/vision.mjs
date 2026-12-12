// 看画面：从 B 站流按时间点抽帧，交给标准 api.ask 视觉模型描述画面。
// 零 __lib、零 fork 私有依赖：优先用宿主 api.core.media.ffmpegPath() 和 api.core.listModels()，缺失时优雅降级。

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { UA } from './bili-api.mjs'
import { assertPublicUrl } from './util.mjs'

const EXE = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'
// ffmpeg 走系统代理时需要把 httpproxy 放进白名单，否则报 Protocol 'httpproxy' not on whitelist
const PROTOCOLS = 'http,https,tcp,tls,crypto,httpproxy'
const PROXY_KEY = /^(https?|all|no)_proxy$/i
const VISION_SYSTEM = '你在看一个视频的若干张截图。只写画面上确实能看到的东西：场景、人物、物体、动作、画面里的文字 / 字幕条 / 贴纸。不要猜剧情，不要编造没出现的内容，不要发表感想。用 3~6 句中文写。'

/** ffmpeg 探测：用户配置 > 宿主 api.core.media.ffmpegPath() > PATH > 常见路径。 */
export function findFfmpeg(configured = '', { hostFfmpeg = '', pathEnv = process.env.PATH || '', exists = existsSync } = {}) {
  const sep = process.platform === 'win32' ? ';' : ':'
  const cands = []
  const own = String(configured || '').trim()
  if (own) cands.push(own)
  const host = String(hostFfmpeg || '').trim()
  if (host) cands.push(host)
  for (const d of String(pathEnv).split(sep)) if (d && d.trim()) cands.push(join(d.trim(), EXE))
  if (process.platform === 'win32') cands.push('C:\\ffmpeg\\bin\\ffmpeg.exe', 'C:\\Program Files\\ffmpeg\\bin\\ffmpeg.exe')
  else cands.push('/usr/bin/ffmpeg', '/usr/local/bin/ffmpeg', '/opt/homebrew/bin/ffmpeg')
  for (const c of cands) { try { if (exists(c)) return c } catch {} }
  return ''
}

/** 抽帧时间点（秒）：跳过开头结尾各 5%，中间均匀铺开。 */
export function frameTimes(durationSec, count) {
  const d = Number(durationSec) || 0
  if (!Number.isFinite(d) || !(d > 0)) return []
  const n = Math.max(1, Math.min(12, Math.round(Number(count) || 6)))
  const out = []
  for (let i = 0; i < n; i++) {
    const p = n === 1 ? 0.5 : 0.05 + (0.9 * i) / (n - 1)
    out.push(Math.min(Math.max(0, Math.round(d * p)), Math.max(0, Math.floor(d) - 1)))
  }
  return [...new Set(out)]
}

/** 优先 H.264、短边不低于 480、带宽最低的一路流。 */
export function pickVideoStream(list = []) {
  const ok = (list || []).filter((v) => v && v.baseUrl)
  if (!ok.length) return null
  const avc = ok.filter((v) => /^avc/i.test(String(v.codecs || '')))
  const pool = avc.length ? avc : ok
  const decent = pool.filter((v) => Math.min(Number(v.width) || 0, Number(v.height) || 0) >= 480)
  return (decent.length ? decent : pool).slice().sort((a, b) => (a.bandwidth || 0) - (b.bandwidth || 0))[0] || null
}

export function hasProxy(env = process.env) {
  return Object.keys(env || {}).some((k) => PROXY_KEY.test(k))
}

export function withoutProxy(env = process.env) {
  const out = {}
  for (const [k, v] of Object.entries(env || {})) if (!PROXY_KEY.test(k)) out[k] = v
  return out
}

export function frameArgs(url, at, { width = 512, timeoutMs = 15000 } = {}) {
  return [
    '-hide_banner', '-loglevel', 'error', '-nostdin',
    '-headers', `Referer: https://www.bilibili.com/\r\nUser-Agent: ${UA}\r\n`,
    '-rw_timeout', String(timeoutMs * 1000),
    '-protocol_whitelist', PROTOCOLS,
    '-ss', String(at), '-i', url,
    '-frames:v', '1', '-an', '-vf', `scale=${width}:-2`,
    '-q:v', '3', '-f', 'image2', '-c:v', 'mjpeg', 'pipe:1',
  ]
}

const shortErr = (s) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, 300)

function grabOnce(spawnImpl, ffmpeg, url, at, { width, timeoutMs, maxBytes, env }) {
  return new Promise((resolve) => {
    let settled = false
    let timer
    let timedOut = false
    let stderr = ''
    const finish = (buf) => { if (!settled) { settled = true; clearTimeout(timer); resolve({ buf, timedOut, stderr }) } }
    let proc
    try {
      proc = spawnImpl(ffmpeg, frameArgs(url, at, { width, timeoutMs }), { windowsHide: true, ...(env ? { env } : {}) })
    } catch {
      return finish(null)
    }
    const out = []
    let bytes = 0
    const stop = () => { try { proc.kill() } catch {} finish(null) }
    timer = setTimeout(() => { timedOut = true; stop() }, timeoutMs)
    proc.stdout.on('data', (d) => {
      if (settled) return
      bytes += d.length
      if (bytes > maxBytes) return stop()
      out.push(d)
    })
    proc.stderr.on('data', (d) => { stderr = (stderr + String(d)).slice(-800) })
    proc.on('error', () => { clearTimeout(timer); finish(null) })
    proc.on('close', (code) => {
      clearTimeout(timer)
      const buf = Buffer.concat(out)
      finish(code === 0 && buf.length > 500 && buf[0] === 0xff && buf[1] === 0xd8 ? buf : null)
    })
  })
}

/** 从流里抽一帧（JPEG）。代理失败时自动直连重试一次，绝不抛。 */
export async function grabFrame(ffmpeg, url, at, { width = 512, timeoutMs = 15000, maxBytes = 2 * 1024 * 1024, log = null, env = process.env, spawnImpl = spawn } = {}) {
  const first = await grabOnce(spawnImpl, ffmpeg, url, at, { width, timeoutMs, maxBytes, env })
  if (first.buf) return first.buf
  if (!first.timedOut && hasProxy(env)) {
    const second = await grabOnce(spawnImpl, ffmpeg, url, at, { width, timeoutMs, maxBytes, env: withoutProxy(env) })
    if (second.buf) return second.buf
    log?.debug?.('抽帧失败（直连也失败）：', shortErr(second.stderr) || '没有输出')
    return null
  }
  log?.debug?.('抽帧失败：', shortErr(first.stderr) || '没有输出')
  return null
}

/**
 * 软探测选定模型是否能看图：true = 支持，false = 明确不支持，null = 未知（按现状照发）。
 * 缺失 listModels 时优雅降级为 null，不报错。
 */
export async function probeCanSee({ listModels, config, target = null, includeVisionModel = false } = {}) {
  const hasTarget = Boolean(target && target.provider && target.model)
  if (!hasTarget) {
    const v = config?.model?.vision
    if (v === 'on') return true
    if (v === 'off') return false
    const vm = config?.model?.visionModel
    if (includeVisionModel && vm && typeof vm === 'object' && String(vm.provider || '').trim() && String(vm.model || '').trim()) {
      return true
    }
  }
  const t = hasTarget
    ? target
    : (config?.model?.provider && config?.model?.model ? { provider: config.model.provider, model: config.model.model } : null)
  if (!t || typeof listModels !== 'function') return null
  try {
    const models = await listModels()
    const hit = Array.isArray(models) ? models.find((m) => m && m.provider === t.provider && m.model === t.model) : null
    if (!hit) return null
    if (typeof hit.vision === 'boolean') return hit.vision
    if (Array.isArray(hit.inputModalities)) return hit.inputModalities.includes('image')
    return null
  } catch {
    return null
  }
}

/** 通过标准 api.ask 把抽取的帧转成画面文字描述。 */
export async function describeFrames({ ask, info, frames, model = null, prompt = '', maxTokens = 1000 } = {}) {
  if (typeof ask !== 'function' || !frames?.length) return ''
  const images = frames.map((f) => ({ data: f.toString('base64'), mediaType: 'image/jpeg' }))
  const text = await ask({
    ...(model && model.provider && model.model ? { model } : {}),
    system: VISION_SYSTEM,
    text: prompt || `这些截图来自视频《${info.title}》（UP主 ${info.author || '?'}，时长 ${Math.round(Number(info.duration) || 0)} 秒），按时间先后排列，大致分布在全片 5%~95% 的位置。\n把它们当成「我看到了什么」如实记下来。`,
    images,
    maxTokens: maxTokens || 1000,
    temperature: 0.3,
  })
  return String(text || '').trim()
}

export function visionState(cfg, { hostFfmpeg = '' } = {}) {
  const ffmpeg = findFfmpeg(cfg && cfg.ffmpegPath, { hostFfmpeg })
  return { enabled: Boolean(cfg && cfg.vision), ffmpeg, ready: Boolean(cfg && cfg.vision && ffmpeg) }
}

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

export function windowAt(windows, sec) {
  const ms = Math.max(0, Number(sec) || 0) * 1000
  if (!windows || !windows.length) return null
  return windows.find((w) => ms >= w.startMs && ms < w.endMs) || windows[windows.length - 1]
}

/** 看画面主流程：取流 → 抽帧 → 视觉描述。 */
export async function lookWithVision({ ask, api, info, getSettings, getConfig, listModels, hostFfmpeg = '', log, model = null, deps = {} } = {}) {
  const empty = { text: '', frames: [] }
  const full = typeof getConfig === 'function' ? getConfig() : {}
  const c = (typeof getSettings === 'function' ? getSettings() : null) || full?.bili || {}
  if (!c.vision || !api || typeof api.playurl !== 'function') return empty
  if (!info || !info.cid) return empty
  const ffmpeg = (deps.findFfmpeg || findFfmpeg)(c.ffmpegPath, { hostFfmpeg })
  if (!ffmpeg) {
    log?.debug?.('看画面跳过：没找到 ffmpeg')
    return empty
  }
  const assertUrl = deps.assertPublicUrl || assertPublicUrl
  const target = model && model.provider && model.model ? model : null
  const frames = []
  try {
    const canSee = deps.canSeeImages
      ? await deps.canSeeImages(target)
      : await probeCanSee({ listModels, config: full, target, includeVisionModel: !target })
    if (canSee === false) {
      log?.debug?.('B 站抽帧跳过：当前没有能看图的模型')
      return empty
    }
    const pu = await api.playurl({ bvid: info.bvid, aid: info.aid, cid: info.cid })
    const stream = pickVideoStream(pu && pu.video)
    const windows = stream ? [] : progressiveWindows(pu && pu.durl)
    if (stream) await assertUrl(stream.baseUrl)
    else if (windows.length) await assertUrl(windows[0].url)
    else {
      log?.debug?.('看画面跳过：拿不到可抽帧的流地址')
      return empty
    }
    const covered = windows.length ? windows[windows.length - 1].endMs : Infinity
    const span = Number.isFinite(covered) ? Math.min(Number(info.duration) || 0, covered / 1000) : Number(info.duration)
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
        at = Math.max(0, t - win.startMs / 1000)
        await assertUrl(url)
      }
      const buf = await (deps.grabFrame || grabFrame)(ffmpeg, url, at, { timeoutMs: Math.min(15000, remaining), log })
      if (buf) frames.push({ sec: t, buf })
    }
    if (!frames.length) {
      log?.debug?.('看画面跳过：一帧都没抽出来')
      return empty
    }
    const text = await (deps.describeFrames || describeFrames)({ ask, info, frames, model: target })
    return { text: String(text || '').trim(), frames }
  } catch (error) {
    log?.debug?.('看画面失败，退回文字：', error.message)
    return { text: '', frames }
  }
}
