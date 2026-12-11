import { CONTROL_ACTIONS, KIND_LABEL, STATE_LABEL } from './constants.mjs'
import { clean, dayKey, num } from './utils.mjs'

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

export function fmtWindow(sec) {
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

export function helpText() {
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
