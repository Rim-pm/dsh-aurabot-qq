import { KINDS, KIND_LABEL } from './constants.mjs'
import { fmtWindow, formatAlert } from './format.mjs'
import { clean, num, parseHM, seqOfRow, withTimeout } from './utils.mjs'

const NOOP_LOG = { info() {}, warn() {}, error() {}, debug() {} }

function defaultScheduleLater(ms, fn) {
  const timer = setTimeout(fn, ms)
  if (timer && typeof timer.unref === 'function') timer.unref()
  return () => clearTimeout(timer)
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

export function createAlertService({
  settings, store, mainMode, routeMode, pushOn, targetChatId, allowedInstance,
  sendText, ask, getPersona = () => '', scheduleLater = defaultScheduleLater, log = NOOP_LOG,
}) {
  const { state, black } = store
  let pending = []
  let flushTimer = null

  // qq / both 全推；app 不推；split 只推 fatal/error。App 永远能读到全部。
  function qqAllowed(kind) {
    const r = routeMode()
    if (r === 'app') return false
    if (r === 'split') return kind === 'fatal' || kind === 'error'
    return true
  }

  function saveBlack() {
    store.saveBlack()
  }

  function readAlerts() {
    return store.readAlerts()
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
    store.appendAlert(row)
    state.lastAlert = {
      id: row.id, seq: row.seq, sig: alert.sig, instance: alert.instance,
      task: alert.task, kind: alert.kind, content: alert.content, at: alert.at,
    }
    return row
  }

  // 告警/观察/测试走的推送口：受 pushEnabled + routeMode 管。
  async function sendPush(text) {
    if (!pushOn()) return false
    if (typeof sendText !== 'function') {
      log.warn?.('OAS 通知发送失败：缺少 sendText 回调')
      return false
    }
    const to = targetChatId()
    if (!to) {
      log.warn?.('OAS 通知没有目标：主人 QQ 未配置，面板也没填 target')
      return false
    }
    await sendText(to, text)
    return true
  }

  async function compose(alert, extra = '') {
    const direct = formatAlert(alert, extra)
    if (String(settings().mode || 'direct') !== 'persona' || typeof ask !== 'function') return direct
    try {
      const persona = getPersona() || ''
      const system = [
        persona,
        '你在转述一条游戏脚本的告警。只保留事实（哪个实例、什么任务、什么错误），用你自己的口气说一两句；不要编造，不要堆栈和路径，不要列条目。',
      ].filter(Boolean).join('\n\n')
      const out = await withTimeout(ask({ system, text: direct, maxTokens: 180 }), 5000)
      const text = String(out || '').trim()
      return text || direct
    } catch (error) {
      log.warn?.('OAS 告警人设转述失败，回退原文：', error.message)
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
        log.warn?.('OAS 告警发送失败：', error.message)
        return false
      })
    }
    pending.push(alert)
    if (flushTimer) return undefined
    flushTimer = scheduleLater(mergeSec * 1000, () => {
      flushTimer = null
      flush().catch((error) => log.warn?.('OAS 合并告警发送失败：', error.message))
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
      store.saveState()
      return { ok: true, skipped: true, id: row.id, seq: row.seq, reason: 'instance' }
    }
    const muted = matchBlacklist(black.items, alert)
    if (muted) {
      const row = persistAlert(alert, 'muted', muted.id)
      store.saveState()
      return { ok: true, muted: true, id: row.id, seq: row.seq }
    }
    const now = Date.now()
    const dedupeSec = num(settings().dedupeSec, 120)
    const decision = decideAlert(state.recent, alert, { now, dedupeSec, escalateCount: num(settings().escalateCount, 3) })
    state.recent[alert.sig] = decision.rec
    if (decision.action === 'skip') {
      const row = persistAlert(alert, 'deduped')
      store.saveState()
      return { ok: true, deduped: true, id: row.id, seq: row.seq }
    }
    if (main === 'paused') {
      const row = persistAlert(alert, 'paused')
      store.saveState()
      return { ok: true, paused: true, id: row.id, seq: row.seq }
    }
    if (inQuiet(alert.kind)) {
      const row = persistAlert(alert, 'quiet')
      store.saveState()
      return { ok: true, quiet: true, id: row.id, seq: row.seq }
    }
    if (!pushOn()) {
      const row = persistAlert(alert, 'push-off')
      store.saveState()
      return { ok: true, id: row.id, seq: row.seq, pushDisabled: true }
    }
    // 收工提示是主人明确要的完成通知，split 模式下也推 QQ；app 模式仍然只进 App。
    if (!qqAllowed(alert.kind) && !forceQq) {
      const row = persistAlert(alert, 'app')
      store.saveState()
      return { ok: true, id: row.id, seq: row.seq, appOnly: true }
    }
    const row = persistAlert(alert, decision.action === 'escalate' ? 'escalated' : 'queued')
    store.saveState()
    if (decision.action === 'escalate') {
      await sendAlert(alert, `（同一问题在 ${fmtWindow(dedupeSec)} 内重复了 ${decision.rec.count} 次）`)
    } else {
      await enqueue(alert)
    }
    return { ok: true, id: row.id, seq: row.seq, action: decision.action }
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
    store.saveState()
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
    store.saveState()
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

  return { readAlerts, flush, handleNotify, mute, unmute, muteAlert, unmuteAlert, listBlacklist }
}
