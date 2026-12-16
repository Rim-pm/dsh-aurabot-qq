// 纯逻辑格式化、提示词构造、上下文判定与 /提醒 命令解析。

const ACTION_LABEL = {
  snooze: '推迟',
  mute_today: '今日静音',
  complete: '标记完成',
  resume: '恢复提醒',
}

const STATUS_LABEL = {
  snoozed: '已推迟',
  muted: '今日静音',
  completed: '已完成（今日不再提醒）',
  idle: '正常',
}

const REMINDER_STATE_LABEL = {
  pending: '待发送',
  delivered: '已送达',
  cancelled: '已取消',
  expired: '已过期',
}

/** 按上海时间 04:00 日切计算逻辑日期（与 muse-notify 服务端一致）。 */
export function shanghaiCycleDate(nowMs = Date.now(), resetHour = 4) {
  const shifted = new Date(nowMs + (8 - resetHour) * 3600_000)
  const y = shifted.getUTCFullYear()
  const m = String(shifted.getUTCMonth() + 1).padStart(2, '0')
  const d = String(shifted.getUTCDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

/** 将 ISO 时间戳格式化为上海时区的 HH:MM（跨日附带 MM-DD）。 */
export function formatShanghaiHM(iso, nowMs = Date.now()) {
  const ms = Date.parse(String(iso || ''))
  if (!Number.isFinite(ms)) return ''
  const target = new Date(ms + 8 * 3600_000)
  const nowSh = new Date(nowMs + 8 * 3600_000)
  const hh = String(target.getUTCHours()).padStart(2, '0')
  const mm = String(target.getUTCMinutes()).padStart(2, '0')
  const sameDay =
    target.getUTCFullYear() === nowSh.getUTCFullYear() &&
    target.getUTCMonth() === nowSh.getUTCMonth() &&
    target.getUTCDate() === nowSh.getUTCDate()
  if (sameDay) return `${hh}:${mm}`
  const mo = String(target.getUTCMonth() + 1).padStart(2, '0')
  const d = String(target.getUTCDate()).padStart(2, '0')
  return `${mo}-${d} ${hh}:${mm}`
}

/** 结构化直发文案（direct 模式与 persona 模式超时兜底共用）。 */
export function formatDirectReminder(reminder) {
  const r = reminder && typeof reminder === 'object' ? reminder : {}
  const isSnooze = r.trigger === 'snooze_due'
  const count = Number(r.snoozeCount) || 0
  const prefix = isSnooze
    ? `【闹钟到了${count > 1 ? ` · 第 ${count} 次推迟` : ''}】`
    : '【Muse 提醒】'
  const title = String(r.title || '').trim()
  const body = String(r.body || '').trim()
  const lines = []
  if (title && body && body.includes(title)) {
    lines.push(`${prefix}${body}`)
  } else if (title && body) {
    lines.push(`${prefix}${title}：${body}`)
  } else {
    lines.push(`${prefix}${title || body || '你有一条新的日程提醒'}`)
  }
  if (r.type === 'timed_subtask_due' && r.data?.slot_time) {
    const win = Number(r.data.window_minutes)
    lines.push(`时段：${r.data.slot_time}${Number.isFinite(win) && win > 0 ? `（窗口 ${win} 分钟）` : ''}`)
  }
  if (r.url) {
    lines.push(String(r.url))
  }
  return lines.join('\n')
}

/** 构造供 api.ask 使用的人设转述提示词。 */
export function buildPersonaPrompt(reminder, persona = '') {
  const r = reminder && typeof reminder === 'object' ? reminder : {}
  const isSnooze = r.trigger === 'snooze_due'
  const count = Number(r.snoozeCount) || 0
  const data = r.data && typeof r.data === 'object' ? r.data : {}

  const factLines = [
    `触发类型：${isSnooze ? `你之前帮他推迟的闹钟到点了（第 ${Math.max(1, count)} 次）` : 'Muse 发来的新提醒'}`,
    `事件类型：${r.type || 'unknown'}`,
    `标题：${r.title || '（无）'}`,
    `内容：${r.body || '（无）'}`,
  ]
  if (Array.isArray(data.unchecked_games) && data.unchecked_games.length) {
    factLines.push(`未打卡游戏（必须原样保留名字）：${data.unchecked_games.join('、')}`)
  }
  if (data.game) {
    factLines.push(`涉及游戏：${data.game}`)
  }
  if (data.plan_name) {
    factLines.push(`计划项：${data.plan_name}`)
  }
  if (data.slot_time) {
    factLines.push(`时间点：${data.slot_time}`)
  }
  if (r.url) {
    factLines.push(`附带链接（如有需要可保留）：${r.url}`)
  }

  const system = [
    String(persona || '').trim(),
    '你在给主人发一条私聊提醒消息。要求：',
    '1. 用你自己的口吻自然说 1~2 句话，像随手发微信/QQ 一样，不要像系统公告，不要列条目；',
    '2. 必须准确保留未打卡游戏名、任务名或时间点，不要漏掉，也不要编造不存在的游戏或事实；',
    '3. 如果是推迟到点的提醒，可以顺口提一句之前推迟的时间到了；',
    '4. 不要输出 <wait> 或 <close> 等任何控制标记，只输出要发送给主人的话。',
  ].filter(Boolean).join('\n\n')

  return {
    system,
    text: factLines.join('\n'),
  }
}

/** 判断最近一次提醒是否仍应在对话上下文中保留。 */
export function isReminderActiveForContext(rem, nowMs = Date.now(), ttlHours = 6) {
  if (!rem || typeof rem !== 'object' || !rem.reminderId) return false
  const expMs = Date.parse(String(rem.expiresAt || ''))
  if (Number.isFinite(expMs) && expMs <= nowMs) return false
  const ttlMs = Math.max(1, Number(ttlHours) || 6) * 3600_000
  const deliveredMs = Date.parse(String(rem.deliveredAt || ''))
  if (Number.isFinite(deliveredMs) && nowMs - deliveredMs > ttlMs) return false
  const todayCycle = shanghaiCycleDate(nowMs)
  if (rem.cycleDate && rem.cycleDate !== todayCycle && (!Number.isFinite(expMs) || expMs <= nowMs)) {
    return false
  }
  return true
}

/** 同步生成注入给主人私聊的提醒状态上下文；无活跃项时返回空串。 */
export function formatContextBlock({ lastReminder, controls = [], nowMs = Date.now(), ttlHours = 6 } = {}) {
  const activeRem = isReminderActiveForContext(lastReminder, nowMs, ttlHours) ? lastReminder : null
  const todayCycle = shanghaiCycleDate(nowMs)
  const activeCtrls = (Array.isArray(controls) ? controls : []).filter((c) => {
    if (!c || c.status === 'idle') return false
    if (c.status === 'snoozed') {
      const until = Date.parse(String(c.snoozeUntil || ''))
      return Number.isFinite(until) && until > nowMs
    }
    return !c.cycleDate || c.cycleDate === todayCycle
  })

  if (!activeRem && activeCtrls.length === 0) return ''

  const lines = ['【Muse 提醒状态（供理解主人回复，仅在需要时调用控制工具）】']
  if (activeRem) {
    const timeStr = formatShanghaiHM(activeRem.deliveredAt, nowMs)
    lines.push(`- 最近发出的提醒（${timeStr || '刚刚'}）：reminderId=${activeRem.reminderId} | type=${activeRem.type} | scope=${activeRem.scope} | cycleDate=${activeRem.cycleDate}`)
    lines.push(`  内容：${activeRem.title}${activeRem.body ? ' — ' + activeRem.body : ''}`)
    const games = activeRem.data?.unchecked_games
    if (Array.isArray(games) && games.length) {
      lines.push(`  未打卡游戏：${games.join('、')}`)
    }
    if (activeRem.data?.game) {
      lines.push(`  涉及游戏：${activeRem.data.game}`)
    }
  }
  if (activeCtrls.length) {
    lines.push('- 当前生效的控制规则：')
    for (const c of activeCtrls) {
      const st = STATUS_LABEL[c.status] || c.status
      const until = c.status === 'snoozed' && c.snoozeUntil ? `（到 ${formatShanghaiHM(c.snoozeUntil, nowMs)}）` : ''
      lines.push(`  · ${c.scope}：${st}${until}`)
    }
  }
  return lines.join('\n')
}

export function formatScopeLabel(scope) {
  const s = String(scope || '')
  if (s === 'all') return '全部日常提醒'
  if (s === 'type:game_unchecked') return '每日打卡汇总提醒'
  if (s === 'type:timed_subtask_due') return '定时子任务提醒'
  if (s.startsWith('game:')) return `《${s.slice(5)}》`
  if (s.startsWith('timed_subtask:')) return `子任务《${s.slice(14)}》`
  return s || '提醒'
}

/** 格式化控制接口返回的人类可读确认语。 */
export function formatControlResult(res, action, { game, scope } = {}) {
  const ctrl = res?.control || {}
  const resolvedScope = ctrl.scope || (game ? `game:${game}` : scope) || 'type:game_unchecked'
  const label = formatScopeLabel(resolvedScope)

  if (action === 'snooze') {
    const hm = formatShanghaiHM(ctrl.snoozeUntil)
    return `已把${label}推迟到 ${hm || '指定时间'} 再提醒。`
  }
  if (action === 'mute_today') {
    return `明白，今天不再提醒${label}（明日 04:00 自动重置）。`
  }
  if (action === 'complete') {
    return `好的，今日已停止${label}（注：仅控制提醒，Muse 空间里的打卡记录需自行更新）。`
  }
  if (action === 'resume') {
    return `已恢复${label}。`
  }
  return `已更新${label}状态（${ACTION_LABEL[action] || action}）。`
}

/** 格式化状态查询结果。 */
export function formatStatusText({ health, controls = [], reminders = [], sseConnected = false, offlineReason = '' } = {}) {
  const lines = []
  if (health && health.ok) {
    lines.push(`Muse 提醒服务在线（逻辑日 ${health.cycleDate} · SSE ${sseConnected ? '已连' : '重连中'} · 待发 ${health.pendingCount ?? 0} 条 · 推迟中 ${health.activeSnoozeCount ?? 0} 项）`)
  } else {
    lines.push(`Muse 提醒服务暂不可达${offlineReason ? `：${offlineReason}` : ''}（SSE ${sseConnected ? '已连' : '断开'}）`)
  }

  const active = (Array.isArray(controls) ? controls : []).filter((c) => c && c.status !== 'idle')
  if (active.length) {
    lines.push('当前控制：')
    for (const c of active) {
      const st = STATUS_LABEL[c.status] || c.status
      const until = c.status === 'snoozed' && c.snoozeUntil ? `（到 ${formatShanghaiHM(c.snoozeUntil)}）` : ''
      lines.push(`- ${formatScopeLabel(c.scope)}：${st}${until}`)
    }
  } else {
    lines.push('当前无静音/推迟/完成拦截。')
  }

  const list = Array.isArray(reminders) ? reminders.slice(0, 5) : []
  if (list.length) {
    lines.push('最近提醒：')
    for (const r of list) {
      const st = REMINDER_STATE_LABEL[r.state] || r.state
      const hm = formatShanghaiHM(r.deliveredAt || r.createdAt)
      lines.push(`- [${st}${hm ? ' ' + hm : ''}] ${r.title || r.type}${r.body ? '：' + r.body : ''}`)
    }
  }
  return lines.join('\n')
}

function parseTargetScopeArg(token) {
  const raw = String(token || '').trim()
  if (!raw) return {}
  if (raw === 'all' || raw === '全部') return { scope: 'all' }
  if (/^(type|game|timed_subtask):.+/.test(raw)) return { scope: raw }
  return { game: raw }
}

/** 解析 /提醒 命令参数。 */
export function parseRemindCommand(arg) {
  const parts = String(arg || '').trim().split(/\s+/).filter(Boolean)
  if (!parts.length) return { cmd: 'status' }
  const head = parts[0].toLowerCase()

  if (head === 'status' || head === '状态') return { cmd: 'status' }
  if (head === 'help' || head === '帮助' || head === '?') return { cmd: 'help' }

  if (head === '推迟' || head === 'snooze') {
    const when = parts[1] || ''
    const rest = parts[2]
    const target = parseTargetScopeArg(rest)
    const hmMatch = /^(\d{1,2}):(\d{2})$/.exec(when)
    if (hmMatch) {
      const hh = Number(hmMatch[1])
      const mm = Number(hmMatch[2])
      if (hh >= 0 && hh <= 23 && mm >= 0 && mm <= 59) {
        return {
          cmd: 'control',
          action: 'snooze',
          timeOfDay: `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`,
          ...target,
        }
      }
      return { cmd: 'error', message: '时间格式不对，请用 HH:MM（例如 23:15）或分钟数（例如 30）。' }
    }
    const minMatch = /^(\d+)(?:分钟|分|m|min)?$/i.exec(when)
    if (minMatch) {
      const mins = Number(minMatch[1])
      if (mins >= 1 && mins <= 720) {
        return { cmd: 'control', action: 'snooze', delayMinutes: mins, ...target }
      }
      return { cmd: 'error', message: '推迟分钟数需在 1~720 之间。' }
    }
    return { cmd: 'error', message: '用法：/提醒 推迟 <分钟数|HH:MM> [游戏名|all]' }
  }

  if (head === '静音' || head === 'mute') {
    return { cmd: 'control', action: 'mute_today', ...parseTargetScopeArg(parts[1]) }
  }
  if (head === '完成' || head === 'complete' || head === 'done') {
    return { cmd: 'control', action: 'complete', ...parseTargetScopeArg(parts[1]) }
  }
  if (head === '恢复' || head === 'resume') {
    return { cmd: 'control', action: 'resume', ...parseTargetScopeArg(parts[1]) }
  }

  return { cmd: 'help' }
}

export function remindHelpText() {
  return [
    'Muse 提醒命令：',
    '/提醒 状态 —— 查看服务、SSE 与当前控制状态',
    '/提醒 推迟 <分钟|HH:MM> [游戏名|all] —— 推迟提醒（例：/提醒 推迟 30 或 /提醒 推迟 23:15）',
    '/提醒 静音 [游戏名|all] —— 今天不再提醒',
    '/提醒 完成 [游戏名|all] —— 今日停止该提醒（不回写 Muse 空间）',
    '/提醒 恢复 [游戏名|all] —— 恢复接收提醒',
  ].join('\n')
}
