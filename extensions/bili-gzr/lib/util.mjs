// 基础纯工具：原子 JSON 读写、小时窗、谷时判定、轻量出站清洗、CDN SSRF 校验、Cookie 与关键词解析。
// 完全零外部依赖，不碰宿主私有源码。

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { dirname, join } from 'node:path'

// ---------- 文件与 JSON ----------

export function ensureDir(dir) {
  mkdirSync(dir, { recursive: true })
  return dir
}

export function readJson(file, fallback) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return typeof fallback === 'function' ? fallback() : fallback
  }
}

export function writeJson(file, data) {
  const dir = dirname(file)
  ensureDir(dir)
  // 同目录临时文件 + rename，避免并发读或崩溃时写坏状态文件
  const tmp = join(dir, `.tmp.${process.pid}.${Math.random().toString(36).slice(2, 8)}`)
  try {
    writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8')
    renameSync(tmp, file)
  } catch (err) {
    try { rmSync(tmp, { force: true }) } catch {}
    throw err
  }
}

// ---------- 小时窗 ----------

const DAY_HOURS = 24
const mod = (value, base) => ((value % base) + base) % base
const num = (value, fallback) => {
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

/** 小时窗口是否包含 at（只看本地小时，支持跨天区间；from === to 视为全天）。 */
export function inHourWindow(at, from, to) {
  const f = mod(Math.round(num(from, 0)), DAY_HOURS)
  const t = mod(Math.round(num(to, DAY_HOURS)), DAY_HOURS)
  if (f === t) return true
  const h = new Date(at).getHours()
  return f < t ? h >= f && h < t : h >= f || h < t
}

// ---------- 谷时判定 ----------

const TZ_OFFSET_MS = 8 * 3600_000
const pad2 = (n) => String(n).padStart(2, '0')

function beijingParts(ms) {
  const d = new Date(ms + TZ_OFFSET_MS)
  return { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate(), dow: d.getUTCDay() }
}

function beijingDayKey(ms) {
  const p = beijingParts(Number(ms))
  return `${p.y}-${pad2(p.m)}-${pad2(p.d)}`
}

function holidaySet(holidays) {
  const out = new Set()
  if (!Array.isArray(holidays)) return out
  for (const h of holidays) {
    const s = String(h ?? '').trim()
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) out.add(s)
  }
  return out
}

/** 北京时间工作日 09:00–12:00 / 14:00–18:00 为峰时（周末和法定节假日全天谷价）。 */
export function isPeak(date = new Date(), { holidays = [] } = {}) {
  const ms = date instanceof Date ? date.getTime() : Number(date)
  if (!Number.isFinite(ms)) return false
  const p = beijingParts(ms)
  if (p.dow === 0 || p.dow === 6) return false
  if (holidaySet(holidays).has(beijingDayKey(ms))) return false
  const hh = new Date(ms).getUTCHours()
  return (hh >= 1 && hh < 4) || (hh >= 6 && hh < 10)
}

/**
 * 判断是否因峰时跳过定时刷；支持传 settings（新）或直接传 globalConfig（兼容旧调用）。
 * 开关关闭或配置缺失返回 ''。
 */
export function offpeakSkipReason(settings, globalConfig, now = new Date()) {
  const enabled = settings?.offpeak === true || globalConfig?.bili?.offpeak === true || settings?.bili?.offpeak === true
  if (!enabled) return ''
  const g = globalConfig || settings
  const holidays = Array.isArray(g?.cost?.offPeakHolidays)
    ? g.cost.offPeakHolidays
    : Array.isArray(g?.offpeak?.holidays)
      ? g.offpeak.holidays
      : []
  return isPeak(now, { holidays }) ? '峰时（北京时间工作日 09:00–12:00、14:00–18:00），等谷时再刷' : ''
}

// ---------- 文本清洗与沉默判定 ----------

const SILENCE_MARK_RE = /\[(?:沉默|silent|silence)\]/gi

export function isSilence(text) {
  const t = String(text || '').trim()
  if (t === '') return true
  return t.replace(SILENCE_MARK_RE, '').replace(/[\s\p{P}]/gu, '') === ''
}

const TOOL_PAIRED_PATTERNS = [
  /<[ \t\r\n]*[|｜]*[ \t\r\n]*d\s*s\s*m\s*l[ \t\r\n]*[|｜]+[\s\S]*?<[ \t\r\n]*\/[ \t\r\n]*[|｜]*[ \t\r\n]*d\s*s\s*m\s*l\b[^>]*>/gi,
  /<[ \t\r\n]*function_calls\b[^>]*>[\s\S]*?<[ \t\r\n]*\/[ \t\r\n]*function_calls\s*>/gi,
  /<[ \t\r\n]*invoke\b[^>]*>[\s\S]*?<[ \t\r\n]*\/[ \t\r\n]*invoke\s*>/gi,
  /<[ \t\r\n]*antml\s*:[^>]*>[\s\S]*?<[ \t\r\n]*\/\s*antml\s*:[^>]*>/gi,
  /<[ \t\r\n]*tool_call\b[^>]*>[\s\S]*?<[ \t\r\n]*\/[ \t\r\n]*tool_call\s*>/gi,
  /<[ \t\r\n]*\|[ \t\r\n]*thinking[ \t\r\n]*\|[ \t\r\n]*>[\s\S]*?<[ \t\r\n]*\|[ \t\r\n]*\/thinking[ \t\r\n]*\|[ \t\r\n]*>/gi,
  /<[ \t\r\n]*\|[ \t\r\n]*begin_of_thought[ \t\r\n]*\|[ \t\r\n]*>[\s\S]*?<[ \t\r\n]*\|[ \t\r\n]*end_of_thought[ \t\r\n]*\|[ \t\r\n]*>/gi,
]

const TOOL_LONE_PATTERNS = [
  /<[ \t\r\n]*\/?[ \t\r\n]*[|｜]*[ \t\r\n]*d\s*s\s*m\s*l\b[^>]*>?/gi,
  /<[ \t\r\n]*\/?[ \t\r\n]*(?:function_calls|invoke|parameter|tool_call)\b[^>]*\/?>/gi,
  /<[ \t\r\n]*\/?[ \t\r\n]*antml\s*:[^>]*>/gi,
  /<[ \t\r\n]*\|[ \t\r\n]*(?:thinking|\/thinking|begin_of_thought|end_of_thought)[ \t\r\n]*\|[ \t\r\n]*>[\s\S]*$/gi,
]

const REPLY_CONTROL_TAGS = /<\/?(?:voice|reply|at|poke|sticker|face|state|wait|close)\b[^>]*>/gi

/** 轻量剥离 DSML / 工具调用标签与回复控制标签；整段都是工具文字时触发 warn 并返回 ''。 */
export function cleanOutboundText(text, { warn } = {}) {
  const raw = String(text || '')
  if (!raw) return ''
  let clean = raw.replace(/[\u200b\ufeff]/g, '')
  let hitTool = false
  for (const re of TOOL_PAIRED_PATTERNS) {
    clean = clean.replace(re, () => { hitTool = true; return '' })
  }
  for (const re of TOOL_LONE_PATTERNS) {
    clean = clean.replace(re, () => { hitTool = true; return '' })
  }
  clean = clean.replace(SILENCE_MARK_RE, '').replace(REPLY_CONTROL_TAGS, '')
  if (hitTool && isSilence(clean)) {
    warn?.('模型输出整段都是工具调用文字，已拦下并按沉默处理')
    return ''
  }
  return clean.replace(/\n{3,}/g, '\n\n').trim()
}

// ---------- 会话退避鸭子类型 ----------

export function isSessionBackoff(err) {
  return Boolean(err && Number.isFinite(err.retryAt))
}

// ---------- B 站 CDN 公网 URL 校验（防 SSRF） ----------

function isPrivateIpv4(ip) {
  const o = String(ip || '').split('.').map(Number)
  if (o.length !== 4 || o.some((x) => !Number.isInteger(x) || x < 0 || x > 255)) return true
  const [a, b, c] = o
  return a === 0 || a === 10 || a === 127
    || (a === 100 && b >= 64 && b <= 127)
    || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || (a === 192 && b === 0 && (c === 0 || c === 2))
    || (a === 192 && b === 88 && c === 99)
    // 198.18.0.0/15 用于 Clash/mihomo fake-ip，放行避免代理用户抽帧全挂
    || (a === 198 && b === 51 && c === 100)
    || (a === 203 && b === 0 && c === 113)
    || a >= 224
}

const v4FromGroups = (hi, lo) => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`

function parseGroup(x) {
  if (!/^[0-9a-f]{1,4}$/.test(x)) return NaN
  return parseInt(x, 16)
}

function v6Groups(ip) {
  const s = String(ip || '').toLowerCase().split('%')[0]
  const parts = s.split('::')
  if (parts.length > 2) return null
  const head = parts[0] ? parts[0].split(':') : []
  const tail = parts.length === 2 ? (parts[1] ? parts[1].split(':') : []) : null
  if (tail === null) return head.length === 8 ? head.map(parseGroup) : null
  const fill = 8 - head.length - tail.length
  if (fill < 0) return null
  return [...head, ...Array(fill).fill('0'), ...tail].map(parseGroup)
}

const FAKE_IP6_PREFIX = [0xfdfe, 0xdcba, 0x9876, 0]
function isFakeIp6(g) {
  if (g[0] !== FAKE_IP6_PREFIX[0] || g[1] !== FAKE_IP6_PREFIX[1] || g[2] !== FAKE_IP6_PREFIX[2] || g[3] !== FAKE_IP6_PREFIX[3]) return false
  return !(g[4] === 0 && g[5] === 0 && g[6] === 0 && g[7] <= 3)
}

function isPrivateIpv6(g) {
  if (!g || g.some((x) => !Number.isInteger(x) || x < 0 || x > 0xffff)) return true
  if (g.every((x) => x === 0)) return true
  if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return true
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) {
    return isPrivateIpv4(v4FromGroups(g[6], g[7]))
  }
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) return true
  if (g[0] === 0x64 && g[1] === 0xff9b) return true
  if (g[0] === 0x2002) return true
  if (g[0] === 0x2001 && (g[1] === 0 || g[1] === 0xdb8)) return true
  if (isFakeIp6(g)) return false
  if ((g[0] & 0xfe00) === 0xfc00) return true
  if ((g[0] & 0xffc0) === 0xfe80) return true
  if ((g[0] & 0xff00) === 0xff00) return true
  return false
}

export function isPrivateIp(ip) {
  if (!ip) return true
  let s = String(ip).trim().toLowerCase().split('%')[0]
  if (!s) return true
  if (isIP(s) === 4) return isPrivateIpv4(s)
  if (s.includes('.')) {
    const m = s.match(/(\d{1,3}(?:\.\d{1,3}){3})$/)
    if (!m) return true
    const v4 = m[1].split('.').map(Number)
    if (v4.length !== 4 || v4.some((x) => !Number.isInteger(x) || x < 0 || x > 255)) return true
    s = s.slice(0, m.index) + (((v4[0] << 8) | v4[1]).toString(16)) + ':' + (((v4[2] << 8) | v4[3]).toString(16))
  }
  if (isIP(s) === 4) return isPrivateIpv4(s)
  return isPrivateIpv6(v6Groups(s))
}

export async function assertPublicUrl(url, { lookupImpl = lookup } = {}) {
  const u = new URL(url)
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('只允许 http / https')
  const host = u.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase()
  if (!host || host === 'localhost' || host.endsWith('.localhost')) throw new Error('不允许访问本机地址')
  const ips = isIP(host) ? [host] : (await lookupImpl(host, { all: true, verbatim: true })).map((x) => x.address)
  if (!ips.length || ips.some(isPrivateIp)) throw new Error('不允许访问内网地址')
}

// ---------- Cookie 与关键词 ----------

const BILI_COOKIE_KEYS = new Set(['SESSDATA', 'bili_jct', 'DedeUserID', 'buvid3', 'buvid4', 'DedeUserID__ckMd5', 'sid'])

export function parseCookie(raw) {
  const out = {}
  for (const part of String(raw || '').split(/;\s*/)) {
    const i = part.indexOf('=')
    if (i <= 0) continue
    const k = part.slice(0, i).trim()
    if (BILI_COOKIE_KEYS.has(k)) out[k] = part.slice(i + 1).trim()
  }
  return out
}

export function cookieValue(raw, key) {
  for (const part of String(raw || '').split(/;\s*/)) {
    const i = part.indexOf('=')
    if (i > 0 && part.slice(0, i).trim() === key) return part.slice(i + 1).trim()
  }
  return ''
}

export function buildBiliCookie({ sessdata = '', biliJct = '', buvid3 = '', buvid4 = '', dedeUserId = '' } = {}) {
  return [
    sessdata && `SESSDATA=${sessdata}`,
    biliJct && `bili_jct=${biliJct}`,
    buvid3 && `buvid3=${buvid3}`,
    buvid4 && `buvid4=${buvid4}`,
    dedeUserId && `DedeUserID=${dedeUserId}`,
  ].filter(Boolean).join('; ')
}

/** 兼容纯值、带前缀、整串粘贴，拆分出核心凭据、设备指纹及拼接好的 cookie 串。 */
export function splitBiliCookie({ sessdata = '', biliJct = '', cookie = '', buvid3 = '', buvid4 = '', dedeUserId = '' } = {}) {
  const a = String(sessdata || '').trim()
  const b = String(biliJct || '').trim()
  const isRaw = (v) => /(^|;\s*)(SESSDATA|bili_jct)=/.test(v)
  let s = isRaw(a) ? '' : a
  let j = isRaw(b) ? '' : b
  for (const v of [a, b]) {
    if (!isRaw(v)) continue
    s = cookieValue(v, 'SESSDATA') || s
    j = cookieValue(v, 'bili_jct') || j
  }
  if (!s && !j && cookie) {
    s = cookieValue(cookie, 'SESSDATA')
    j = cookieValue(cookie, 'bili_jct')
  }
  let b3 = String(buvid3 || '').trim()
  let b4 = String(buvid4 || '').trim()
  let uid = String(dedeUserId || '').trim()
  if (!b3 || !b4 || !uid) {
    for (const src of [cookie, isRaw(a) ? a : '', isRaw(b) ? b : ''].filter(Boolean)) {
      b3 ||= cookieValue(src, 'buvid3')
      b4 ||= cookieValue(src, 'buvid4')
      uid ||= cookieValue(src, 'DedeUserID')
    }
  }
  return {
    sessdata: s,
    biliJct: j,
    buvid3: b3,
    buvid4: b4,
    dedeUserId: uid,
    cookie: buildBiliCookie({ sessdata: s, biliJct: j, buvid3: b3, buvid4: b4, dedeUserId: uid }),
  }
}

export function parseKeywords(raw) {
  if (Array.isArray(raw)) return raw.map((x) => String(x || '').trim()).filter(Boolean)
  return String(raw || '').split(/[\r\n,，;；]+/).map((x) => x.trim()).filter(Boolean)
}

/** 仅供内部识图（judge.mjs）按文件头识别常见图片 MIME，不作为公共图床写入接口暴露。 */
export function detectImageMime(buf) {
  const b = buf instanceof Uint8Array ? buf : new Uint8Array(buf || [])
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png'
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg'
  if (b.length >= 6 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) return 'image/gif'
  if (b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'image/webp'
  return ''
}

export { existsSync }
