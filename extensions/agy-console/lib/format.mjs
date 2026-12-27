// 格式化、人设提示词、私聊同步上下文、脱敏设置摘要与 /agy 命令解析。

import { ACTIVE_STATES, STATE_LABELS, STYLE_MODES, WAITING_STATES } from './constants.mjs'

export function formatDuration(sec) {
  const n = Math.max(0, Math.round(Number(sec) || 0))
  if (n <= 0) return ''
  if (n < 60) return `${n}秒`
  const min = Math.floor(n / 60)
  const remSec = n % 60
  if (min < 60) return remSec > 0 ? `${min}分${remSec}秒` : `${min}分钟`
  const hr = Math.floor(min / 60)
  const remMin = min % 60
  return remMin > 0 ? `${hr}小时${remMin}分钟` : `${hr}小时`
}

export function eventLabel(eventType) {
  switch (eventType) {
    case 'completed': return '已结束'
    case 'waiting_user': return '停下来等你拍板'
    case 'stale': return '长时间无进展（疑似卡死）'
    case 'cancelled': return '已取消'
    case 'manual_notify': return '主动汇报'
    default: return '状态更新'
  }
}

export function formatDirectEvent(ev = {}) {
  const proj = ev.projectName ? `「${ev.projectName}」` : ''
  const title = ev.title || (ev.conversationId ? `会话 ${String(ev.conversationId).slice(0, 8)}` : 'Antigravity 会话')
  const dur = formatDuration(ev.durationSec)
  const lines = [`[Antigravity · ${eventLabel(ev.eventType)}] ${proj}${title}`]
  if (dur) lines.push(`耗时：${dur}`)
  if (ev.summary) lines.push(`摘要：${ev.summary}`)
  return lines.join('\n')
}

export function buildPersonaPrompt(ev = {}, persona = '') {
  const proj = ev.projectName ? `（项目：${ev.projectName}）` : ''
  const title = ev.title || '一个任务会话'
  const dur = formatDuration(ev.durationSec) || '刚才'
  const statusText = eventLabel(ev.eventType)
  const summary = ev.summary || '没有额外摘要。'
  const system = [
    persona ? String(persona).trim() : '你是一个贴心、自然、不啰嗦的 AI 伙伴。',
    '现在要主动在 QQ 私聊提醒主人他电脑上的 Antigravity 会话进度。',
    '要求：',
    '- 用你自己的口吻自然说一两句话，不要写死板的系统公告前缀或项目符号清单；',
    '- 准确带上会话标题/项目、当前状态（已完成/等你拍板/疑似卡死/已取消）以及关键摘要信息，不要编造未提供的事实；',
    '- 不要输出路径、代码或内部 ID，控制在 120 字以内。',
  ].join('\n')
  const text = [
    `事件类型：${statusText}`,
    `会话标题：${title}${proj}`,
    `耗时：${dur}`,
    `脱敏摘要：${summary}`,
  ].join('\n')
  return { system, text }
}

/** 仅向手机端与面板返回脱敏后的设置摘要，绝不包含 ingestToken 或原始 QQ/群号。 */
export function buildSettingsSummary(st = {}, cfg = {}) {
  const style = STYLE_MODES.has(st?.style) ? st.style : 'persona'
  const rawTarget = String(st?.target || '').trim()
  let targetKind = 'private'
  let targetLabel = '主人私聊'
  if (rawTarget.startsWith('group:')) {
    const gid = rawTarget.slice('group:'.length).trim()
    targetKind = 'group'
    targetLabel = gid ? `群 ${gid.slice(-4)}` : '群'
  } else if (rawTarget.startsWith('private:') || /^\d{5,}$/.test(rawTarget)) {
    targetKind = 'private'
    targetLabel = '私聊'
  } else if (!rawTarget && !cfg?.ownerQQ) {
    targetLabel = '未配置'
  }

  return {
    pushEnabled: st.pushEnabled !== false,
    style,
    targetKind,
    targetLabel,
    quietFrom: String(st.quietFrom || ''),
    quietTo: String(st.quietTo || ''),
    autoNotifyMinMinutes: Math.max(0, Number(st.autoNotifyMinMinutes) || 0),
    staleSeconds: Math.max(120, Number(st.staleSeconds) || 600),
    offlineAfterSec: Math.max(30, Number(st.offlineAfterSec) || 90),
    logProactive: st.logProactive !== false,
  }
}

/** 仅主人私聊同步注入的只读轻量上下文块。 */
export function formatContextBlock({
  online = false,
  lastHeartbeatAt = 0,
  sessions = [],
  watchlist = [],
  events = [],
  now = Date.now(),
} = {}) {
  if (!lastHeartbeatAt && !sessions.length && !events.length) return ''
  const lines = ['【Antigravity 工作站状态】']
  if (online) {
    lines.push('工作站：在线')
  } else if (lastHeartbeatAt > 0) {
    const ago = formatDuration(Math.max(1, Math.round((now - lastHeartbeatAt) / 1000)))
    lines.push(`工作站：离线（最后上报于 ${ago || '刚刚'}前）`)
  } else {
    lines.push('工作站：尚未收到上报')
  }

  const active = sessions.filter((s) => s && (ACTIVE_STATES.has(s.state) || s.state === 'waiting_user' || s.state === 'stale')).slice(0, 6)
  if (active.length) {
    lines.push('活跃/等待/需关注会话：')
    for (const s of active) {
      const label = STATE_LABELS[s.state] || s.state
      const proj = s.projectName ? `[${s.projectName}] ` : ''
      const waitInfo = WAITING_STATES.has(s.state) && s.wait?.targetTitle
        ? `（等待 ${s.wait.targetTitle}）`
        : WAITING_STATES.has(s.state) && s.wait?.label
          ? `（${s.wait.label}）`
          : ''
      lines.push(`- ${proj}${s.title} · ${label}${waitInfo}`)
    }
  } else {
    lines.push('当前没有运行中或等待中的会话。')
  }

  const watching = (Array.isArray(watchlist) ? watchlist : []).filter((w) => w && w.status === 'watching')
  if (watching.length) {
    lines.push('正在盯守：' + watching.slice(0, 5).map((w) => w.title || w.conversationId.slice(0, 8)).join('、'))
  }

  const recent = (Array.isArray(events) ? events : []).slice(-3).reverse()
  if (recent.length) {
    lines.push('最近提醒：')
    for (const ev of recent) {
      lines.push(`- ${ev.title}（${eventLabel(ev.eventType)}）`)
    }
  }

  return lines.join('\n')
}

export function matchSessions(sessions = [], query = '') {
  const q = String(query || '').trim().toLowerCase()
  if (!q) return []
  const exact = sessions.filter((s) => s && s.id.toLowerCase() === q)
  if (exact.length) return exact
  const idPrefix = sessions.filter((s) => s && s.id.toLowerCase().startsWith(q))
  if (idPrefix.length === 1) return idPrefix
  return sessions.filter((s) => s && (
    String(s.title || '').toLowerCase().includes(q)
    || String(s.projectName || '').toLowerCase().includes(q)
    || String(s.id || '').toLowerCase().includes(q)
  ))
}

export function parseAgyCommand(arg = '') {
  const raw = String(arg || '').trim()
  if (!raw || raw === 'status') return { cmd: 'status' }
  if (raw === 'help' || raw === '帮助') return { cmd: 'help' }
  if (raw === 'list' || raw === '列表') return { cmd: 'list' }
  const watchMatch = /^(?:watch|盯|盯着|盯住)\s+(.+)$/i.exec(raw)
  if (watchMatch) return { cmd: 'watch', query: watchMatch[1].trim() }
  const unwatchMatch = /^(?:unwatch|取消盯守|别盯|取消)\s+(.+)$/i.exec(raw)
  if (unwatchMatch) return { cmd: 'unwatch', query: unwatchMatch[1].trim() }
  return { cmd: 'error', message: `没看懂命令：${raw}\n\n${agyHelpText()}` }
}

export function agyHelpText() {
  return [
    'Antigravity 控制台命令：',
    '/agy 或 /agy status  查看工作站与会话概况',
    '/agy list           列出活跃、等待与最近完成会话',
    '/agy watch <关键词|id>    开启盯守（完成后 QQ 提醒）',
    '/agy unwatch <关键词|id>  取消盯守',
  ].join('\n')
}

export function formatStatusReply({ online, lastHeartbeatAt, sessions = [], watchlist = [], now = Date.now(), detailed = false } = {}) {
  const lines = []
  if (online) {
    lines.push('工作站状态：在线')
  } else if (lastHeartbeatAt > 0) {
    const ago = formatDuration(Math.max(1, Math.round((now - lastHeartbeatAt) / 1000)))
    lines.push(`工作站状态：离线（最后上报 ${ago || '刚刚'}前）`)
  } else {
    lines.push('工作站状态：尚未收到本机采集器上报')
  }

  const watchingIds = new Set(watchlist.filter((w) => w && w.status === 'watching').map((w) => w.conversationId))
  const list = detailed
    ? sessions.slice(0, 12)
    : sessions.filter((s) => s && (ACTIVE_STATES.has(s.state) || s.state === 'waiting_user' || s.state === 'stale' || watchingIds.has(s.id))).slice(0, 8)

  if (!list.length) {
    lines.push(detailed ? '暂无会话记录。' : '当前没有活跃、等待或盯守中的会话。')
  } else {
    for (const s of list) {
      const tag = watchingIds.has(s.id) ? ' [盯守中]' : ''
      const proj = s.projectName ? `[${s.projectName}] ` : ''
      const wait = WAITING_STATES.has(s.state) && s.wait?.targetTitle
        ? ` → ${s.wait.targetTitle}`
        : WAITING_STATES.has(s.state) && s.wait?.label
          ? `（${s.wait.label}）`
          : ''
      lines.push(`• ${proj}${s.title}｜${STATE_LABELS[s.state] || s.state}${wait}${tag}`)
    }
  }
  return lines.join('\n')
}
