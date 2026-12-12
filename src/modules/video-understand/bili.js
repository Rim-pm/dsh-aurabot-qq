// video-understand 自带的 B 站只读客户端 + 抽帧工具。
//
// 本 fork 的 B 站代码在 extensions/bili-observer/bili/*（观察者扩展），内核没有 src/bili/；
// 扩展文件顶层用 globalThis.aurabot.lib 取核心模块，而内置模块在 setup 前就被静态 import，
// 那时 lib 还没注入，直接依赖扩展会在启动时炸。这里只把视频理解用得到的只读部分
// （view / playurl / subtitle / resolveShort + 抽帧 + 画面描述）收进模块内，不产生任何写操作。
//
// 逻辑与 extensions/bili-observer/bili/{api,vision}.js 保持一致；改那边时留意同步。

import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { askModel } from '../../core/llm.js'

export const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36'
const MIXIN = [46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52]

/** 把用户粘贴的 Cookie 解析成键值；只认 B 站用得到的几个。 */
export function parseCookie(raw) {
  const out = {}
  for (const part of String(raw || '').split(/;\s*/)) {
    const i = part.indexOf('=')
    if (i <= 0) continue
    const k = part.slice(0, i).trim()
    if (['SESSDATA', 'bili_jct', 'DedeUserID', 'buvid3', 'buvid4', 'DedeUserID__ckMd5', 'sid'].includes(k)) out[k] = part.slice(i + 1).trim()
  }
  return out
}

/** WBI 签名：按 mixin 表从两段 key 里取出 32 位，参数排序后连上它取 md5。 */
export function wbiSign(params, imgKey, subKey, now = Date.now()) {
  const raw = imgKey + subKey
  const mixin = MIXIN.map((i) => raw[i]).join('').slice(0, 32)
  const p = { ...params, wts: Math.round(now / 1000) }
  const query = Object.keys(p).sort().map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(String(p[k]).replace(/[!'()*]/g, ''))}`).join('&')
  return query + '&w_rid=' + createHash('md5').update(query + mixin).digest('hex')
}

/** 从链接或文字里认出视频号：BV 号、av 号、b23.tv 短链（短链要先跳转）。 */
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

/** B 站只读客户端（视频信息 / 播放流 / 字幕 / 短链解析）。 */
export function createBiliApi({ getCookie, log, fetchImpl = fetch }) {
  let wbi = null // { img, sub, at }
  let buvid = ''

  function cookieHeader() {
    const c = parseCookie(getCookie())
    if (!c.buvid3 && buvid) c.buvid3 = buvid
    return Object.entries(c).map(([k, v]) => `${k}=${v}`).join('; ')
  }

  async function req(url, { method = 'GET', timeoutMs = 20000, signal } = {}) {
    const headers = { 'user-agent': UA, referer: 'https://www.bilibili.com/', origin: 'https://www.bilibili.com', cookie: cookieHeader() }
    const timeout = AbortSignal.timeout(timeoutMs)
    const r = await fetchImpl(url, { method, headers, signal: signal ? AbortSignal.any([signal, timeout]) : timeout })
    const j = await r.json().catch(() => ({ code: r.status, message: 'HTTP ' + r.status }))
    if (j.code !== 0) {
      const e = new Error(`B 站返回 ${j.code}${j.message ? '：' + j.message : ''}`)
      e.code = j.code
      throw e
    }
    return j.data
  }

  /** 没有 buvid3 时申请一个（搜索等接口没有它会被风控）。 */
  async function ensureBuvid() {
    if (buvid || parseCookie(getCookie()).buvid3) return
    try {
      const d = await req('https://api.bilibili.com/x/frontend/finger/spi')
      buvid = d.b_3 || ''
    } catch (error) {
      log?.debug?.('申请 buvid 失败：', error.message)
    }
  }

  /** 登录状态 + WBI 签名用的 key（没登录也能拿到 key）。 */
  async function nav() {
    const headers = { 'user-agent': UA, referer: 'https://www.bilibili.com/', cookie: cookieHeader() }
    const r = await fetchImpl('https://api.bilibili.com/x/web-interface/nav', { headers, signal: AbortSignal.timeout(15000) })
    const j = await r.json()
    const d = j.data || {}
    const key = (u) => String(u || '').split('/').pop().split('.')[0]
    if (d.wbi_img) wbi = { img: key(d.wbi_img.img_url), sub: key(d.wbi_img.sub_url), at: Date.now() }
    return { isLogin: Boolean(d.isLogin), uname: d.uname || '', mid: d.mid || 0 }
  }

  async function signed(base, params) {
    if (!wbi || Date.now() - wbi.at > 6 * 3600_000) await nav()
    if (!wbi) throw new Error('拿不到 B 站的签名 key')
    return base + '?' + wbiSign(params, wbi.img, wbi.sub)
  }

  /** 视频信息。 */
  async function view({ bvid, aid }) {
    await ensureBuvid()
    const d = await req(await signed('https://api.bilibili.com/x/web-interface/wbi/view', bvid ? { bvid } : { aid }))
    return {
      bvid: d.bvid, aid: d.aid, cid: d.cid, title: d.title, desc: String(d.desc || '').slice(0, 600), author: d.owner?.name, authorMid: d.owner?.mid,
      play: d.stat?.view || 0, like: d.stat?.like || 0, reply: d.stat?.reply || 0, pubdate: (d.pubdate || 0) * 1000, duration: d.duration, tname: d.tname,
    }
  }

  /** DASH / 渐进式音视频流地址，视频流给 ffmpeg 定位抽帧。 */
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

  /** 字幕全文（优先中文；AI 字幕要登录才有）。拿不到返回 ''。 */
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

  /** b23.tv 短链跳一下拿到真实地址。 */
  async function resolveShort(url) {
    const r = await fetchImpl(url, { redirect: 'manual', headers: { 'user-agent': UA }, signal: AbortSignal.timeout(10000) })
    return r.headers.get('location') || ''
  }

  return { cookieHeader, ensureBuvid, signed, nav, view, playurl, subtitle, resolveShort }
}

/* ---------------- 抽帧 ---------------- */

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

/** 挑一路流来抽帧：优先 H.264（兼容性最好）、短边不低于 480、带宽最低的那路。 */
export function pickVideoStream(list = []) {
  const ok = (list || []).filter((v) => v && v.baseUrl)
  if (!ok.length) return null
  const avc = ok.filter((v) => /^avc/i.test(String(v.codecs || '')))
  const pool = avc.length ? avc : ok
  const decent = pool.filter((v) => Math.min(Number(v.width) || 0, Number(v.height) || 0) >= 480)
  return (decent.length ? decent : pool).slice().sort((a, b) => (a.bandwidth || 0) - (b.bandwidth || 0))[0] || null
}

// ffmpeg 默认会读 HTTP_PROXY / HTTPS_PROXY 走系统代理。白名单里少了 httpproxy 时，
// ffmpeg 直接报「Protocol 'httpproxy' not on whitelist」打不开输入 —— 一个字节都抽不到。
const PROTOCOLS = 'http,https,tcp,tls,crypto,httpproxy'

const PROXY_KEY = /^(https?|all|no)_proxy$/i

/** 环境变量里有没有代理设置（ffmpeg 会自动用它）。 */
export function hasProxy(env = process.env) {
  return Object.keys(env || {}).some((k) => PROXY_KEY.test(k))
}

/** 复制一份去掉代理的环境变量：系统代理连不上 CDN 时直连重试。 */
export function withoutProxy(env = process.env) {
  const out = {}
  for (const [k, v] of Object.entries(env || {})) if (!PROXY_KEY.test(k)) out[k] = v
  return out
}

/** 抽一帧的 ffmpeg 参数。 */
export function frameArgs(url, at, { width = 512, timeoutMs = 15000 } = {}) {
  return [
    '-hide_banner', '-loglevel', 'error', '-nostdin',
    // B 站 CDN 要 Referer，否则 403
    '-headers', `Referer: https://www.bilibili.com/\r\nUser-Agent: ${UA}\r\n`,
    '-rw_timeout', String(timeoutMs * 1000),
    '-protocol_whitelist', PROTOCOLS,
    '-ss', String(at), '-i', url,
    '-frames:v', '1', '-an', '-vf', `scale=${width}:-2`,
    '-q:v', '3', '-f', 'image2', '-c:v', 'mjpeg', 'pipe:1',
  ]
}

const shortErr = (s) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, 300)

/** 抽一次帧。返回 { buf, timedOut, stderr }，不抛。 */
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
    } catch (error) {
      return finish(null)
    }
    const out = []
    let bytes = 0
    const stop = () => { try { proc.kill() } catch (error) {} finish(null) }
    timer = setTimeout(() => { timedOut = true; stop() }, timeoutMs)
    proc.stdout.on('data', (d) => {
      if (settled) return
      bytes += d.length
      if (bytes > maxBytes) return stop()
      out.push(d)
    })
    // stderr 只留最后一小段：失败原因（403 / 白名单 / 连不上）要能进日志
    proc.stderr.on('data', (d) => { stderr = (stderr + String(d)).slice(-800) })
    proc.on('error', () => { clearTimeout(timer); finish(null) })
    proc.on('close', (code) => {
      clearTimeout(timer)
      const buf = Buffer.concat(out)
      finish(code === 0 && buf.length > 500 && buf[0] === 0xff && buf[1] === 0xd8 ? buf : null)
    })
  })
}

/**
 * 从流里抽一帧（JPEG）。失败返回 null，不抛。
 * 设了系统代理但代理连不上 B 站 CDN 时，没超时就直连再试一次（代理走不通很常见，直连多半能行）。
 */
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

/* ---------------- 画面描述 ---------------- */

const SYSTEM = '你在看一个视频的若干张截图。只写画面上确实能看到的东西：场景、人物、物体、动作、画面里的文字 / 字幕条 / 贴纸。不要猜剧情，不要编造没出现的内容，不要发表感想。用 3~6 句中文写。'

/** 把几帧交给视觉模型，换一段画面描述。model/prompt/maxTokens 为可选覆盖，不传时用默认。 */
export async function describeFrames(dsh, { info, frames, cfg, model, prompt, maxTokens }) {
  const images = frames.map((f) => ({ data: f.toString('base64'), mediaType: 'image/jpeg' }))
  const text = await askModel(dsh, {
    cfg,
    module: 'bili-vision',
    ...(model && model.provider && model.model ? { model } : {}),
    system: SYSTEM,
    text: prompt || `这些截图来自视频《${info.title}》（UP主 ${info.author || '?'}，时长 ${Math.round(Number(info.duration) || 0)} 秒），按时间先后排列，大致分布在全片 5%~95% 的位置。\n把它们当成「我看到了什么」如实记下来。`,
    images,
    maxTokens: maxTokens || 1000,
    temperature: 0.3,
  })
  return String(text || '').trim()
}
