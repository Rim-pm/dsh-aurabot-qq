// OAS 联动 App 宿主适配数据层（/open/app/oas/*）。
//
// 只做「读扩展落盘的数据 + 算统计 + 算设置哈希」，不重复实现通知/控制：
//   · alerts.jsonl / actions.jsonl / state.json 由 extensions/oas-notify 维护；
//   · 控制与实时状态由宿主转给扩展导出的函数；
//   · 设置写回 ext.oas-notify 的白名单键，由宿主 setConfig 完成。
//
// 口径（契约 §3）：
//   · 时间戳统一毫秒；日期按服务端本地时区；
//   · 缺省字段 = 不知道，不拿 0 冒充；
//   · alerts 的 seq 缺失时从 id 的数字部分推（老数据兼容），不保证清理后仍连续。

import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

export const KINDS = ['fatal', 'error', 'warning', 'info']
export const MAIN_MODES = new Set(['on', 'paused', 'off'])
export const ROUTE_MODES = new Set(['qq', 'app', 'both', 'split'])
export const RISK_LIMITS = { low: 30, medium: 10, high: 5, extreme: 2 }
export const MAX_ALERTS = 1000
export const MAX_ACTIONS = 2000

// 扩展默认值 + App 新增的两个键。mainMode 是 App 的三态主开关（扩展里叫 mainMode，
// 避免和已有的 mode=通知口吻 direct/persona 撞名）。
export const DEFAULT_SETTINGS = {
  mainMode: 'on',
  routeMode: 'qq',
  receiveEnabled: true,
  pushEnabled: true,
  chatEnabled: true,
  controlEnabled: true,
  mode: 'direct',
  target: '',
  dedupeSec: 120,
  quietFrom: '',
  quietTo: '',
  watchSec: 60,
  confirmControl: false,
}

function num(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

function clamp(value, fallback, min, max) {
  const n = Math.floor(num(value, fallback))
  return Math.max(min, Math.min(max, n))
}

const pad2 = (n) => String(n).padStart(2, '0')

export function dayOf(at) {
  const d = new Date(num(at, 0))
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}

export function todayKey(now = Date.now()) {
  return dayOf(now)
}

export function boolOf(value) {
  return value === true || value === '1' || value === 'true' || value === 'yes'
}

export function settingsOf(ext = {}) {
  const s = { ...DEFAULT_SETTINGS, ...(ext && typeof ext === 'object' ? ext : {}) }
  if (!MAIN_MODES.has(String(s.mainMode))) s.mainMode = 'on'
  if (!ROUTE_MODES.has(String(s.routeMode))) s.routeMode = 'qq'
  return s
}

export function modeOf(ext = {}) {
  return settingsOf(ext).mainMode
}

/** settings.target 只回 kind + label，永不回完整群号/QQ 号。 */
export function targetView(target, ownerQQ = '') {
  const t = String(target || '').trim()
  if (!t) return ownerQQ ? { kind: 'private', label: '主人私聊' } : undefined
  if (t.startsWith('group:')) {
    const gid = t.slice('group:'.length)
    return { kind: 'group', label: gid ? `群 ${gid.slice(-4)}` : '群' }
  }
  if (t.startsWith('private:') || /^\d{5,}$/.test(t)) return { kind: 'private', label: '私聊' }
  return undefined
}

/** 给 App 看的设置（只含契约里的字段）。 */
export function appSettingsOf(ext = {}, ownerQQ = '') {
  const s = settingsOf(ext)
  return {
    receiveEnabled: s.receiveEnabled !== false,
    pushEnabled: s.pushEnabled !== false,
    chatEnabled: s.chatEnabled !== false,
    controlEnabled: s.controlEnabled !== false,
    routeMode: s.routeMode,
    // 通知口吻（direct/persona）不是主开关；改叫 notifyMode，避免和顶层 mode=on/paused/off 混读。
    notifyMode: String(s.mode || 'direct'),
    target: targetView(s.target, ownerQQ),
    dedupeSec: num(s.dedupeSec, 120),
    quiet: { from: String(s.quietFrom || ''), to: String(s.quietTo || '') },
    watchSec: num(s.watchSec, 60),
    confirmControl: s.confirmControl === true,
  }
}

/** 只把 App 可写的键算进 rev：面板改通知口吻/静默时段不会让 App 的乐观并发误报。 */
export function revOf(ext = {}) {
  const s = settingsOf(ext)
  const payload = {
    mainMode: s.mainMode,
    routeMode: s.routeMode,
    receiveEnabled: s.receiveEnabled !== false,
    pushEnabled: s.pushEnabled !== false,
    chatEnabled: s.chatEnabled !== false,
    controlEnabled: s.controlEnabled !== false,
  }
  return 'sha1:' + createHash('sha1').update(JSON.stringify(payload)).digest('hex').slice(0, 16)
}

function readText(file) {
  try { return readFileSync(file, 'utf8') } catch (error) { return '' }
}

function readJson(file, fallback) {
  try {
    const v = JSON.parse(readText(file))
    return v && typeof v === 'object' ? v : fallback
  } catch (error) {
    return fallback
  }
}

function readJsonl(file) {
  const text = readText(file)
  if (!text) return []
  const out = []
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    try { out.push(JSON.parse(line)) } catch (error) {}
  }
  return out
}

export function oasDataDir(root) {
  return join(String(root || ''), '')
}

export function readOasAlerts(root) {
  return readJsonl(join(root, 'alerts.jsonl'))
}

export function readOasActions(root) {
  return readJsonl(join(root, 'actions.jsonl'))
}

export function readOasState(root) {
  return readJson(join(root, 'state.json'), {})
}

export function readOasBlacklist(root) {
  const v = readJson(join(root, 'blacklist.json'), { items: [] })
  return Array.isArray(v.items) ? v.items : []
}

/**
 * 把黑名单合进告警行：命中就把 status 覆盖成 'muted'，原始投递状态留在 deliveryStatus。
 * exact → 比 sig；all → 比 instance + kind（与 extensions/oas-notify matchBlacklist 同义）。
 * 只在读时合并，不改 alerts.jsonl：撤销只需删黑名单一条。
 */
export function applyBlacklist(rows, items = []) {
  const list = Array.isArray(items) ? items : []
  if (!list.length) return rows
  const hit = (a) => list.some((x) => (x.scope === 'all'
    ? (x.instance || '') === (a.instance || '') && (x.kind || '') === (a.kind || '')
    : (x.sig || '') !== '' && x.sig === a.sig))
  return rows.map((a) => (hit(a) ? { ...a, deliveryStatus: a.status, status: 'muted' } : a))
}

/** 老数据没有 seq：从 id（a12 / c44）的数字部分推；再不行用行号。 */
export function seqOf(row, index = 0) {
  const direct = num(row?.seq, 0)
  if (direct > 0) return Math.floor(direct)
  const m = /(\d+)\s*$/.exec(String(row?.id || ''))
  if (m) return Number(m[1])
  return index + 1
}

export function normalizeAlert(row, index = 0) {
  const seq = seqOf(row, index)
  const kind = KINDS.includes(String(row?.kind)) ? String(row.kind) : 'info'
  const out = {
    seq,
    id: String(row?.id || 'a' + seq),
    at: num(row?.at, 0),
    kind,
    instance: String(row?.instance || ''),
    task: String(row?.task || ''),
    title: String(row?.title || ''),
    content: String(row?.content || ''),
    status: String(row?.status || 'queued'),
    appVisible: row?.appVisible !== false,
  }
  if (row?.route) out.route = String(row.route)
  if (row?.qqStatus) out.qqStatus = String(row.qqStatus)
  if (row?.deliveryStatus) out.deliveryStatus = String(row.deliveryStatus)
  return out
}

export function normalizeAlerts(rows) {
  const out = (Array.isArray(rows) ? rows : []).map((row, i) => normalizeAlert(row, i)).filter((a) => a.seq > 0)
  out.sort((a, b) => a.seq - b.seq)
  return out
}

export function normalizeAction(row, index = 0) {
  const seq = seqOf(row, index)
  return {
    seq,
    id: String(row?.id || 'c' + seq),
    at: num(row?.at, 0),
    action: String(row?.action || ''),
    ...(row?.instance ? { instance: String(row.instance) } : {}),
    before: String(row?.before || ''),
    ok: row?.ok !== false,
    message: String(row?.message || ''),
    source: String(row?.source || 'qq'),
    ...(row?.requestId ? { requestId: String(row.requestId) } : {}),
  }
}

export function normalizeActions(rows) {
  const out = (Array.isArray(rows) ? rows : []).map((row, i) => normalizeAction(row, i)).filter((a) => a.seq > 0)
  out.sort((a, b) => a.seq - b.seq)
  return out
}

export function seqOfAlerts(alerts) {
  const list = normalizeAlerts(alerts)
  const latest = list.length ? list[list.length - 1].seq : 0
  const oldest = list.length ? list[0].seq : 0
  const lastAlertAt = list.length ? list[list.length - 1].at : 0
  return { latest, oldest, lastAlertAt }
}

/** 未读口径（定死并保持稳定）：最近 24 小时、App 可见的告警条数。
 *  App 本地游标读到 seq.latest 后会自己归零，所以这里不依赖 lastSeenSeq。 */
export function countsOf(alerts, actions, now = Date.now()) {
  const list = normalizeAlerts(alerts)
  const today = todayKey(now)
  const cutoff = now - 24 * 3600_000
  let alertsToday = 0
  let errorsToday = 0
  let actionsToday = 0
  let unread = 0
  for (const a of list) {
    if (dayOf(a.at) === today) {
      alertsToday++
      if (a.kind === 'fatal' || a.kind === 'error') errorsToday++
    }
    if (a.at >= cutoff && a.appVisible !== false) unread++
  }
  for (const r of normalizeActions(actions)) if (dayOf(r.at) === today) actionsToday++
  return { alertsToday, errorsToday, actionsToday, unread }
}

function kindSetOf(value) {
  if (value == null || value === '') return null
  const set = new Set(String(value).split(',').map((x) => x.trim()).filter(Boolean))
  return set.size ? set : null
}

/**
 * GET /alerts：
 *   · after  → 正序（旧在前），App 增量轮询；
 *   · before → 倒序（新在前），App 上翻历史；
 *   · 都没有 → 按最新一页（倒序）。
 * gap 只在 after 早于 oldest 时为 true。
 */
export function listAlerts(rows, query = {}) {
  const all = normalizeAlerts(rows)
  const latest = all.length ? all[all.length - 1].seq : 0
  const oldest = all.length ? all[0].seq : 0
  const limit = clamp(query.limit, 30, 1, 100)
  const kinds = kindSetOf(query.kind)
  let src = all
  if (kinds) src = src.filter((a) => kinds.has(a.kind))
  if (query.instance) src = src.filter((a) => a.instance === String(query.instance))
  const includeMuted = boolOf(query.includeMuted)

  if (query.after !== undefined && query.after !== null && query.after !== '') {
    const after = Math.max(0, num(query.after, 0))
    // 游标要越过被静音的条目，否则 App 每 5 秒都会重新拉到同一条又被过滤掉。
    const window = src.filter((a) => a.seq > after).slice(0, limit)
    const nextAfter = window.length ? window[window.length - 1].seq : after
    const items = includeMuted ? window : window.filter((a) => a.status !== 'muted')
    const hasMore = src.some((a) => a.seq > nextAfter)
    const gap = after > 0 && oldest > 0 && after < oldest
    return { items, seq: { latest, oldest }, nextAfter, hasMore, gap }
  }

  const visible = includeMuted ? src : src.filter((a) => a.status !== 'muted')
  const before = query.before !== undefined && query.before !== null && query.before !== ''
    ? num(query.before, Number.MAX_SAFE_INTEGER)
    : Number.MAX_SAFE_INTEGER
  const rest = visible.filter((a) => a.seq < before).slice(-limit).reverse()
  const nextBefore = rest.length ? rest[rest.length - 1].seq : undefined
  const hasMore = rest.length > 0 && visible.some((a) => a.seq < nextBefore)
  return { items: rest, seq: { latest, oldest }, ...(nextBefore ? { nextBefore } : {}), hasMore, gap: false }
}

/** GET /actions：同样的 after / before 游标，一行一个实例。 */
export function listActions(rows, query = {}) {
  const all = normalizeActions(rows)
  const latest = all.length ? all[all.length - 1].seq : 0
  const oldest = all.length ? all[0].seq : 0
  const limit = clamp(query.limit, 20, 1, 100)
  if (query.after !== undefined && query.after !== null && query.after !== '') {
    const after = Math.max(0, num(query.after, 0))
    const rest = all.filter((a) => a.seq > after).slice(0, limit)
    const nextAfter = rest.length ? rest[rest.length - 1].seq : after
    return { items: rest, seq: { latest, oldest }, nextAfter, hasMore: all.some((a) => a.seq > nextAfter) }
  }
  const before = query.before !== undefined && query.before !== null && query.before !== ''
    ? num(query.before, Number.MAX_SAFE_INTEGER)
    : Number.MAX_SAFE_INTEGER
  const rest = all.filter((a) => a.seq < before).slice(-limit).reverse()
  const nextBefore = rest.length ? rest[rest.length - 1].seq : undefined
  return { items: rest, seq: { latest, oldest }, ...(nextBefore ? { nextBefore } : {}), hasMore: rest.length > 0 && all.some((a) => a.seq < nextBefore) }
}

/** runs.csv 表头 → 统一字段。文件可能被 Excel 存成 UTF-8 BOM / GBK，两种都兜一下。 */
function decodeCsv(buf) {
  let text = buf.toString('utf8')
  if (text.includes('\uFFFD')) {
    try { text = new TextDecoder('gbk').decode(buf) } catch (error) {}
  }
  return text.replace(/^\uFEFF/, '')
}

function csvRows(text) {
  const lines = String(text || '').split(/\r?\n/).filter((line) => line.trim())
  if (!lines.length) return []
  const header = lines[0].split(',').map((x) => x.trim())
  const out = []
  for (const line of lines.slice(1)) {
    const cells = line.split(',')
    if (cells.length < header.length) continue
    const row = {}
    for (let i = 0; i < header.length; i++) row[header[i]] = cells[i]
    out.push(row)
  }
  return out
}

function atOf(date, time) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(date || '').trim())
  if (!m) return 0
  const t = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(String(time || '').trim())
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), t ? Number(t[1]) : 0, t ? Number(t[2]) : 0, t && t[3] ? Number(t[3]) : 0)
  return d.getTime()
}

export function parseRunsCsv(text) {
  return csvRows(text).map((row) => ({
    date: String(row.date || '').trim(),
    config: String(row.config || '').trim(),
    task: String(row.task || '').trim(),
    status: String(row.status || '').trim(),
    start: String(row.start || '').trim(),
    end: String(row.end || '').trim(),
    durationSec: num(row.duration_sec, 0),
    battles: {
      started: num(row.battle_start, 0),
      won: num(row.battles_win, 0),
      lost: num(row.battle_lose, 0),
    },
    fatalErrors: num(row.fatal_errors, 0),
  })).filter((row) => row.date)
}

export function readRuns(oasDir) {
  const dir = String(oasDir || '').trim()
  if (!dir) return { rows: [], updatedAt: 0 }
  const file = join(dir, 'nakk', 'stats', 'runs.csv')
  if (!existsSync(file)) return { rows: [], updatedAt: 0 }
  try {
    const buf = readFileSync(file)
    const updatedAt = Math.round(statSync(file).mtimeMs)
    return { rows: parseRunsCsv(decodeCsv(buf)), updatedAt }
  } catch (error) {
    return { rows: [], updatedAt: 0 }
  }
}

function addBattles(a, b) {
  return {
    started: num(a?.started, 0) + num(b?.started, 0),
    won: num(a?.won, 0) + num(b?.won, 0),
    lost: num(a?.lost, 0) + num(b?.lost, 0),
  }
}

function emptyDay(day) {
  return {
    day,
    runtimeSec: 0,
    runs: 0,
    battles: { started: 0, won: 0, lost: 0 },
    alerts: { total: 0, fatal: 0, error: 0, warning: 0, info: 0 },
    actions: { total: 0, start: 0, stop: 0, restart: 0 },
  }
}

function runDayAgg(rows) {
  const map = new Map()
  for (const r of rows) {
    const key = r.date
    const cur = map.get(key) || emptyDay(key)
    cur.runtimeSec += r.durationSec
    cur.runs += 1
    cur.battles = addBattles(cur.battles, r.battles)
    map.set(key, cur)
  }
  return map
}

function alertDayAgg(alerts) {
  const map = new Map()
  for (const a of alerts) {
    const key = dayOf(a.at)
    const cur = map.get(key) || emptyDay(key)
    cur.alerts.total++
    if (cur.alerts[a.kind] !== undefined) cur.alerts[a.kind]++
    map.set(key, cur)
  }
  return map
}

function actionDayAgg(actions) {
  const map = new Map()
  for (const r of actions) {
    const key = dayOf(r.at)
    const cur = map.get(key) || emptyDay(key)
    cur.actions.total++
    if (['start', 'stop', 'restart'].includes(r.action)) cur.actions[r.action]++
    map.set(key, cur)
  }
  return map
}

function liveOf(status) {
  const list = Array.isArray(status?.instances) ? status.instances : []
  const running = list.filter((it) => it && it.state === 'running')
  const elapsedSec = running.reduce((n, it) => n + num(it.elapsedSec, 0), 0)
  const battles = running.reduce((acc, it) => addBattles(acc, it.progress?.battles), { started: 0, won: 0, lost: 0 })
  return { instances: running, elapsedSec, battles }
}

function lastRunView(row) {
  return {
    date: row.date,
    config: row.config,
    task: row.task,
    status: row.status,
    start: row.start,
    end: row.end,
    durationSec: row.durationSec,
    battles: row.battles,
    fatalErrors: row.fatalErrors,
  }
}

/**
 * GET /stats。
 * runs.csv 优先；没有就退化为「当前 live + actions.jsonl 的 start 次数」，并在 sources 标明。
 * detail=summary 时不给 today.instances / today.tasks / lastRuns（手机一屏放不下）。
 */
export function computeStats({
  alerts = [], actions = [], runs = [], runsUpdatedAt = 0,
  days = 7, detail = 'summary', runsLimit = 20, now = Date.now(),
  timezone = '', live = null,
} = {}) {
  const dayCount = clamp(days, 7, 1, 31)
  const alertRows = normalizeAlerts(alerts)
  const actionRows = normalizeActions(actions)
  const runRows = Array.isArray(runs) ? runs : []
  const runAgg = runDayAgg(runRows)
  const alertAgg = alertDayAgg(alertRows)
  const actionAgg = actionDayAgg(actionRows)
  const today = todayKey(now)
  const liveNow = liveOf(live)

  const dayList = []
  for (let i = dayCount - 1; i >= 0; i--) {
    const d = new Date(now - i * 86400_000)
    const key = dayOf(d.getTime())
    const base = emptyDay(key)
    const run = runAgg.get(key)
    if (run) {
      base.runtimeSec = run.runtimeSec
      base.runs = run.runs
      base.battles = run.battles
    }
    const al = alertAgg.get(key)
    if (al) base.alerts = al.alerts
    const ac = actionAgg.get(key)
    if (ac) base.actions = ac.actions
    dayList.push(base)
  }

  const todayEntry = dayList[dayList.length - 1]
  if (runRows.length) {
    // runs.csv 是离线生成的：已完成场次 + 当前正在跑的 elapsed 合起来看，才是「今天跑到现在」。
    todayEntry.runtimeSec += liveNow.elapsedSec
    todayEntry.battles = addBattles(todayEntry.battles, liveNow.battles)
  } else {
    todayEntry.runtimeSec = liveNow.elapsedSec
    todayEntry.runs = todayEntry.actions.start
    todayEntry.battles = liveNow.battles
  }

  const detailLevel = String(detail || 'summary')
  if (detailLevel !== 'summary') {
    const todayRuns = runRows.filter((r) => r.date === today)
    const byInstance = new Map()
    for (const r of todayRuns) {
      const cur = byInstance.get(r.config) || {
        name: r.config,
        runtimeSec: 0,
        runs: 0,
        battles: { started: 0, won: 0, lost: 0 },
        alerts: { total: 0, fatal: 0, error: 0, warning: 0, info: 0 },
        actions: { total: 0, start: 0, stop: 0, restart: 0 },
        lastRunAt: 0,
        tasks: [],
      }
      cur.runtimeSec += r.durationSec
      cur.runs += 1
      cur.battles = addBattles(cur.battles, r.battles)
      cur.lastRunAt = Math.max(cur.lastRunAt, atOf(r.date, r.end))
      cur.tasks.push({ task: r.task, runtimeSec: r.durationSec, runs: 1, battles: r.battles })
      byInstance.set(r.config, cur)
    }
    for (const a of alertRows.filter((x) => dayOf(x.at) === today)) {
      const cur = byInstance.get(a.instance)
      if (!cur) continue
      cur.alerts.total++
      if (cur.alerts[a.kind] !== undefined) cur.alerts[a.kind]++
    }
    for (const r of actionRows.filter((x) => dayOf(x.at) === today)) {
      const cur = byInstance.get(r.instance)
      if (!cur) continue
      cur.actions.total++
      if (['start', 'stop', 'restart'].includes(r.action)) cur.actions[r.action]++
    }
    const byTask = new Map()
    for (const r of todayRuns) {
      const cur = byTask.get(r.task) || { task: r.task, runtimeSec: 0, runs: 0, battles: { started: 0, won: 0, lost: 0 } }
      cur.runtimeSec += r.durationSec
      cur.runs += 1
      cur.battles = addBattles(cur.battles, r.battles)
      byTask.set(r.task, cur)
    }
    todayEntry.instances = [...byInstance.values()]
    todayEntry.tasks = [...byTask.values()]
  }

  const out = {
    ok: true,
    meta: {
      generatedAt: runsUpdatedAt || now,
      timezone: timezone || 'Asia/Shanghai',
      days: dayCount,
      retention: { alerts: MAX_ALERTS, actions: MAX_ACTIONS },
    },
    today: todayEntry,
    days: dayList,
    live: { instances: liveNow.instances.map((it) => ({
      name: it.name,
      state: it.state,
      runningTask: it.runningTask,
      elapsedSec: it.elapsedSec,
      battles: it.progress?.battles,
    })) },
    rewards: { available: false, reason: 'OAS 资源识别尚未接入', items: [], byDay: [] },
    sources: {
      status: 'live',
      runs: runRows.length ? 'nakk/stats/runs.csv' : '',
      runsUpdatedAt: runsUpdatedAt || 0,
    },
  }
  if (detailLevel !== 'summary') {
    out.lastRuns = runRows.slice(-clamp(runsLimit, 20, 1, 50)).reverse().map(lastRunView)
  }
  return out
}
