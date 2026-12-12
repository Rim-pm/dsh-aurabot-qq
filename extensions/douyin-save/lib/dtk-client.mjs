// DouYinDownload（dtk）MCP / HTTP 客户端与服务按需启停管理。

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { execFileSync, spawn } from 'node:child_process'

export const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36'
// 抖音（含 v.douyin.com 短链）和 B站（含 b23.tv / bili2233.cn 短链）。TikTok 暂时不接。
const LINK_RE = /https?:\/\/(?:(?:[\w-]+\.)?(?:douyin\.com|iesdouyin\.com|bilibili\.com)|(?:b23\.tv|bili2233\.cn))\/[^\s"'<>，。、]+/i
/** 下载媒体时按平台带 Referer：抖音 CDN 要，B站 大多不校验但带了更稳。 */
export const REFERER = { douyin: 'https://www.douyin.com/', bilibili: 'https://www.bilibili.com/' }

let seq = 0
let cachedKey = ''

/** 从一段话里挑出第一个抖音 / B站链接。 */
export function pickLink(text) {
  const m = String(text || '').match(LINK_RE)
  return m ? m[0].replace(/[),.;!?，。、！？）】]+$/, '') : ''
}

/** 这个链接属于哪个平台（下载时决定 Referer；作品数据里另有 platform 字段为准）。 */
export function platformOf(url) {
  return /bilibili\.com|b23\.tv|bili2233\.cn/i.test(String(url || '')) ? 'bilibili' : 'douyin'
}

/** 群聊黑名单：群号或 QQ，空格 / 逗号 / 顿号 / 分号分隔；默认全放行，手动往里加才拦。 */
export function parseBlacklist(text) {
  return String(text || '').split(/[\s,，、;；]+/).map((s) => s.trim()).filter(Boolean)
}

/** 这条消息的群号或发信人在黑名单里吗？两边任一命中就跳过。 */
export function inBlacklist(list, msg) {
  if (!Array.isArray(list) || !list.length || !msg) return false
  const ids = new Set(list)
  return ids.has(String(msg.groupId || '')) || ids.has(String(msg.userId || ''))
}

/** MCP 地址（…/mcp/）→ 控制台根地址（/readyz、/api/v1/… 都挂在它下面）。 */
export function serviceBase(mcpUrl) {
  return String(mcpUrl || '').trim().replace(/\/+$/, '').replace(/\/mcp$/, '')
}

/** 服务在不在：和 dtk 自己判断「就绪」用的是同一个探针。 */
export async function serviceUp(settings, timeoutMs = 2500) {
  const base = serviceBase(settings?.mcpUrl)
  if (!base) return false
  try {
    const res = await fetch(base + '/readyz', { signal: AbortSignal.timeout(timeoutMs) })
    if (!res.ok) return false
    const json = await res.json().catch(() => null)
    return json?.status === 'ok'
  } catch (error) {
    return false
  }
}

/** 跑一条 dtk 子命令（start / stop），不占她的回复，不等它跑完。 */
function runDtk(args, log) {
  const exe = process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'DouYinDownload', 'dtk.exe') : ''
  const cmd = exe && existsSync(exe) ? exe : 'dtk'
  try {
    const child = spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true })
    child.on('error', (error) => log?.warn?.(`跑 dtk ${args[0]} 没成功：`, error.message))
    child.unref()
    return true
  } catch (error) {
    log?.warn?.(`跑 dtk ${args[0]} 没成功：`, error.message)
    return false
  }
}

/** 服务里还有没有在跑的下载（有就先别关，等它下完）。 */
async function busyElsewhere(settings) {
  const base = serviceBase(settings?.mcpUrl)
  const key = apiKeyOf(settings)
  if (!base || !key) return false
  try {
    const res = await fetch(base + '/api/v1/downloads/storage', {
      headers: { 'x-api-key': key },
      signal: AbortSignal.timeout(4000),
    })
    if (!res.ok) return false
    const json = await res.json().catch(() => null)
    const d = json?.data || {}
    const dl = d.downloader || {}
    return Number(d.in_flight || 0) > 0 || Number(dl.queued || 0) > 0 || Number(dl.running || 0) > 0
  } catch (error) {
    return false
  }
}

/** 从 dtk 自己的项目目录里找账号文件（`dtk where` 第一行就是）。 */
function keyFromDtkRoot() {
  try {
    const out = execFileSync('dtk', ['where'], { encoding: 'latin1', timeout: 8000, windowsHide: true })
    const root = (String(out).match(/[A-Za-z]:[\\/][^\r\n]+/) || [])[0]
    if (!root) return ''
    const file = join(root.trim(), 'console-account.txt')
    if (!existsSync(file)) return ''
    const m = readFileSync(file, 'utf8').match(/api-key[^:]*:\s*(dtk_\S+)/i)
    return m ? m[1] : ''
  } catch (error) {
    return ''
  }
}

/** MCP 的 key：设置里填了就用；没填先看账号文件，再问 dtk 的项目目录。 */
export function apiKeyOf(settings) {
  const own = String(settings?.apiKey || '').trim()
  if (own) return own
  const file = String(settings?.accountFile || '').trim()
  if (file && existsSync(file)) {
    try {
      const m = readFileSync(file, 'utf8').match(/api-key[^:]*:\s*(dtk_\S+)/i)
      if (m) return m[1]
    } catch (error) {}
  }
  if (!cachedKey) cachedKey = keyFromDtkRoot()
  return cachedKey
}

/** MCP 回的是 SSE（event: message / data: {...}）或者裸 JSON，两种都认。 */
export function parseMcpResponse(text) {
  const raw = String(text || '').trim()
  const payload = raw.startsWith('event:')
    ? raw.split(/\r?\n/).filter((l) => l.startsWith('data: ')).map((l) => l.slice(6)).join('')
    : raw
  return JSON.parse(payload)
}

/** 调一次 dtk 的 MCP 工具，返回它的 JSON 结果。 */
export async function mcpCall(settings, name, args, timeoutMs = 60000) {
  const url = String(settings?.mcpUrl || '').trim()
  const key = apiKeyOf(settings)
  if (!url) throw new Error('没配 MCP 地址')
  if (!key) throw new Error('没找到 dtk 的 API Key（面板里填一个，或改 accountFile 路径）')
  let res
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + key,
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++seq, method: 'tools/call', params: { name, arguments: args } }),
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (error) {
    throw new Error(`连不上抖音下载服务（${url}）。先在终端跑 dtk start，看到「已就绪」再试`)
  }
  if (!res.ok) {
    const body = await res.text().catch(() => '')
    throw new Error(`抖音下载服务回了 HTTP ${res.status}${body ? '：' + body.slice(0, 120) : ''}`)
  }
  let json
  try {
    json = parseMcpResponse(await res.text())
  } catch (error) {
    throw new Error('抖音下载服务回的内容看不懂')
  }
  if (json.error) throw new Error(json.error.message || 'MCP 调用失败')
  const out = json.result || {}
  const body = (out.content || []).map((c) => c.text || '').join('\n')
  if (out.isError) throw new Error(body.slice(0, 300) || 'MCP 工具报错')
  try {
    return JSON.parse(body)
  } catch (error) {
    return { raw: body }
  }
}

/**
 * 服务端一次工具调用最多等 api.mcp_tool_timeout（默认 60 秒），
 * 视频大一点、转写长一点就会回 status: "pending" 加一个 task_id。
 * 这里用 get_task_result 接着等，别让主人自己再喊一遍（那样会重复排队）。
 */
export async function settleTask(settings, out, { tries = 40, gapMs = 1500, sleep } = {}) {
  const wait = sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))
  let cur = out
  for (let i = 0; cur && cur.status === 'pending' && cur.task_id && i < tries; i++) {
    await wait(gapMs)
    let next
    try {
      next = await mcpCall(settings, 'get_task_result', { task_id: cur.task_id }, 120000)
    } catch (error) {
      return { ...cur, status: 'error', message: error.message }
    }
    // 下载 / 转写的 id 在 pending 那次也带着，收结果时别弄丢
    cur = {
      ...cur,
      ...next,
      download_id: next.download_id || cur.download_id,
      transcription_id: next.transcription_id || cur.transcription_id,
    }
  }
  return cur
}

/** 创建按需启停的 dtk 服务包装器。 */
export function createDtkService({ settings, log }) {
  // 按需启停：不用的时候 WSL + 6 个容器一直占着 2~3 GB，太亏
  let starting = null // 正在启动时共用一个 Promise，别并发拉两次 dtk start
  let idleTimer = null
  let busy = 0 // 正在处理的请求数：干活的时候绝不关服务
  // 队列数来自 dtk 的下载状态接口；连不上就是 null（不是 0），App 才能区分「没在跑」和「服务没开」。
  let queueCache = { at: 0, value: null }

  const idleMs = () => Math.max(0, Number(settings().idleMinutes) || 0) * 60000

  /** 每次用完重置空闲计时；到点还没人用就把整栈关掉。 */
  const scheduleIdle = () => {
    if (idleTimer) { clearTimeout(idleTimer); idleTimer = null }
    const ms = idleMs()
    if (ms <= 0) return
    idleTimer = setTimeout(() => { idleTimer = null; idleStop().catch(() => {}) }, ms)
    idleTimer.unref?.()
  }

  const idleStop = async () => {
    if (busy > 0) return scheduleIdle() // 还有活没干完，往后挪
    if (await busyElsewhere(settings())) return scheduleIdle() // 控制台/终端里还有下载在跑
    if (!(await serviceUp(settings()))) return // 本来就没开
    const mins = idleMs() / 60000
    const howLong = mins >= 1 ? `${Math.round(mins)} 分钟` : `${Math.max(1, Math.round(mins * 60))} 秒`
    log.info(`抖音下载服务空闲 ${howLong}，关掉回收内存（下次用会自动再起）`)
    runDtk(['stop'], log)
  }

  /** 服务没开就拉起来；没开自动启动的话返回 false，让调用方给一句人话。 */
  const ensureUp = async () => {
    const s = settings()
    if (await serviceUp(s)) return true
    if (!s.autoStart) return false
    if (!starting) {
      log.info('抖音下载服务没在运行，正在启动（第一次要等 WSL 和容器起来）…')
      starting = (async () => {
        if (!runDtk(['start'], log)) return false
        const deadline = Date.now() + 240000
        while (Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 2000))
          if (await serviceUp(settings())) {
            log.info('抖音下载服务已就绪')
            return true
          }
        }
        log.warn('抖音下载服务 4 分钟内没起来，看看终端里 dtk start 的输出')
        return false
      })().finally(() => { starting = null })
    }
    return starting
  }

  /** 把一次操作包起来：保证服务在跑，干完顺手重置空闲计时。 */
  const withService = async (fn) => {
    busy += 1
    try {
      if (!(await ensureUp())) {
        return {
          ok: false,
          message: '抖音下载服务没在运行，自动启动也没起来。终端里跑一下 dtk start 看看报什么错。',
        }
      }
      return await fn()
    } finally {
      busy -= 1
      scheduleIdle()
    }
  }

  /** 短链展开偶尔会失败（服务端说 retryable），隔一秒再试一次，别让她自己重来。 */
  const parseUrl = async (link) => {
    let last
    for (let i = 0; i < 2; i++) {
      try {
        return await mcpCall(settings(), 'parse_url', { url: link })
      } catch (error) {
        last = error
        if (!/retryable|INTERNAL|short link/i.test(error.message)) throw error
        if (i === 0) await new Promise((resolve) => setTimeout(resolve, 1200))
      }
    }
    throw last
  }

  /** 调一次工具并等它真的出结果（服务端排队时会回 pending）。 */
  const call = async (name, args, timeoutMs) => settleTask(settings(), await mcpCall(settings(), name, args, timeoutMs))

  /** 链接 → 作品数据。不是单个作品（主页 / 直播 / 合集）就抛一句能看懂的话。 */
  const resolve = async (text) => {
    const link = pickLink(text)
    if (!link) throw new Error('这段话里没有抖音 / B站链接')
    const post = await parseUrl(link)
    const data = post.data || post
    if (!data || !data.kind) {
      throw new Error(data?.sec_uid ? '这是作者主页，不是单个作品，点进具体那条再复制链接' : '没解析出这个作品（可能是直播或合集）')
    }
    return { data, link }
  }

  const queueSnapshot = async () => {
    const now = Date.now()
    if (now - queueCache.at < 5000) return queueCache.value
    const s = settings()
    const base = serviceBase(s?.mcpUrl)
    const key = apiKeyOf(s)
    let value = null
    if (base && key) {
      try {
        const res = await fetch(base + '/api/v1/downloads/storage', { headers: { 'x-api-key': key }, signal: AbortSignal.timeout(2500) })
        if (res.ok) {
          const json = await res.json().catch(() => null)
          const d = json?.data || {}
          const dl = d.downloader || {}
          const n = Number(d.in_flight || 0) + Number(dl.queued || 0) + Number(dl.running || 0)
          value = { queue: Number.isFinite(n) ? Math.max(0, n) : 0, queueAt: now }
        }
      } catch (error) {}
    }
    queueCache = { at: now, value }
    return value
  }

  return { ensureUp, withService, parseUrl, call, resolve, queueSnapshot, scheduleIdle, idleStop }
}
