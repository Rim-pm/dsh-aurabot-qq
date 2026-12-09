// OAS 联动扩展：接住 OAS 的通知、查只读状态、用黑名单降噪、主动观察、受控执行。
//
// 记忆边界（docs/OAS-INTEGRATION.md §7）：
//   · 告警一律走 api.sendText()，只发送、不写聊天流水；
//   · 自然语言查询返回 { handled: true, noMemory: true }，宿主跳过 logIncoming()；
//   · 报错文本不进记忆库；只有控制成功后的「行为」可以按 memoryMode 写入。
//
// 数据文件（api.dataDir）：
//   alerts.jsonl    每条收到的告警（含被去重/黑名单忽略的）
//   actions.jsonl   控制审计（start/stop/restart）
//   blacklist.json  黑名单
//   state.json      去重窗口、状态快照、待确认操作、最近一条告警

import { spawn } from 'node:child_process'
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const KINDS = new Set(['fatal', 'error', 'warning', 'info'])
const KIND_LABEL = { fatal: '致命', error: '错误', warning: '警告', info: '消息' }
const STATE_LABEL = { inactive: '未运行', running: '运行中', warning: '异常', updating: '更新中' }
const CONTROL_ACTIONS = new Set(['start', 'stop', 'restart'])
const MAIN_MODES = new Set(['on', 'paused', 'off'])
const ROUTE_MODES = new Set(['qq', 'app', 'both', 'split'])
const MAX_TEXT = 2000
const MAX_ALERTS = 1000
const MAX_ACTIONS = 2000
// 收工提示：下次执行必须明显在将来，才算「今天的都做完了」；连续两次空闲才确认，
// 避开任务之间的空档。只聚合本轮真正跑过任务的实例，没跑过的不参与，避免被闲置实例卡住。
const DONE_FUTURE_MS = 60 * 60_000
const DONE_CONFIRM_MS = 20_000
const DONE_RECENT_ERROR_MS = 10 * 60_000
const DONE_MAX_AGE_MS = 24 * 3600_000

// App 控制目录（契约 §3.6 / 交接 §3.6）。App 没有硬编码动作，全靠这份清单渲染；
// 以后加指令只要参数形态是 instances / task / script / args / pairs 之一，App 零改动。
// group 只认这六个：instance / solo / task / evo / backend / console。
export const CATALOG = [
  { id: 'start', label: '启动', group: 'instance', risk: 'medium', confirm: 'optional', params: { instances: 'required' }, enabled: true, hint: '没在跑的实例' },
  { id: 'stop', label: '停止', group: 'instance', risk: 'high', confirm: 'required', params: { instances: 'required' }, enabled: true, confirmText: '正在跑的场次会中断，这一场的进度不保留' },
  { id: 'restart', label: '重开', group: 'instance', risk: 'high', confirm: 'required', params: { instances: 'required' }, enabled: true },
  { id: 'stopall', label: '全部停止', group: 'instance', risk: 'high', confirm: 'required', params: {}, enabled: true },
  { id: 'disable', label: '停用', group: 'instance', risk: 'high', confirm: 'required', params: { instances: 'required' }, enabled: true },
  { id: 'enable', label: '启用', group: 'instance', risk: 'high', confirm: 'required', params: { instances: 'required' }, enabled: true },
  { id: 'solo-explore', label: '只跑探索', group: 'solo', risk: 'high', confirm: 'required', params: { instances: 'optional' }, enabled: true },
  { id: 'solo-raid', label: '只跑突破', group: 'solo', risk: 'high', confirm: 'required', params: { instances: 'optional' }, enabled: true },
  { id: 'solo-climb', label: '只爬塔', group: 'solo', risk: 'high', confirm: 'required', params: { instances: 'optional' }, enabled: true },
  { id: 'solo-evo', label: '只跑进化', group: 'solo', risk: 'high', confirm: 'required', params: { instances: 'optional' }, enabled: true },
  // 适用范围交给 instance-policy.json，源码不写死实例名；命令名 explor-raid 见 SOLO_COMMAND。
  { id: 'solo-explor-raid', label: '探索+突破连跑', group: 'solo', risk: 'high', confirm: 'required', params: { instances: 'optional' }, enabled: true, hint: '先探索、再突破（oasc explor-raid）' },
  { id: 'runtask', label: '跑指定任务', group: 'task', risk: 'high', confirm: 'required', params: { task: { required: true, options: ['Exploration', 'RealmRaid', 'Awake'] }, instances: 'required' }, enabled: true, hint: '任务名 + 实例' },
  { id: 'analyze', label: '分析', group: 'task', risk: 'low', confirm: 'none', params: {}, enabled: true },
  { id: 'evo-status', label: '进化状态', group: 'evo', risk: 'low', confirm: 'none', params: {}, enabled: true },
  { id: 'evo-start', label: '开始进化', group: 'evo', risk: 'high', confirm: 'required', params: { dryRun: 'optional' }, enabled: true },
  { id: 'evo-stop', label: '停止进化', group: 'evo', risk: 'high', confirm: 'required', params: { dryRun: 'optional' }, enabled: true },
  { id: 'evo-set', label: '改进化参数', group: 'evo', risk: 'high', confirm: 'required', params: { pairs: 'optional', apply: 'optional' }, enabled: true },
  { id: 'oas-run', label: '执行脚本', group: 'console', risk: 'extreme', confirm: 'required', params: { script: 'required', args: 'optional' }, enabled: true },
  // 「后端」在面板里指 RimBot 自己的服务，这三条实际动的是 mumu + OAS，label 不能照抄「后端」。
  { id: 'backend-start', label: '启动环境', group: 'backend', risk: 'high', confirm: 'required', params: { noMumu: 'optional' }, enabled: true },
  { id: 'backend-stop', label: '收尾', group: 'backend', risk: 'extreme', confirm: 'required', params: {}, enabled: true, confirmText: '会中断正在跑的场次，然后关掉 OAS 和 YYS；mumu 保留，下次从这里启动就行' },
  { id: 'backend-status', label: '环境状态', group: 'backend', risk: 'low', confirm: 'none', params: {}, enabled: true },
]
const CONTROL_SPECS = new Map(CATALOG.map((x) => [x.id, x]))
// id 是给 App 看的，命令名是 OAS 的。只有不一致的才登记，别把整张表抄一遍。
const SOLO_COMMAND = { 'solo-explor-raid': 'explor-raid' }
const ACTION_STATE = { start: 'running', enable: 'running', stop: 'inactive', disable: 'inactive', restart: 'running' }

function paramList(value) {
  if (Array.isArray(value)) return value.map((x) => clean(x, 80)).filter(Boolean)
  if (typeof value === 'string') return value.split(/[\n,，;；]+/).map((x) => x.trim()).filter(Boolean)
  return []
}

/** 审计里不存脚本完整路径、token 之类；只留 App 能看懂的参数摘要。 */
function sanitizeParams(p = {}) {
  const out = {}
  if (Array.isArray(p.instances)) out.instances = p.instances.map((x) => clean(x, 80)).filter(Boolean)
  if (p.task) out.task = clean(p.task, 120)
  if (typeof p.dryRun === 'boolean') out.dryRun = p.dryRun
  if (typeof p.apply === 'boolean') out.apply = p.apply
  if (typeof p.noMumu === 'boolean') out.noMumu = p.noMumu
  if (p.script) out.script = clean(p.script, 300).split(/[\\/]/).pop()
  if (Array.isArray(p.args)) out.args = p.args.length
  if (Array.isArray(p.pairs)) out.pairs = p.pairs.length
  return out
}

function clipText(text) {
  return String(text || '')
    .replace(/(token|password|secret|api[_-]?key)\s*[:=]\s*\S+/gi, '$1=***')
    .slice(0, 2000)
}

function clean(value, max = MAX_TEXT) {
  return String(value == null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, max)
}

function num(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

function loadJson(file, fallback) {
  try {
    const v = JSON.parse(readFileSync(file, 'utf8'))
    return v && typeof v === 'object' ? v : fallback
  } catch (error) {
    return fallback
  }
}

function saveJson(file, data) {
  try { writeFileSync(file, JSON.stringify(data, null, 2)) } catch (error) {}
}

function appendJsonl(file, row) {
  try { appendFileSync(file, JSON.stringify(row) + '\n') } catch (error) {}
}

function readJsonl(file) {
  try {
    if (!existsSync(file)) return []
    return readFileSync(file, 'utf8').split('\n').filter((line) => line.trim()).map((line) => {
      try { return JSON.parse(line) } catch (error) { return null }
    }).filter(Boolean)
  } catch (error) {
    return []
  }
}

const pad2 = (n) => String(n).padStart(2, '0')
function dayKey(ms = Date.now()) {
  const d = new Date(ms)
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}

/** 没带 kind 时按文字猜一个，宁可标 error 也别把致命错误当普通消息。 */
export function inferKind(text) {
  const s = String(text || '')
  if (/fatal|崩溃|闪退|卡死|卡住|GameStuck|GameTooManyClick/i.test(s)) return 'fatal'
  if (/error|错误|异常|失败|报错/i.test(s)) return 'error'
  if (/warning|警告|提醒|注意/i.test(s)) return 'warning'
  return 'info'
}

/** OAS custom webhook 的扁平 data → 内部结构。兼容老的 {title, content} 和 {text}。 */
export function normalizePayload(body = {}) {
  const b = body && typeof body === 'object' ? body : {}
  const text = clean(b.text)
  const title = clean(b.title) || (text && !b.content ? text : '')
  const content = clean(b.content) || text
  const instance = clean(b.instance, 120)
  const task = clean(b.task, 120)
  const kind = KINDS.has(String(b.kind)) ? String(b.kind) : inferKind(`${title} ${content}`)
  const eventId = clean(b.eventId, 200)
  const at = num(b.at, 0) > 0 ? num(b.at, 0) : Date.now()
  const sig = eventId || [instance, task, kind, content].join('|')
  return { title: title || instance || 'OAS', content, instance, task, kind, eventId, at, sig }
}

/** 黑名单命中：exact 比完整签名；all 比「同实例 + 同 kind」。 */
export function matchBlacklist(items, alert) {
  for (const item of Array.isArray(items) ? items : []) {
    if (!item) continue
    if (item.scope === 'all') {
      if (item.instance === alert.instance && item.kind === alert.kind) return item
    } else if (item.sig && item.sig === alert.sig) {
      return item
    }
  }
  return null
}

/** 去重/升级决策：窗口内重复跳过，达到阈值升级一次，窗口外重新发送。 */
export function decideAlert(recent, alert, { now = Date.now(), dedupeSec = 120, escalateCount = 3 } = {}) {
  const rec = recent && recent[alert.sig]
  const dedupeMs = Math.max(0, num(dedupeSec, 0)) * 1000
  if (!rec) return { action: 'send', rec: { count: 0, firstAt: now, lastAt: now, lastSentAt: now, escalated: false } }
  const count = num(rec.count, 0) + 1
  const next = { ...rec, count, lastAt: now }
  if (dedupeMs > 0 && now - num(rec.lastSentAt, 0) < dedupeMs) {
    const threshold = Math.max(1, num(escalateCount, 1))
    if (!rec.escalated && count >= threshold) return { action: 'escalate', rec: { ...next, escalated: true } }
    return { action: 'skip', rec: next }
  }
  return { action: 'send', rec: { count: 0, firstAt: now, lastAt: now, lastSentAt: now, escalated: false } }
}

/** 状态变化 → 主动告警。第一次看到实例（prev 为空）不报；恢复默认报 info。 */
export function buildWatchAlert(name, prev, next, now = Date.now(), { recover = true } = {}) {
  if (!prev || !next) return null
  const wasRunning = prev.state === 'running'
  const isDown = next.state === 'warning' || next.state === 'inactive'
  if (wasRunning && isDown) {
    const task = next.runningTask || prev.runningTask || ''
    return {
      title: `${name} ${STATE_LABEL[next.state] || next.state}`,
      content: `${name} 从运行中变成${STATE_LABEL[next.state] || next.state}${task ? '（任务 ' + task + '）' : ''}。`,
      instance: name,
      task,
      kind: next.state === 'warning' ? 'error' : 'fatal',
      eventId: `oas-watch-${name}-${next.state}-${next.startedAt || now}`,
      at: now,
    }
  }
  if (recover && (prev.state === 'warning' || prev.state === 'inactive') && next.state === 'running') {
    return {
      title: `${name} 恢复了`,
      content: `${name} 已经恢复了，正在运行${next.runningTask ? '（任务 ' + next.runningTask + '）' : ''}。`,
      instance: name,
      task: next.runningTask || '',
      kind: 'info',
      eventId: `oas-watch-${name}-recover-${next.startedAt || now}`,
      at: now,
    }
  }
  return null
}

/** OAS 的 nextRun 是 `YYYY-MM-DD HH:MM[:SS]` 本地时间，按本地时区解析。 */
function parseRunAt(value) {
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/.exec(String(value || '').trim())
  if (!m) return null
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6] || 0))
  return Number.isNaN(d.getTime()) ? null : d.getTime()
}

/** 当前是否处于收工状态：没有任务在跑、没有到期任务、下次执行明显在将来。 */
export function isDoneIdle(next, now = Date.now(), { futureMs = DONE_FUTURE_MS } = {}) {
  if (!next || typeof next !== 'object') return false
  if (next.state !== 'running' && next.state !== 'inactive') return false
  if (clean(next.runningTask, 80)) return false
  if (next.pending != null && num(next.pending, 0) > 0) return false
  if (num(next.lastErrorAt, 0) && now - num(next.lastErrorAt, 0) < DONE_RECENT_ERROR_MS) return false
  // pending 已经为空，nextRun 可能是旧的（OAS 在 inactive 时会取 pending[0]），
  // 所以取 nextRun / waiting 里更晚的那个来判断真正的下次执行。
  const times = [parseRunAt(next.nextRun), parseRunAt(next.waitingNext)].filter((x) => x != null)
  if (times.length) return Math.max(...times) > now + futureMs
  // 没有下次执行时间：只有确认过调度为空才算收工；缺 schedule 时宁可不报。
  return next.pending === 0
}

/** 今天晚些时候还有排期（waiting 里的 next_run 是今天且尚未到点）。 */
function scheduledLaterToday(value, now = Date.now()) {
  const at = parseRunAt(value)
  return at != null && at > now && dayKey(at) === dayKey(now)
}

/** 本轮所有跑过任务的实例都收工后合成一条汇总，避免每个实例各推一条。 */
export function buildDoneSummary(finished, now = Date.now()) {
  const entries = Object.entries(finished && typeof finished === 'object' ? finished : {})
    .filter(([name]) => clean(name, 80))
    .sort(([a], [b]) => a.localeCompare(b, 'zh'))
  if (!entries.length) return null
  const lines = entries.map(([name, info]) => {
    const nextRun = clean(info?.nextRun, 40)
    return `- ${name}${nextRun ? ' · 下次 ' + nextRun : ''}`
  })
  return {
    title: 'OAS 今天的任务都做完了',
    content: `今天的任务都做完了：\n${lines.join('\n')}`,
    instance: '',
    task: '',
    kind: 'info',
    eventId: `oas-watch-done-all-${now}`,
    at: now,
    done: true,
  }
}

/** 控制审计的每日汇总：只数成功的 start/stop/restart，不写实例名和报错。 */
export function summarizeActions(rows, day = '') {
  const counts = { start: 0, stop: 0, restart: 0 }
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || !row.ok) continue
    if (day && dayKey(num(row.at, 0)) !== day) continue
    if (CONTROL_ACTIONS.has(row.action)) counts[row.action]++
  }
  const parts = []
  if (counts.start) parts.push(`启动了 ${counts.start} 次`)
  if (counts.stop) parts.push(`停止了 ${counts.stop} 次`)
  if (counts.restart) parts.push(`重启了 ${counts.restart} 次`)
  return parts.length ? `今天帮主人${parts.join('，')}游戏脚本。` : ''
}

/** `/oas start|stop|restart 御魂1 御魂2` → 动作 + 实例列表。 */
export function parseControl(parts) {
  const action = String(parts?.[0] || '').toLowerCase()
  if (!CONTROL_ACTIONS.has(action)) return null
  const instances = (parts.slice(1) || []).map((x) => clean(x, 80)).filter(Boolean)
  return { action, instances }
}

function fmtElapsed(sec) {
  const s = Math.max(0, Math.floor(num(sec, 0)))
  if (s < 60) return `${s} 秒`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m} 分钟`
  const h = Math.floor(m / 60), r = m % 60
  return r ? `${h} 小时 ${r} 分` : `${h} 小时`
}

function fmtWindow(sec) {
  const s = Math.max(1, Math.round(num(sec, 0)))
  if (s < 60) return `${s} 秒`
  const m = Math.round(s / 60)
  return m < 60 ? `${m} 分钟` : `${Math.round(m / 60)} 小时`
}

function timeText(ms) {
  const n = num(ms, 0)
  if (!n) return '—'
  try { return new Date(n).toLocaleString('zh-CN', { hour12: false }) } catch (error) { return '—' }
}

/** GET /home/status 的返回 → 给主人看的几行。字段缺失不报错。 */
export function formatStatus(json) {
  const j = json && typeof json === 'object' ? json : {}
  if (j.ok === false) return `OAS 状态查不到：${clean(j.message) || '接口返回失败'}`
  const b = j.backend && typeof j.backend === 'object' ? j.backend : {}
  const lines = [`OAS 后端：${b.running === false ? '未运行' : '运行中'}${b.version ? ' · v' + clean(b.version, 40) : ''}`]
  const list = Array.isArray(j.instances) ? j.instances : []
  if (!list.length) lines.push('（没有实例）')
  for (const it of list) {
    if (!it || typeof it !== 'object') continue
    const bits = [clean(it.name, 80) || '（未命名）', STATE_LABEL[it.state] || clean(it.state, 40) || '未知']
    if (it.runningTask) bits.push('任务 ' + clean(it.runningTask, 80))
    if (num(it.elapsedSec, 0) > 0) bits.push('已跑 ' + fmtElapsed(it.elapsedSec))
    if (it.nextRun) bits.push('下次 ' + clean(it.nextRun, 80))
    lines.push('- ' + bits.join(' · '))
    const p = it.progress && typeof it.progress === 'object' ? it.progress : null
    if (p) {
      const battles = p.battles && typeof p.battles === 'object' ? p.battles : {}
      const stats = []
      if (num(battles.started, 0) > 0) stats.push('场次 ' + num(battles.started, 0))
      if (num(battles.won, 0) > 0) stats.push('胜 ' + num(battles.won, 0))
      if (num(battles.lost, 0) > 0) stats.push('负 ' + num(battles.lost, 0))
      if (stats.length) lines.push('  进度：' + stats.join(' · '))
    }
    if (it.lastError && typeof it.lastError === 'object') {
      const err = it.lastError
      lines.push(`  最近错误：${KIND_LABEL[err.kind] || clean(err.kind, 40) || '错误'} · ${clean(err.task, 80) || '—'} · ${clean(err.message, 160) || '—'}`)
    }
  }
  return lines.join('\n')
}

/** alerts.jsonl 的最近记录 → 列表。all=false 只看 fatal/error。 */
export function formatErrors(rows, all = false) {
  const list = (Array.isArray(rows) ? rows : []).filter((r) => r && (all || ['fatal', 'error'].includes(r.kind)))
  if (!list.length) return all ? '还没有 OAS 告警记录。' : '最近没有 OAS 报错。'
  return list.slice(all ? -20 : -10).reverse().map((r) => {
    const head = `#${r.id || '?'} ${KIND_LABEL[r.kind] || clean(r.kind, 40) || '消息'} · ${clean(r.instance, 80) || 'OAS'}${r.task ? ' · ' + clean(r.task, 80) : ''} · ${timeText(r.at)}`
    return head + '\n  ' + (clean(r.content, 200) || clean(r.title, 200) || '（没有内容）')
  }).join('\n')
}

/** actions.jsonl 的最近控制记录。 */
export function formatActions(rows) {
  const list = (Array.isArray(rows) ? rows : []).slice(-10).reverse()
  if (!list.length) return '还没有控制记录。'
  return list.map((r) => `#${r.id || '?'} ${r.action || '?'} · ${r.instance || '?'} · ${r.ok ? '成功' : '失败'} · ${timeText(r.at)}${r.message ? '\n  ' + clean(r.message, 160) : ''}`).join('\n')
}

/** 给 OAS 侧看的原始通知文本（直接模式）。 */
export function formatAlert(alert, extra = '') {
  const head = `【OAS·${KIND_LABEL[alert.kind] || '消息'}】${alert.instance || 'OAS'}${alert.task ? ' · ' + alert.task : ''}`
  const body = alert.content || alert.title || '（没有内容）'
  return head + '\n' + body + (extra ? '\n' + extra : '')
}

function parseHM(value) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(value || '').trim())
  if (!m) return null
  const v = Number(m[1]) * 60 + Number(m[2])
  return v >= 0 && v < 1440 ? v : null
}

function withTimeout(promise, ms) {
  let timer
  const timeout = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(new Error('timeout')), ms)
    if (timer && typeof timer.unref === 'function') timer.unref()
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)))
}

/** @type {import('../../src/modules/aurabot').AurabotModule} */
export default {
  id: 'oas-notify',
  name: 'OAS 联动',
  version: '0.2.0',
  api: 1,
  description: '接收 OAS 通知、查询实例状态、用黑名单降噪、主动观察状态、受控启停；告警不进聊天流水和记忆',
  panel: 'panel.js',
  defaults: {
    baseUrl: '',
    oasDir: '',
    target: '',
    mainMode: 'on',
    routeMode: 'qq',
    receiveEnabled: true,
    pushEnabled: true,
    chatEnabled: true,
    controlEnabled: true,
    mode: 'direct',
    instances: '',
    dedupeSec: 120,
    mergeSec: 0,
    escalateCount: 3,
    quietFrom: '',
    quietTo: '',
    watchSec: 60,
    watchRecover: true,
    doneNotify: true,
    memoryMode: 'daily',
    summaryAt: '23:50',
    confirmControl: false,
    oascScript: '',
    oascShell: '',
    oasScript: '',
    oasShell: '',
    controlTimeoutSec: 60,
  },
  settings: [
    { key: 'mainMode', label: '主开关', type: 'select', options: [{ value: 'on', label: '正常' }, { value: 'paused', label: '暂停（仍记账）' }, { value: 'off', label: '彻底关闭' }], hint: 'App 和面板共用。暂停仍写 alerts.jsonl，彻底关闭才完全不处理' },
    { key: 'routeMode', label: '分流', type: 'select', options: [{ value: 'qq', label: 'QQ 全部' }, { value: 'app', label: '只进 App' }, { value: 'both', label: '两边都发' }, { value: 'split', label: '智能分流（只推致命/错误）' }], hint: 'App 永远能读到全部；这里只决定 QQ 推不推' },
    { key: 'baseUrl', label: 'OAS 地址', type: 'text', placeholder: 'http://127.0.0.1:22288', hint: '留空就读下面的 OAS 目录里的 config/deploy.yaml；都没有就用 127.0.0.1:22288' },
    { key: 'oasDir', label: 'OAS 项目目录（可选）', type: 'text', placeholder: 'D:\\OnmyojiAutoScript', hint: '填了就自动读 config/deploy.yaml 的 WebuiHost / WebuiPort，也用于找 oasc.ps1' },
    { key: 'target', label: 'OAS 聊天（通知 + 命令）', type: 'text', placeholder: '留空 = 主人私聊', hint: '可填 private:QQ 或 group:群号。通知只发这里；/oas 命令和自然语言也只在这个聊天里生效' },
    { key: 'receiveEnabled', label: '接收 OAS 通知', type: 'switch', hint: '关掉后 OAS webhook 仍返回成功，但不再记录或推送；主动观察不受影响' },
    { key: 'pushEnabled', label: '主动推送', type: 'switch', hint: '关掉后告警、观察、测试都不发 QQ，只写 alerts.jsonl；/oas status 等查询回复不受影响' },
    { key: 'chatEnabled', label: 'QQ 交互', type: 'switch', hint: '关掉后 /oas 命令和自然语言查询都不响应' },
    { key: 'controlEnabled', label: '控制命令', type: 'switch', hint: '关掉后 /oas start|stop|restart 不执行；查询、黑名单和交互仍可用' },
    { key: 'mode', label: '通知口吻', type: 'select', options: [{ value: 'direct', label: '直发原文' }, { value: 'persona', label: '人设转述' }], hint: '人设转述会多等模型几秒；失败自动回退原文' },
    { key: 'instances', label: '只接收这些实例（可选）', type: 'textarea', placeholder: '御魂1\n御魂2', hint: '一行一个；留空接收全部实例。实例名以 OAS /config_list 为准' },
    { key: 'dedupeSec', label: '去重窗口（秒）', type: 'number', min: 0, max: 3600, step: 10, hint: '同一 eventId/签名在这个时间内重复出现就跳过，默认 120' },
    { key: 'mergeSec', label: '合并窗口（秒）', type: 'number', min: 0, max: 600, step: 5, hint: '大于 0 时，窗口内多条告警合成一条发；0 = 逐条发' },
    { key: 'escalateCount', label: '重复几次升级', type: 'number', min: 1, max: 20, step: 1, hint: '去重窗口内重复到这个次数，额外提醒一次，默认 3' },
    { key: 'quietFrom', label: '静默开始（HH:MM）', type: 'text', placeholder: '23:00', hint: '只压 warning/info；fatal/error 不受影响。两个都填才生效' },
    { key: 'quietTo', label: '静默结束（HH:MM）', type: 'text', placeholder: '08:00' },
    { key: 'watchSec', label: '主动观察间隔（秒）', type: 'number', min: 0, max: 3600, step: 10, hint: '轮询 /home/status，运行中变成异常/未运行就提醒；0 = 关。默认 60。连不上时自动退避，最长 6 小时一次，连上即恢复' },
    { key: 'watchRecover', label: '恢复运行时也说一声', type: 'switch', hint: '异常/未运行恢复成运行中时发一条 info' },
    { key: 'doneNotify', label: '全部任务跑完说一声', type: 'switch', hint: '本轮跑过任务的实例全部空闲、且下次执行都在将来（通常是明天）时只推一条汇总；今天晚些还有排期的会等它跑完；有实例异常结束就不报。主动观察关着也会单独轮询状态，约 60 秒一次' },
    { key: 'memoryMode', label: '行为记忆', type: 'select', options: [{ value: 'off', label: '不记' }, { value: 'daily', label: '每日汇总' }, { value: 'each', label: '每次记一条' }], hint: '只记「帮主人启动/停止/重启了游戏脚本」，不记实例名和报错' },
    { key: 'summaryAt', label: '每日汇总时间（HH:MM）', type: 'text', placeholder: '23:50' },
    { key: 'confirmControl', label: '控制前二次确认', type: 'switch', hint: '默认关；开着时先回确认码，30 秒内发 /oas confirm <码> 才执行' },
    { key: 'oascScript', label: 'oasc 脚本路径（可选）', type: 'text', placeholder: '自动找 <OAS 目录>/deploy/launcher/oasc.ps1', hint: '留空就自动找；找不到时回退到 PATH 里的 oasc' },
    { key: 'oascShell', label: '运行 oasc 的 shell（可选）', type: 'text', placeholder: 'Windows 默认 powershell，其他默认 pwsh', hint: '只有用 .ps1 时才需要' },
    { key: 'controlTimeoutSec', label: '控制命令超时（秒）', type: 'number', min: 5, max: 600, step: 5 },
  ],

  setup(api) {
    const stateFile = api.dataDir('state.json')
    const alertsFile = api.dataDir('alerts.jsonl')
    const actionsFile = api.dataDir('actions.jsonl')
    const blackFile = api.dataDir('blacklist.json')
    const state = loadJson(stateFile, { seq: 0, blSeq: 0, actSeq: 0, recent: {}, lastAlert: null, watch: {}, donePending: {}, doneSession: { active: {}, finished: {}, failed: {} }, doneSummaryAt: 0, lastWatchAt: 0, lastSummaryDay: '', pendingConfirm: null })
    const black = loadJson(blackFile, { items: [] })
    if (!Array.isArray(black.items)) black.items = []
    if (!state.recent || typeof state.recent !== 'object') state.recent = {}
    if (!state.watch || typeof state.watch !== 'object') state.watch = {}
    if (!state.donePending || typeof state.donePending !== 'object') state.donePending = {}
    if (!state.doneSession || typeof state.doneSession !== 'object') state.doneSession = { active: {}, finished: {}, failed: {} }
    for (const key of ['active', 'finished', 'failed']) {
      if (!state.doneSession[key] || typeof state.doneSession[key] !== 'object') state.doneSession[key] = {}
    }
    state.doneSummaryAt = num(state.doneSummaryAt, 0)
    const policyFile = api.dataDir('instance-policy.json')
    // 每次读盘，面板/手改文件都能立刻生效；文件不存在/解析失败 = 空策略 = 不限制。
    function policyMap() {
      const p = loadJson(policyFile, { instances: {} })
      return p && typeof p.instances === 'object' && p.instances ? p.instances : {}
    }
    // 只加 actions/hidden 字段，不改任何旧字段；没配的实例原样返回。
    // 返回新对象/新数组，宿主对 status 做了缓存，原地改会串到别的路由。
    function applyInstancePolicy(instances) {
      if (!Array.isArray(instances)) return instances
      const map = policyMap()
      return instances.map((it) => {
        if (!it || typeof it !== 'object') return it
        if (!Object.hasOwn(map, it.name)) return it
        const entry = map[it.name]
        if (!entry || typeof entry !== 'object') return it
        const out = { ...it }
        // 空数组 = 一条都不给（只读），故意跟「没配」区分开。
        if (Array.isArray(entry.actions)) out.actions = entry.actions.map((x) => clean(x, 40)).filter(Boolean)
        if (entry.hidden === true) out.hidden = true
        return out
      })
    }
    let pending = []
    let flushTimer = null

    const settings = () => api.settings() || {}
    const ownerQQ = () => String(api.config()?.ownerQQ || '')
    const receiveOn = () => settings().receiveEnabled !== false
    const pushOn = () => settings().pushEnabled !== false
    const chatOn = () => settings().chatEnabled !== false
    const controlOn = () => settings().controlEnabled !== false
    // 三态主开关（App 叫 mode，扩展里存 mainMode，避免和通知口吻的 mode 撞名）。
    const mainMode = () => {
      const m = String(settings().mainMode || 'on')
      return MAIN_MODES.has(m) ? m : 'on'
    }
    const routeMode = () => {
      const r = String(settings().routeMode || 'qq')
      return ROUTE_MODES.has(r) ? r : 'qq'
    }
    // qq / both 全推；app 不推；split 只推 fatal/error。App 永远能读到全部。
    function qqAllowed(kind) {
      const r = routeMode()
      if (r === 'app') return false
      if (r === 'split') return kind === 'fatal' || kind === 'error'
      return true
    }

    function saveState() {
      const cutoff = Date.now() - 24 * 3600_000
      for (const [sig, rec] of Object.entries(state.recent)) {
        if (num(rec?.lastAt, 0) < cutoff) delete state.recent[sig]
      }
      saveJson(stateFile, state)
    }

    function saveBlack() {
      saveJson(blackFile, black)
    }

    function readAlerts() {
      return readJsonl(alertsFile)
    }

    function readActions() {
      return readJsonl(actionsFile)
    }

    function targetChatId() {
      const t = clean(settings().target, 80)
      if (/^(private|group):/.test(t)) return t
      if (/^\d{5,}$/.test(t)) return `private:${t}`
      return ownerQQ() ? `private:${ownerQQ()}` : ''
    }

    // 通知、命令、自然语言共用一个聊天范围：配了 target 就只在那里用，留空回退主人私聊。
    // 没有 chatId 的调用（面板/内部）不受限，方便测试和调试。
    function inScope(msg) {
      const to = targetChatId()
      const chatId = String(msg?.chatId || '')
      if (!to || !chatId) return true
      return chatId === to
    }

    function readDeploy(file) {
      try {
        const text = readFileSync(file, 'utf8')
        const host = /^\s*WebuiHost\s*:\s*['"]?([^'"\s#]+)/m.exec(text)?.[1]
        const port = /^\s*WebuiPort\s*:\s*['"]?(\d+)/m.exec(text)?.[1]
        return { host: host || '127.0.0.1', port: port ? Number(port) : 22288 }
      } catch (error) {
        return null
      }
    }

    function baseUrl() {
      const direct = clean(settings().baseUrl, 300)
      if (direct) return direct.replace(/\/+$/, '')
      const dir = clean(settings().oasDir, 500)
      if (dir) {
        const y = readDeploy(join(dir, 'config', 'deploy.yaml'))
        if (y) return `http://${y.host}:${y.port}`
      }
      return 'http://127.0.0.1:22288'
    }

    async function fetchJson(path, timeoutMs = 5000) {
      let res
      try {
        res = await fetch(baseUrl() + path, {
          signal: AbortSignal.timeout(timeoutMs),
          headers: { 'user-agent': 'aurabot-oas-notify/0.2' },
        })
      } catch (error) {
        const cause = error.cause?.code || error.cause?.message
        throw new Error(cause ? `${error.message}（${cause}）` : error.message)
      }
      if (!res.ok) throw new Error(`OAS ${path} HTTP ${res.status}`)
      return res.json()
    }

    const fetchStatus = (timeoutMs = 5000) => fetchJson('/home/status', timeoutMs)

    async function fetchConfigList() {
      const j = await fetchJson('/config_list')
      const list = Array.isArray(j) ? j : (Array.isArray(j?.list) ? j.list : [])
      return list.map((x) => (typeof x === 'string' ? clean(x, 80) : clean(x?.name || x?.config_name || '', 80))).filter(Boolean)
    }

    function allowedInstance(name) {
      const raw = String(settings().instances || '').trim()
      if (!raw) return true
      const list = raw.split(/[\n,，;；]+/).map((x) => x.trim()).filter(Boolean)
      return !list.length || list.includes(name)
    }

    function inQuiet(kind, now = new Date()) {
      if (kind === 'fatal' || kind === 'error') return false
      const from = parseHM(settings().quietFrom)
      const to = parseHM(settings().quietTo)
      if (from == null || to == null || from === to) return false
      const m = now.getHours() * 60 + now.getMinutes()
      return from < to ? (m >= from && m < to) : (m >= from || m < to)
    }

    function persistAlert(alert, status, note = '') {
      state.seq = num(state.seq, 0) + 1
      const route = routeMode()
      const pushed = status === 'queued' || status === 'escalated' || status === 'sent'
      const row = {
        id: 'a' + state.seq,
        seq: state.seq,
        at: alert.at,
        sig: alert.sig,
        title: alert.title,
        content: alert.content,
        instance: alert.instance,
        task: alert.task,
        kind: alert.kind,
        eventId: alert.eventId,
        status,
        route,
        qqStatus: pushed ? 'sent' : 'skipped',
        appVisible: true,
      }
      if (note) row.note = note
      appendJsonl(alertsFile, row)
      state.lastAlert = {
        id: row.id, seq: row.seq, sig: alert.sig, instance: alert.instance,
        task: alert.task, kind: alert.kind, content: alert.content, at: alert.at,
      }
      const all = readAlerts()
      if (all.length > MAX_ALERTS) {
        try { writeFileSync(alertsFile, all.slice(-MAX_ALERTS).map((r) => JSON.stringify(r)).join('\n') + '\n') } catch (error) {}
      }
      return row
    }

    function recordAction(row) {
      state.actSeq = num(state.actSeq, 0) + 1
      const out = { id: 'c' + state.actSeq, seq: state.actSeq, ...row }
      appendJsonl(actionsFile, out)
      const all = readActions()
      if (all.length > MAX_ACTIONS) {
        try { writeFileSync(actionsFile, all.slice(-MAX_ACTIONS).map((r) => JSON.stringify(r)).join('\n') + '\n') } catch (error) {}
      }
      return out
    }

    // 告警/观察/测试走的推送口：受 pushEnabled + routeMode 管。
    async function sendPush(text) {
      if (!pushOn()) return false
      const to = targetChatId()
      if (!to) {
        api.log.warn('OAS 通知没有目标：主人 QQ 未配置，面板也没填 target')
        return false
      }
      await api.sendText(to, text)
      return true
    }

    async function compose(alert, extra = '') {
      const direct = formatAlert(alert, extra)
      if (String(settings().mode || 'direct') !== 'persona') return direct
      try {
        const persona = api.core.personas?.current?.() || ''
        const system = [
          persona,
          '你在转述一条游戏脚本的告警。只保留事实（哪个实例、什么任务、什么错误），用你自己的口气说一两句；不要编造，不要堆栈和路径，不要列条目。',
        ].filter(Boolean).join('\n\n')
        const out = await withTimeout(api.ask({ system, text: direct, maxTokens: 180 }), 5000)
        const text = String(out || '').trim()
        return text || direct
      } catch (error) {
        api.log.warn('OAS 告警人设转述失败，回退原文：', error.message)
        return direct
      }
    }

    async function sendAlert(alert, extra = '') {
      const text = await compose(alert, extra)
      return sendPush(text)
    }

    async function flush() {
      if (!pushOn()) { pending.splice(0); return false }
      const list = pending.splice(0)
      if (!list.length) return
      if (list.length === 1) return sendAlert(list[0])
      const groups = new Map()
      for (const alert of list) {
        const key = alert.instance || ''
        if (!groups.has(key)) groups.set(key, [])
        groups.get(key).push(alert)
      }
      const lines = []
      for (const [instance, arr] of groups) {
        lines.push(`【OAS】${instance || '通知'} · ${arr.length} 条`)
        for (const alert of arr) {
          lines.push(`- ${KIND_LABEL[alert.kind] || '消息'}${alert.task ? ' · ' + alert.task : ''}：${clean(alert.content || alert.title, 300)}`)
        }
      }
      return sendPush(lines.join('\n'))
    }

    function enqueue(alert) {
      const mergeSec = num(settings().mergeSec, 0)
      if (mergeSec <= 0) {
        // 不合并时等发送完成再回 webhook：OAS 能立刻知道这次有没有送达。
        return sendAlert(alert).catch((error) => {
          api.log.warn('OAS 告警发送失败：', error.message)
          return false
        })
      }
      pending.push(alert)
      if (flushTimer) return undefined
      flushTimer = api.later(mergeSec * 1000, () => {
        flushTimer = null
        flush().catch((error) => api.log.warn('OAS 合并告警发送失败：', error.message))
      })
      return undefined
    }

    async function handleNotify(body, { forceQq = false } = {}) {
      // off：完全不处理，也不写。paused：仍记录，但不推 QQ（App 恢复后不断档）。
      const main = mainMode()
      if (main === 'off') return { ok: true, disabled: true, reason: 'off' }
      const alert = normalizePayload(body)
      if (!allowedInstance(alert.instance)) {
        const row = persistAlert(alert, 'skipped', '实例不在白名单')
        saveState()
        return { ok: true, skipped: true, id: row.id, seq: row.seq, reason: 'instance' }
      }
      const muted = matchBlacklist(black.items, alert)
      if (muted) {
        const row = persistAlert(alert, 'muted', muted.id)
        saveState()
        return { ok: true, muted: true, id: row.id, seq: row.seq }
      }
      const now = Date.now()
      const dedupeSec = num(settings().dedupeSec, 120)
      const decision = decideAlert(state.recent, alert, { now, dedupeSec, escalateCount: num(settings().escalateCount, 3) })
      state.recent[alert.sig] = decision.rec
      if (decision.action === 'skip') {
        const row = persistAlert(alert, 'deduped')
        saveState()
        return { ok: true, deduped: true, id: row.id, seq: row.seq }
      }
      if (main === 'paused') {
        const row = persistAlert(alert, 'paused')
        saveState()
        return { ok: true, paused: true, id: row.id, seq: row.seq }
      }
      if (inQuiet(alert.kind)) {
        const row = persistAlert(alert, 'quiet')
        saveState()
        return { ok: true, quiet: true, id: row.id, seq: row.seq }
      }
      if (!pushOn()) {
        const row = persistAlert(alert, 'push-off')
        saveState()
        return { ok: true, id: row.id, seq: row.seq, pushDisabled: true }
      }
      // 收工提示是主人明确要的完成通知，split 模式下也推 QQ；app 模式仍然只进 App。
      if (!qqAllowed(alert.kind) && !forceQq) {
        const row = persistAlert(alert, 'app')
        saveState()
        return { ok: true, id: row.id, seq: row.seq, appOnly: true }
      }
      const row = persistAlert(alert, decision.action === 'escalate' ? 'escalated' : 'queued')
      saveState()
      if (decision.action === 'escalate') {
        await sendAlert(alert, `（同一问题在 ${fmtWindow(dedupeSec)} 内重复了 ${decision.rec.count} 次）`)
      } else {
        await enqueue(alert)
      }
      return { ok: true, id: row.id, seq: row.seq, action: decision.action }
    }

    // ---------- 主动观察 ----------

    // 连续失败次数（只在内存里，重启归零）。OAS 没开/连不上时用它做指数退避，
    // 避免每 30s 刷一条 ECONNREFUSED；一旦连上立刻回到 watchSec 的正常频率。
    let watchFail = 0

    async function applyWatch(json, now = Date.now(), { down = true, done = true } = {}) {
      const list = Array.isArray(json?.instances) ? json.instances : []
      const alerts = []
      for (const it of list) {
        if (!it || !clean(it.name, 80)) continue
        const name = clean(it.name, 80)
        const prev = state.watch[name]
        const schedule = it.schedule && typeof it.schedule === 'object' ? it.schedule : null
        const next = {
          state: clean(it.state, 40),
          runningTask: clean(it.runningTask, 80),
          startedAt: num(it.taskStartedAt ?? it.startedAt, 0),
          instanceStartedAt: num(it.instanceStartedAt, 0),
          nextRun: clean(it.nextRun, 40),
          pending: schedule && Array.isArray(schedule.pending) ? schedule.pending.length : null,
          waitingNext: schedule && Array.isArray(schedule.waiting) && schedule.waiting[0]
            ? clean(schedule.waiting[0].next_run, 40)
            : '',
          lastErrorAt: num(it.lastError?.at, 0),
          at: now,
        }
        if (down) {
          const payload = buildWatchAlert(name, prev, next, now, { recover: settings().watchRecover !== false })
          if (payload) alerts.push(payload)
        }
        if (done) {
          // 全局聚合：只把本轮真正跑过任务的实例算进来；还没跑、但今天晚些时候
          // 还有排期的实例也先占住，避免提前报「全部完成」。
          const session = state.doneSession
          const running = Boolean(next.runningTask)
          const scheduledToday = scheduledLaterToday(next.waitingNext, now)
          if (running) {
            const entry = session.active[name] || { since: now }
            entry.lastRunAt = now
            delete entry.scheduled
            session.active[name] = entry
            delete session.finished[name]
            delete session.failed[name]
            delete state.donePending[name]
          } else {
            const active = session.active[name]
            if (active && !active.scheduled) {
              // 真正跑过任务的实例
              if (isDoneIdle(next, now) && !scheduledToday) {
                if (now - num(active.lastRunAt, 0) > DONE_MAX_AGE_MS) {
                  // 太久没跑过才空闲：静默丢弃，不补报「完成」。
                  delete state.donePending[name]
                  delete session.active[name]
                } else {
                  // 连续两次空闲才确认，避开任务之间的短暂空档；又开始跑任务会撤销候选。
                  const waiting = state.donePending[name]
                  if (!waiting) {
                    state.donePending[name] = { at: now, nextRun: next.nextRun || next.waitingNext }
                  } else if (now - num(waiting.at, 0) >= DONE_CONFIRM_MS) {
                    delete state.donePending[name]
                    delete session.active[name]
                    session.finished[name] = { at: now, nextRun: next.nextRun || next.waitingNext }
                  }
                }
              } else {
                delete state.donePending[name]
                if (!scheduledToday) {
                  const recentError = num(next.lastErrorAt, 0) && now - num(next.lastErrorAt, 0) < DONE_RECENT_ERROR_MS
                  // 异常/停止就结束本轮，避免永远等；任务之间的空档（仍在 running）继续等。
                  if (next.state === 'warning' || next.state === 'inactive' || recentError) {
                    delete session.active[name]
                    session.failed[name] = { at: now }
                  }
                }
                // scheduledToday：今天还有任务，继续等，不算失败。
              }
            } else if (scheduledToday) {
              // 还没跑、但今天晚些有排期：占住等待集合，等它真正跑完。
              if (!active) session.active[name] = { since: now, scheduled: true, lastRunAt: 0 }
              delete state.donePending[name]
            } else if (active && active.scheduled) {
              // 排期时间已过：仍显示「已到期且进程在跑」才继续等，否则放弃这条计划。
              const stillExpected = num(next.pending, 0) > 0 && next.state === 'running'
              if (!stillExpected) {
                delete state.donePending[name]
                delete session.active[name]
              }
            }
          }
        }
        state.watch[name] = next
      }
      if (done && list.length) {
        // 实例从 /home/status 里消失时不能让它一直占着「还没结束」。
        const present = new Set(list.map((it) => clean(it?.name, 80)).filter(Boolean))
        for (const name of Object.keys(state.doneSession.active)) {
          if (!present.has(name)) {
            const wasScheduled = state.doneSession.active[name]?.scheduled
            delete state.doneSession.active[name]
            delete state.donePending[name]
            // 只是「今天有排期」的实例消失不算失败，别因此压掉本轮汇总。
            if (!wasScheduled) state.doneSession.failed[name] = { at: now }
          }
        }
        const session = state.doneSession
        const finished = Object.keys(session.finished)
        const failed = Object.keys(session.failed)
        // 等最后一个在跑的实例也收工后，只合成一条；有实例异常结束就不报「全部完成」。
        if (Object.keys(session.active).length === 0 && (finished.length || failed.length)) {
          if (finished.length && !failed.length) {
            // 最后再等一个轮询窗口，防止刚确认完又有实例晚一步启动。
            if (!state.doneSummaryAt) {
              state.doneSummaryAt = now
            } else if (now - num(state.doneSummaryAt, 0) >= DONE_CONFIRM_MS) {
              const summary = buildDoneSummary(session.finished, now)
              if (summary) alerts.push(summary)
              state.doneSession = { active: {}, finished: {}, failed: {} }
              state.donePending = {}
              state.doneSummaryAt = 0
            }
          } else {
            // 有异常结束：错误已单独报过，不再补「全部完成」，直接清掉本轮。
            state.doneSession = { active: {}, finished: {}, failed: {} }
            state.donePending = {}
            state.doneSummaryAt = 0
          }
        } else {
          state.doneSummaryAt = 0
        }
      }
      state.lastWatchAt = now
      saveState()
      for (const payload of alerts) await handleNotify(payload, { forceQq: payload.done === true })
      return alerts
    }

    async function tickWatch(now = Date.now()) {
      if (mainMode() !== 'on') return []
      const sec = num(settings().watchSec, 60)
      // 主动观察关了也可能要收工提示：单独用 60 秒轮询，只判完成，不发异常告警。
      const doneOn = settings().doneNotify !== false
      if (sec <= 0 && !doneOn) return []
      const baseSec = sec > 0 ? sec : 60
      // 正常按 watchSec 轮询；连续失败时指数退避（60s → 120s → …），最长 6 小时一次。
      // 之前失败不更新 lastWatchAt，导致 OAS 一挂就退化成每 30s 重试刷屏，这里一并修掉。
      // 只靠收工提示轮询时把上限压到 15 分钟：否则 OAS 停机几小时后重新上线，
      // 可能要等很久才恢复轮询，错过「刚跑完」的窗口。
      const maxBackoff = sec > 0 ? 21600 : 900
      const backoff = Math.min(baseSec * 2 ** Math.min(watchFail, 12), maxBackoff)
      if (num(state.lastWatchAt, 0) && now - num(state.lastWatchAt, 0) < backoff * 1000) return []
      let json
      try {
        json = await fetchStatus()
      } catch (error) {
        watchFail += 1
        state.lastWatchAt = now
        saveState()
        api.log.debug('OAS 状态轮询失败：', error.message)
        return []
      }
      watchFail = 0
      return applyWatch(json, now, { down: sec > 0, done: doneOn })
    }

    // ---------- 受控执行 ----------

    function invocationOf(scriptKey, shellKey, defaultName, launcher) {
      const script = clean(settings()[scriptKey], 500)
      const dir = clean(settings().oasDir, 500)
      const file = script || (dir ? join(dir, 'deploy', 'launcher', launcher) : '')
      const shell = clean(settings()[shellKey], 200) || (process.platform === 'win32' ? 'powershell' : 'pwsh')
      if (file && existsSync(file)) return { command: shell, prefix: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', file] }
      return { command: defaultName, prefix: [] }
    }

    function oascInvocation() {
      return invocationOf('oascScript', 'oascShell', 'oasc', 'oasc.ps1')
    }

    function oasInvocation() {
      return invocationOf('oasScript', 'oasShell', 'oas', 'oas.ps1')
    }

    function runCommand(inv, args) {
      const spawnFn = api.spawn || spawn
      const timeoutMs = Math.max(5, num(settings().controlTimeoutSec, 60)) * 1000
      return new Promise((resolve) => {
        let out = ''
        let err = ''
        let child
        try {
          child = spawnFn(inv.command, [...inv.prefix, ...args], { windowsHide: true, env: process.env })
        } catch (error) {
          return resolve({ ok: false, code: -1, message: error.message, stdout: '', stderr: '' })
        }
        let done = false
        const finish = (result) => {
          if (done) return
          done = true
          clearTimeout(timer)
          resolve(result)
        }
        const timer = setTimeout(() => {
          try { child.kill?.() } catch (error) {}
          finish({ ok: false, code: -1, message: '控制命令超时', stdout: out, stderr: err })
        }, timeoutMs)
        if (timer && typeof timer.unref === 'function') timer.unref()
        child.stdout?.on('data', (d) => { out += d })
        child.stderr?.on('data', (d) => { err += d })
        child.on?.('error', (error) => finish({ ok: false, code: -1, message: error.message, stdout: out, stderr: err }))
        child.on?.('close', (code) => finish({
          ok: code === 0,
          code,
          message: (err || out || '').trim().slice(-800),
          stdout: out,
          stderr: err,
        }))
      })
    }

    const runOasc = (args) => runCommand(oascInvocation(), args)
    const runOas = (args) => runCommand(oasInvocation(), args)

    function beforeOf(name) {
      return state.watch?.[name]?.state || ''
    }

    function collect(result, target, label, before) {
      target.results.push({ ...(label ? { instance: label } : {}), ok: result.ok, message: result.ok ? '已提交' : result.message, before })
      target.stdout = (target.stdout || '') + (result.stdout || '')
      target.stderr = (target.stderr || '') + (result.stderr || '')
      return result
    }

    /** 按动作映射到 oasc / oas，返回逐实例结果；不拼 shell，参数一律数组。 */
    async function runMapped(action, params, instances, names) {
      const out = { results: [], stdout: '', stderr: '' }
      if (action === 'start' || action === 'stop' || action === 'restart' || action === 'disable' || action === 'enable') {
        const labelOf = { start: '启动完成', stop: '停止完成', disable: '已停用', enable: '已启用' }
        for (const name of instances) {
          if (action === 'restart') {
            const stop = await runOasc(['stop', name])
            out.stdout += stop.stdout || ''
            out.stderr += stop.stderr || ''
            if (!stop.ok) {
              out.results.push({ instance: name, ok: false, message: '停止失败：' + stop.message, before: beforeOf(name) })
              continue
            }
            await sleep(1000)
            const start = await runOasc(['start', name])
            out.stdout += start.stdout || ''
            out.stderr += start.stderr || ''
            out.results.push({ instance: name, ok: start.ok, message: start.ok ? '重启完成' : '启动失败：' + start.message, before: beforeOf(name) })
          } else {
            const r = await runOasc([action, name])
            out.stdout += r.stdout || ''
            out.stderr += r.stderr || ''
            out.results.push({ instance: name, ok: r.ok, message: r.ok ? (labelOf[action] || '完成') : r.message, before: beforeOf(name) })
          }
        }
        return out
      }
      if (action === 'stopall') {
        const r = await runOasc(['stopall'])
        const list = names.length ? names : Object.keys(state.watch || {})
        if (!list.length) out.results.push({ ok: r.ok, message: r.ok ? '已全部停止' : r.message, before: '' })
        else for (const name of list) out.results.push({ instance: name, ok: r.ok, message: r.ok ? '已全部停止' : r.message, before: beforeOf(name) })
        out.stdout = r.stdout
        out.stderr = r.stderr
        return out
      }
      if (action.startsWith('solo-')) {
        const command = SOLO_COMMAND[action] || action
        const args = [command, ...instances]
        // explor-raid 的脚本不收 --dry-run，别给它塞。
        if (params.dryRun === true && command !== 'explor-raid') args.push('--dry-run')
        const r = await runOasc(args)
        const list = instances.length ? instances : ['']
        for (const name of list) out.results.push({ ...(name ? { instance: name } : {}), ok: r.ok, message: r.ok ? '已提交' : r.message, before: beforeOf(name) })
        out.stdout = r.stdout
        out.stderr = r.stderr
        return out
      }
      if (action === 'runtask') {
        const args = ['runtask', clean(params.task, 120), ...instances]
        if (params.dryRun === true) args.push('--dry-run')
        const r = await runOasc(args)
        for (const name of (instances.length ? instances : [''])) out.results.push({ ...(name ? { instance: name } : {}), ok: r.ok, message: r.ok ? '已提交' : r.message, before: beforeOf(name) })
        out.stdout = r.stdout
        out.stderr = r.stderr
        return out
      }
      if (action === 'analyze') {
        const r = await runOasc(['analyze'])
        collect(r, out, '', '')
        out.results[0].message = r.ok ? '统计完成' : r.message
        return out
      }
      if (action === 'evo-status') {
        const r = await runOasc(['evo', 'status'])
        collect(r, out, '', '')
        out.results[0].message = r.ok ? '已获取进化状态' : r.message
        return out
      }
      if (action === 'evo-start' || action === 'evo-stop') {
        const args = ['evo', action === 'evo-start' ? 'start' : 'stop']
        if (params.dryRun === true) args.push('--dry-run')
        const r = await runOasc(args)
        collect(r, out, '', '')
        return out
      }
      if (action === 'evo-set') {
        const args = ['evo', 'set', ...paramList(params.pairs)]
        if (params.apply === true) args.push('--apply')
        const r = await runOasc(args)
        collect(r, out, '', '')
        out.results[0].message = r.ok ? (params.apply === true ? '已写入' : '已预览') : r.message
        return out
      }
      if (action === 'oas-run') {
        const r = await runOas(['run', clean(params.script, 300), ...paramList(params.args)])
        collect(r, out, '', '')
        out.results[0].message = r.ok ? '脚本已执行' : r.message
        return out
      }
      if (action === 'backend-start') {
        const args = ['start']
        if (params.noMumu === true) args.push('--no-mumu')
        const r = await runOas(args)
        collect(r, out, '', '')
        out.results[0].message = r.ok ? '已提交' : r.message
        return out
      }
      if (action === 'backend-stop') {
        const r = await runOas(['stop'])
        collect(r, out, '', '')
        out.results[0].message = r.ok ? '已停止' : r.message
        return out
      }
      if (action === 'backend-status') {
        const r = await runOas(['status'])
        collect(r, out, '', '')
        out.results[0].message = r.ok ? '已获取环境状态' : r.message
        return out
      }
      out.results.push({ ok: false, message: '这个动作还没接', before: '' })
      return out
    }

    function validScript(script) {
      const s = clean(script, 300)
      if (!s || !s.endsWith('.py')) return false
      if (s.startsWith('/') || /^[A-Za-z]:/.test(s) || s.includes('..')) return false
      if (/[\s;&|`$<>"'*?]/.test(s)) return false
      return true
    }

    /** 给宿主 /open/app/oas/control 用：结构化结果，一行一个实例。 */
    async function controlAction(action, params = {}, meta = {}) {
      if (!controlOn()) return { ok: false, code: 400, message: '控制命令已关闭，先在面板打开' }
      const spec = CONTROL_SPECS.get(action)
      if (!spec) return { ok: false, code: 400, message: '没有这个控制动作' }
      if (spec.enabled === false) return { ok: false, code: 400, message: '这个动作在面板里关掉了' }
      const p = params && typeof params === 'object' ? params : {}
      const instances = paramList(p.instances)
      let names = []
      const needNames = Boolean(spec.params.instances) || action === 'stopall' || action.startsWith('solo-') || action === 'runtask'
      if (needNames) {
        try {
          names = await fetchConfigList()
        } catch (error) {
          return { ok: false, code: 400, message: `先确认实例名：查不到 /config_list（${error.message}）` }
        }
        if (spec.params.instances === 'required' && !instances.length) {
          return { ok: false, code: 400, message: '要操作哪个实例？', instances: names }
        }
        const bad = instances.filter((name) => !names.includes(name))
        if (bad.length) return { ok: false, code: 400, message: `没有这些实例：${bad.join('、')}。现有：${names.join('、') || '（空）'}`, instances: names }
        // 白名单越界：一批里只要有一个不允许就整批拒绝，别执行一半。
        const policy = policyMap()
        const denied = instances.filter((name) => {
          if (!Object.hasOwn(policy, name)) return false
          const entry = policy[name]
          if (!entry || typeof entry !== 'object' || !Array.isArray(entry.actions)) return false
          return !entry.actions.includes(action)
        })
        if (denied.length) {
          const name = denied[0]
          return {
            ok: false,
            code: 400,
            error: 'instance-action-not-allowed',
            instance: name,
            action,
            allowed: Array.isArray(policy[name]?.actions) ? policy[name].actions : [],
            message: `${name}不支持「${spec.label || action}」`,
          }
        }
      }
      if (spec.params.task && !clean(p.task, 120)) return { ok: false, code: 400, message: '要跑哪个任务？' }
      if (spec.params.script && !validScript(p.script)) {
        return { ok: false, code: 400, message: '脚本路径要相对 OAS 项目目录、以 .py 结尾，不能是绝对路径或含 ..' }
      }
      const { results, stdout, stderr } = await runMapped(action, p, instances, names)
      const allOk = results.length > 0 && results.every((r) => r.ok !== false)
      let last = null
      for (const r of results) {
        last = recordAction({
          at: Date.now(),
          chatId: clean(meta.chatId, 80),
          userId: clean(meta.userId, 80),
          action,
          ...(r.instance ? { instance: r.instance } : {}),
          before: r.before || '',
          ok: r.ok !== false,
          message: r.message || '',
          source: clean(meta.source, 20) || 'app',
          requestId: clean(meta.requestId, 120),
          params: sanitizeParams(p),
        })
        if (r.ok !== false && r.instance && ACTION_STATE[action]) {
          state.watch[r.instance] = { ...(state.watch[r.instance] || {}), state: ACTION_STATE[action], at: Date.now() }
        }
        if (r.ok !== false && CONTROL_ACTIONS.has(action) && String(settings().memoryMode) === 'each') rememberAction(action)
      }
      saveState()
      const out = { ok: allOk, action, results, ...(last ? { audit: { seq: last.seq, id: last.id } } : {}) }
      if (action === 'oas-run') {
        out.stdout = clipText(stdout)
        out.stderr = clipText(stderr)
      }
      if (!allOk) out.message = '有一部分没成'
      return out
    }

    /** QQ 的 /oas start|stop|restart：复用 controlAction，返回人话。 */
    async function control(action, instances, meta = {}) {
      if (!instances.length) return '要操作哪个实例？例如 /oas start 御魂1'
      const r = await controlAction(action, { instances }, { ...meta, source: 'qq' })
      if (r.code === 400 && !r.results) return r.message
      if (!r.results) return r.message || '没执行'
      return r.results.map((x) => `${x.instance || 'OAS'}：${x.message}`).join('\n')
    }

    function rememberAction(action) {
      const memory = api.use('memory')
      if (!memory?.addEvent) return
      const label = action === 'start' ? '启动' : action === 'stop' ? '停止' : '重启'
      try {
        memory.addEvent({ text: `帮主人${label}了一个游戏脚本。`, tags: ['oas', '日常'], importance: 0.4 })
      } catch (error) {
        api.log.warn('OAS 行为记忆写入失败：', error.message)
      }
    }

    async function tickSummary(now = Date.now()) {
      if (String(settings().memoryMode || 'daily') !== 'daily') return ''
      const at = parseHM(settings().summaryAt) ?? (23 * 60 + 50)
      const d = new Date(now)
      if (d.getHours() * 60 + d.getMinutes() < at) return ''
      const today = dayKey(now)
      if (state.lastSummaryDay === today) return ''
      const text = summarizeActions(readActions(), today)
      state.lastSummaryDay = today
      saveState()
      if (!text) return ''
      const memory = api.use('memory')
      if (!memory?.addEvent) return ''
      try {
        memory.addEvent({ text, tags: ['oas', '日常'], importance: 0.4 })
      } catch (error) {
        api.log.warn('OAS 每日汇总写入失败：', error.message)
        return ''
      }
      return text
    }

    function pendingConfirmOf(action, instances, meta) {
      const token = String(Date.now()).slice(-6)
      state.pendingConfirm = { token, action, instances, at: Date.now(), chatId: clean(meta.chatId, 80), userId: clean(meta.userId, 80) }
      saveState()
      const label = action === 'start' ? '启动' : action === 'stop' ? '停止' : '重启'
      return `要${label} ${instances.join('、')}？30 秒内发 /oas confirm ${token}`
    }

    function takeConfirm(token, meta) {
      const p = state.pendingConfirm
      if (!p) return { error: '没有待确认的操作。' }
      if (Date.now() - num(p.at, 0) > 30_000) {
        state.pendingConfirm = null
        saveState()
        return { error: '确认超时，请重新发命令。' }
      }
      if (String(token) !== String(p.token)) return { error: '确认码不对。' }
      if (p.chatId && meta.chatId && p.chatId !== meta.chatId) return { error: '确认要在发起命令的聊天里。' }
      if (p.userId && meta.userId && p.userId !== meta.userId) return { error: '确认要由发起命令的人来发。' }
      state.pendingConfirm = null
      saveState()
      return { action: p.action, instances: p.instances }
    }

    // ---------- 黑名单 / 命令 ----------

    function findAlert(ref) {
      const key = String(ref || '').replace(/^#/, '').trim()
      if (!key) return null
      const rows = readAlerts()
      return rows.find((r) => String(r.id) === key || String(r.eventId) === key || String(r.sig) === key) || null
    }

    function mute(rest) {
      const which = rest[0] || 'last'
      const all = rest.includes('all')
      const alert = which === 'last' ? state.lastAlert : findAlert(which)
      if (!alert) return '没有找到要静音的告警；先发一次 /oas errors 看看编号。'
      const scope = all ? 'all' : 'exact'
      const hit = black.items.find((x) => x.scope === scope && (scope === 'all'
        ? x.instance === (alert.instance || '') && x.kind === (alert.kind || '')
        : x.sig === alert.sig))
      if (hit) return '这条已经在黑名单里了。'
      state.blSeq = num(state.blSeq, 0) + 1
      black.items.push({
        id: 'bl' + state.blSeq,
        scope,
        sig: alert.sig,
        instance: alert.instance || '',
        task: alert.task || '',
        kind: alert.kind || '',
        content: alert.content || '',
        at: Date.now(),
      })
      saveBlack()
      saveState()
      return `已加入黑名单（${all ? '该实例同类告警' : '完全相同的告警'}）。`
    }

    function unmute(rest) {
      const which = rest[0] || 'last'
      const alert = which === 'last' ? state.lastAlert : findAlert(which)
      if (!alert) return '没有找到要取消的告警。'
      const before = black.items.length
      black.items = black.items.filter((x) => !(x.sig === alert.sig
        || (x.scope === 'all' && x.instance === (alert.instance || '') && x.kind === (alert.kind || ''))))
      if (black.items.length === before) return '这条不在黑名单里。'
      saveBlack()
      return '已从黑名单移除。'
    }

    function seqOfRow(row, index = 0) {
      const direct = num(row?.seq, 0)
      if (direct > 0) return Math.floor(direct)
      const m = /(\d+)\s*$/.exec(String(row?.id || ''))
      return m ? Number(m[1]) : index + 1
    }

    /** 给宿主 /open/app/oas/mute 用：按 seq 静音一条，返回 unmute 要用的 id。 */
    function muteAlert({ seq, scope } = {}) {
      const rows = readAlerts()
      const target = rows.find((r, i) => seqOfRow(r, i) === Number(seq))
      if (!target) return { ok: false, code: 404, message: '没找到这条告警' }
      const sc = scope === 'all' ? 'all' : 'exact'
      const hit = black.items.find((x) => (sc === 'all'
        ? x.scope === 'all' && x.instance === (target.instance || '') && x.kind === (target.kind || '')
        : x.scope === 'exact' && x.sig === target.sig))
      if (hit) return { ok: true, item: hit, message: '这条已经在黑名单里了' }
      state.blSeq = num(state.blSeq, 0) + 1
      const item = {
        id: 'bl' + state.blSeq,
        scope: sc,
        sig: target.sig || '',
        instance: target.instance || '',
        task: target.task || '',
        kind: target.kind || '',
        content: target.content || '',
        at: Date.now(),
      }
      black.items.push(item)
      saveBlack()
      saveState()
      return { ok: true, item, message: '已静音' }
    }

    /** 给宿主 /open/app/oas/unmute 用：失败要给 code + message，不能静默成功。 */
    function unmuteAlert({ id } = {}) {
      const key = String(id || '').trim()
      if (!key) return { ok: false, code: 400, message: '缺少要撤销的 id' }
      const hit = black.items.find((x) => String(x.id) === key)
      if (!hit) return { ok: false, code: 404, message: '这条不在黑名单里' }
      black.items = black.items.filter((x) => String(x.id) !== key)
      saveBlack()
      return { ok: true, id: key, message: '已取消静音' }
    }

    function listBlacklist() {
      if (!black.items.length) return '黑名单是空的。'
      return black.items.slice(-20).map((x) => `${x.id} · ${x.scope === 'all' ? '同类' : '精确'} · ${x.instance || 'OAS'}${x.task ? ' · ' + x.task : ''} · ${KIND_LABEL[x.kind] || x.kind || ''}`).join('\n')
    }

    function helpText() {
      return [
        '/oas status — 看 OAS 实例状态',
        '/oas errors [--all] — 看最近告警',
        '/oas actions — 看最近控制记录',
        '/oas start|stop|restart <实例...> — 控制实例（需确认时按提示回 confirm）',
        '/oas confirm <码> — 确认一次控制',
        '/oas mute last|#编号 [all] — 静音这条（加 all 静音该实例同类）',
        '/oas unmute last|#编号 — 取消静音',
        '/oas blacklist — 看黑名单',
      ].join('\n')
    }

    async function handleCommand(arg, msg = {}) {
      if (!inScope(msg)) return ''
      if (!chatOn()) return ''
      // off 是「完全不处理」；paused 只停主动推送，显式命令/问答仍然回。
      if (mainMode() === 'off') return ''
      const parts = String(arg || '').trim().split(/\s+/).filter(Boolean)
      const cmd = String(parts.shift() || 'help').toLowerCase()
      const meta = { chatId: msg.chatId || '', userId: msg.userId || '' }
      if (cmd === 'status' || cmd === '状态') {
        try { return formatStatus(await fetchStatus()) } catch (error) { return `查不到 OAS 状态：${error.message}` }
      }
      if (cmd === 'errors' || cmd === '错误' || cmd === '报错') {
        const all = parts.includes('--all') || parts.includes('all')
        return formatErrors(readAlerts(), all)
      }
      if (cmd === 'actions' || cmd === '控制' || cmd === '记录') return formatActions(readActions())
      if (cmd === 'mute' || cmd === '静音') return mute(parts)
      if (cmd === 'unmute' || cmd === '取消静音') return unmute(parts)
      if (cmd === 'blacklist' || cmd === '黑名单') return listBlacklist()
      if (cmd === 'confirm' || cmd === '确认') {
        if (!controlOn()) return '控制命令已关闭。'
        const taken = takeConfirm(parts[0], meta)
        if (taken.error) return taken.error
        return control(taken.action, taken.instances, meta)
      }
      const parsed = parseControl([cmd, ...parts])
      if (parsed) {
        if (!controlOn()) return '控制命令已关闭。'
        if (settings().confirmControl === true) return pendingConfirmOf(parsed.action, parsed.instances, meta)
        return control(parsed.action, parsed.instances, meta)
      }
      return helpText()
    }

    api.command({
      name: 'oas',
      aliases: ['OAS'],
      desc: 'OAS 联动：/oas status | errors | actions | start | stop | restart | mute | blacklist',
      run: (arg, msg) => handleCommand(arg, msg),
    })

    // 主人私聊或指定群里的自然语言查询：接管但不写聊天流水（noMemory）。
    api.on('message', async (msg) => {
      if (!msg || !api.isOwner(msg.userId)) return false
      if (!inScope(msg) || !chatOn()) return false
      if (mainMode() === 'off') return false
      const text = String(msg.text || '').trim()
      if (!/\boas\b/i.test(text)) return false
      let reply = ''
      if (/(报错|错误)/i.test(text)) reply = formatErrors(readAlerts(), /全部|所有|--all/i.test(text))
      else if (/黑名单/i.test(text)) reply = listBlacklist()
      else if (/(状态|进度|怎么样|情况)/i.test(text)) {
        try { reply = formatStatus(await fetchStatus()) } catch (error) { reply = `查不到 OAS 状态：${error.message}` }
      } else {
        return false
      }
      await api.sendText(msg.chatId, reply)
      return { handled: true, noMemory: true }
    })

    // OAS custom provider 的 webhook。默认只允许本机（宿主的面板闸），同机 OAS 直接 POST 即可。
    api.route('/notify', async (req) => {
      if (!receiveOn()) return { ok: true, disabled: true, reason: 'receive' }
      let body = {}
      try { body = await api.core.http.body(req) } catch (error) {}
      try {
        return await handleNotify(body)
      } catch (error) {
        api.log.warn('OAS 通知处理失败：', error.message)
        return { ok: false, message: error.message }
      }
    })

    api.route('/status', async () => {
      try { return { ok: true, ...(await fetchStatus()) } } catch (error) { return { ok: false, message: error.message } }
    })
    api.route('/alerts', async () => ({ ok: true, items: readAlerts().slice(-50).reverse() }))
    api.route('/actions', async () => ({ ok: true, items: readActions().slice(-50).reverse() }))
    api.route('/blacklist', async () => ({ ok: true, items: black.items }))
    api.route('/unmute', async (req) => {
      const body = await api.core.http.body(req)
      return { ok: true, message: unmute([String(body?.id || 'last')]) }
    })
    api.route('/flush', async () => { await flush(); return { ok: true } })
    api.route('/test', async () => {
      const alert = normalizePayload({ title: 'OAS 测试', content: '这是一条来自 RimBot 面板的测试通知。', instance: '测试', task: 'Test', kind: 'info' })
      const r = await handleNotify(alert)
      const pushed = r.action === 'send' || r.action === 'escalate'
      const message = r.pushDisabled
        ? '主动推送已关闭，只在 alerts.jsonl 里记了一笔'
        : pushed ? '已发送测试通知' : '已记录，但当前主开关/分流没有推 QQ'
      return { ok: true, pushed, ...r, message }
    })

    api.every(30_000, () => tickWatch().catch((error) => api.log.warn('OAS 状态观察失败：', error.message)), 'OAS 状态观察')
    api.every(60_000, () => tickSummary().catch((error) => api.log.warn('OAS 每日汇总失败：', error.message)), 'OAS 每日汇总')
    api.later(15_000, () => {
      tickWatch().catch(() => {})
      tickSummary().catch(() => {})
    })

    return {
      normalizePayload,
      matchBlacklist,
      decideAlert,
      buildWatchAlert,
      isDoneIdle,
      buildDoneSummary,
      summarizeActions,
      parseControl,
      formatStatus,
      formatErrors,
      formatActions,
      formatAlert,
      handleNotify,
      handleCommand,
      applyWatch,
      tickWatch,
      tickSummary,
      control,
      controlAction,
      // 控制总开关要反映到目录：App 契约是「enabled:false 置灰但不隐藏」，
      // 只在 POST /control 才拦会让真机出现「按钮全亮、点一个红一条」。
      catalog: () => {
        const list = structuredClone(CATALOG)
        if (!controlOn()) {
          for (const item of list) {
            item.enabled = false
            item.hint = item.hint || '面板里控制命令关着'
          }
        }
        return list
      },
      configList: fetchConfigList,
      applyInstancePolicy,
      muteAlert,
      unmuteAlert,
      mainMode,
      routeMode,
      flush,
      status: fetchStatus,
      alerts: readAlerts,
      actions: readActions,
      black,
      state,
    }
  },
}
