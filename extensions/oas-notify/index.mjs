// OAS 联动扩展：接住 OAS 的通知、查只读状态、用黑名单降噪。
//
// 记忆边界（docs/OAS-INTEGRATION.md §7）：
//   · 告警一律走 api.sendText()，只发送、不写聊天流水；
//   · 自然语言查询返回 { handled: true, noMemory: true }，宿主跳过 logIncoming()；
//   · 不调用 memory.add / addEvent，报错文本不进记忆库。
//
// 数据文件（api.dataDir）：
//   alerts.jsonl    每条收到的告警（含被去重/黑名单忽略的）
//   blacklist.json  黑名单
//   state.json      去重窗口、序号、最近一条告警

import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const KINDS = new Set(['fatal', 'error', 'warning', 'info'])
const KIND_LABEL = { fatal: '致命', error: '错误', warning: '警告', info: '消息' }
const STATE_LABEL = { inactive: '未运行', running: '运行中', warning: '异常', updating: '更新中' }
const MAX_TEXT = 2000
const MAX_ALERTS = 1000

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

/** @type {import('../../src/modules/aurabot').AurabotModule} */
export default {
  id: 'oas-notify',
  name: 'OAS 联动',
  version: '0.1.0',
  api: 1,
  description: '接收 OAS 通知、查询实例状态、用黑名单降噪；告警不进聊天流水和记忆',
  panel: 'panel.js',
  defaults: {
    baseUrl: '',
    oasDir: '',
    target: '',
    mode: 'direct',
    instances: '',
    dedupeSec: 120,
    mergeSec: 0,
    escalateCount: 3,
    quietFrom: '',
    quietTo: '',
  },
  settings: [
    { key: 'baseUrl', label: 'OAS 地址', type: 'text', placeholder: 'http://127.0.0.1:22288', hint: '留空就读下面的 OAS 目录里的 config/deploy.yaml；都没有就用 127.0.0.1:22288' },
    { key: 'oasDir', label: 'OAS 项目目录（可选）', type: 'text', placeholder: 'D:\\OnmyojiAutoScript', hint: '填了就自动读 config/deploy.yaml 的 WebuiHost / WebuiPort' },
    { key: 'target', label: '通知发给谁', type: 'text', placeholder: '留空 = 主人私聊', hint: '可填 private:QQ 或 group:群号；留空发主人私聊' },
    { key: 'mode', label: '通知口吻', type: 'select', options: [{ value: 'direct', label: '直发原文' }, { value: 'persona', label: '人设转述' }], hint: '人设转述会多等模型几秒；失败自动回退原文' },
    { key: 'instances', label: '只接收这些实例（可选）', type: 'textarea', placeholder: '御魂1\n御魂2', hint: '一行一个；留空接收全部实例。实例名以 OAS /config_list 为准' },
    { key: 'dedupeSec', label: '去重窗口（秒）', type: 'number', min: 0, max: 3600, step: 10, hint: '同一 eventId/签名在这个时间内重复出现就跳过，默认 120' },
    { key: 'mergeSec', label: '合并窗口（秒）', type: 'number', min: 0, max: 600, step: 5, hint: '大于 0 时，窗口内多条告警合成一条发；0 = 逐条发' },
    { key: 'escalateCount', label: '重复几次升级', type: 'number', min: 1, max: 20, step: 1, hint: '去重窗口内重复到这个次数，额外提醒一次，默认 3' },
    { key: 'quietFrom', label: '静默开始（HH:MM）', type: 'text', placeholder: '23:00', hint: '只压 warning/info；fatal/error 不受影响。两个都填才生效' },
    { key: 'quietTo', label: '静默结束（HH:MM）', type: 'text', placeholder: '08:00' },
  ],

  setup(api) {
    const stateFile = api.dataDir('state.json')
    const alertsFile = api.dataDir('alerts.jsonl')
    const blackFile = api.dataDir('blacklist.json')
    const state = loadJson(stateFile, { seq: 0, blSeq: 0, recent: {}, lastAlert: null })
    const black = loadJson(blackFile, { items: [] })
    if (!Array.isArray(black.items)) black.items = []
    if (!state.recent || typeof state.recent !== 'object') state.recent = {}
    let pending = []
    let flushTimer = null

    const settings = () => api.settings() || {}
    const ownerQQ = () => String(api.config()?.ownerQQ || '')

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

    function targetChatId() {
      const t = clean(settings().target, 80)
      if (/^(private|group):/.test(t)) return t
      if (/^\d{5,}$/.test(t)) return `private:${t}`
      return ownerQQ() ? `private:${ownerQQ()}` : ''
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

    async function fetchStatus() {
      let res
      try {
        res = await fetch(baseUrl() + '/home/status', {
          signal: AbortSignal.timeout(5000),
          headers: { 'user-agent': 'aurabot-oas-notify/0.1' },
        })
      } catch (error) {
        const cause = error.cause?.code || error.cause?.message
        throw new Error(cause ? `${error.message}（${cause}）` : error.message)
      }
      if (!res.ok) throw new Error(`OAS /home/status HTTP ${res.status}`)
      return res.json()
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
      const row = {
        id: 'a' + state.seq,
        at: alert.at,
        sig: alert.sig,
        title: alert.title,
        content: alert.content,
        instance: alert.instance,
        task: alert.task,
        kind: alert.kind,
        eventId: alert.eventId,
        status,
      }
      if (note) row.note = note
      appendJsonl(alertsFile, row)
      state.lastAlert = {
        id: row.id, sig: alert.sig, instance: alert.instance,
        task: alert.task, kind: alert.kind, content: alert.content, at: alert.at,
      }
      const all = readAlerts()
      if (all.length > MAX_ALERTS) {
        try { writeFileSync(alertsFile, all.slice(-MAX_ALERTS).map((r) => JSON.stringify(r)).join('\n') + '\n') } catch (error) {}
      }
      return row
    }

    async function sendText(text) {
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
      return sendText(text)
    }

    async function flush() {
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
      return sendText(lines.join('\n'))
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

    async function handleNotify(body) {
      const alert = normalizePayload(body)
      if (!allowedInstance(alert.instance)) {
        const row = persistAlert(alert, 'skipped', '实例不在白名单')
        saveState()
        return { ok: true, skipped: true, id: row.id, reason: 'instance' }
      }
      const muted = matchBlacklist(black.items, alert)
      if (muted) {
        const row = persistAlert(alert, 'muted', muted.id)
        saveState()
        return { ok: true, muted: true, id: row.id }
      }
      const now = Date.now()
      const dedupeSec = num(settings().dedupeSec, 120)
      const decision = decideAlert(state.recent, alert, { now, dedupeSec, escalateCount: num(settings().escalateCount, 3) })
      state.recent[alert.sig] = decision.rec
      if (decision.action === 'skip') {
        const row = persistAlert(alert, 'deduped')
        saveState()
        return { ok: true, deduped: true, id: row.id }
      }
      if (inQuiet(alert.kind)) {
        const row = persistAlert(alert, 'quiet')
        saveState()
        return { ok: true, quiet: true, id: row.id }
      }
      const row = persistAlert(alert, decision.action === 'escalate' ? 'escalated' : 'queued')
      saveState()
      if (decision.action === 'escalate') {
        await sendAlert(alert, `（同一问题在 ${fmtWindow(dedupeSec)} 内重复了 ${decision.rec.count} 次）`)
      } else {
        await enqueue(alert)
      }
      return { ok: true, id: row.id, action: decision.action }
    }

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

    function listBlacklist() {
      if (!black.items.length) return '黑名单是空的。'
      return black.items.slice(-20).map((x) => `${x.id} · ${x.scope === 'all' ? '同类' : '精确'} · ${x.instance || 'OAS'}${x.task ? ' · ' + x.task : ''} · ${KIND_LABEL[x.kind] || x.kind || ''}`).join('\n')
    }

    function helpText() {
      return [
        '/oas status — 看 OAS 实例状态',
        '/oas errors [--all] — 看最近告警',
        '/oas mute last|#编号 [all] — 静音这条（加 all 静音该实例同类）',
        '/oas unmute last|#编号 — 取消静音',
        '/oas blacklist — 看黑名单',
      ].join('\n')
    }

    async function handleCommand(arg) {
      const parts = String(arg || '').trim().split(/\s+/).filter(Boolean)
      const cmd = String(parts.shift() || 'help').toLowerCase()
      if (cmd === 'status' || cmd === '状态') {
        try { return formatStatus(await fetchStatus()) } catch (error) { return `查不到 OAS 状态：${error.message}` }
      }
      if (cmd === 'errors' || cmd === '错误' || cmd === '报错') {
        const all = parts.includes('--all') || parts.includes('all')
        return formatErrors(readAlerts(), all)
      }
      if (cmd === 'mute' || cmd === '静音') return mute(parts)
      if (cmd === 'unmute' || cmd === '取消静音') return unmute(parts)
      if (cmd === 'blacklist' || cmd === '黑名单') return listBlacklist()
      return helpText()
    }

    api.command({
      name: 'oas',
      aliases: ['OAS'],
      desc: 'OAS 联动：/oas status | errors | mute | unmute | blacklist',
      run: (arg) => handleCommand(arg),
    })

    // 主人私聊里的自然语言查询：接管但不写聊天流水（noMemory）。
    api.on('message', async (msg) => {
      if (!msg || msg.kind !== 'private' || !api.isOwner(msg.userId)) return false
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
    api.route('/blacklist', async () => ({ ok: true, items: black.items }))
    api.route('/unmute', async (req) => {
      const body = await api.core.http.body(req)
      return { ok: true, message: unmute([String(body?.id || 'last')]) }
    })
    api.route('/flush', async () => { await flush(); return { ok: true } })
    api.route('/test', async () => {
      const alert = normalizePayload({ title: 'OAS 测试', content: '这是一条来自 RimBot 面板的测试通知。', instance: '测试', task: 'Test', kind: 'info' })
      const sent = await sendAlert(alert)
      return { ok: sent, message: sent ? '已发送测试通知' : '没有通知目标' }
    })

    return {
      normalizePayload,
      matchBlacklist,
      decideAlert,
      formatStatus,
      formatErrors,
      formatAlert,
      handleNotify,
      handleCommand,
      flush,
      status: fetchStatus,
      alerts: readAlerts,
      black,
      state,
    }
  },
}
