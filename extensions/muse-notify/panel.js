// Muse 提醒面板：展示服务/SSE 状态、当前生效控制、最近提醒与口吻预览。
const { useState, useEffect } = React

const STATE_LABEL = {
  pending: '待发送',
  delivered: '已送达',
  cancelled: '已取消',
  expired: '已过期',
}

const CTRL_LABEL = {
  snoozed: '已推迟',
  muted: '今日静音',
  completed: '已完成（仅停提醒）',
  idle: '正常',
}

function fmtTime(iso) {
  if (!iso) return '—'
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return String(iso)
  return new Date(ms).toLocaleString()
}

return function MuseNotifyPanel({ toast }) {
  const [status, setStatus] = useState(null)
  const [reminders, setReminders] = useState(null)
  const [preview, setPreview] = useState(null)
  const [busy, setBusy] = useState('')

  const loadStatus = () => call('/status')
    .then((r) => setStatus(r))
    .catch((e) => setStatus({ ok: false, online: false, message: e.message || '加载失败' }))

  const loadReminders = () => call('/reminders')
    .then((r) => setReminders(r.items || []))
    .catch(() => setReminders([]))

  useEffect(() => {
    loadStatus()
    loadReminders()
  }, [])

  const pollNow = async () => {
    setBusy('poll')
    try {
      const r = await call('/poll', {})
      toast(r.ok ? `已拉取检查（待发 ${r.count ?? 0} 条）` : (r.message || '拉取失败'), r.ok ? 'ok' : 'err')
      loadStatus()
      loadReminders()
    } catch (e) {
      toast(e.message || '拉取失败', 'err')
    } finally {
      setBusy('')
    }
  }

  const runControl = async (payload, label) => {
    setBusy(label || payload.action)
    try {
      const r = await call('/control', payload)
      toast(r.message || (r.ok ? '操作成功' : '操作失败'), r.ok ? 'ok' : 'err')
      loadStatus()
      loadReminders()
    } catch (e) {
      toast(e.message || '操作失败', 'err')
    } finally {
      setBusy('')
    }
  }

  const runPreview = async () => {
    setBusy('preview')
    try {
      const r = await call('/preview', {})
      setPreview(r)
      if (!r.ok) toast(r.message || '预览失败', 'err')
    } catch (e) {
      toast(e.message || '预览失败', 'err')
    } finally {
      setBusy('')
    }
  }

  const health = status?.health
  const controls = Array.isArray(status?.controls) ? status.controls.filter((c) => c && c.status !== 'idle') : []

  return h('div', { className: 'ab-grid' },
    h(ui.Card, {
      title: '服务与 SSE 状态',
      desc: '通过本机回环消费 muse-notify 提醒（默认端口 18447）。',
      right: h('div', { className: 'ab-flex' },
        h(ui.Btn, { small: true, kind: 'ghost', onClick: loadStatus }, '刷新'),
        h(ui.Btn, { small: true, kind: 'primary', onClick: pollNow, disabled: !!busy }, busy === 'poll' ? '拉取中…' : '立即拉取待发')),
    },
      !status
        ? h(ui.Empty, { icon: '⏳', text: '加载中…' })
        : h('div', null,
          h('div', { className: 'ab-note ' + (status.online ? 'ok' : 'err') },
            status.online
              ? `服务在线 · 逻辑日 ${health?.cycleDate || '—'} · SSE ${status.sseConnected ? '已连接' : '重连中'} · 待发 ${health?.pendingCount ?? 0} 条 · 推迟中 ${health?.activeSnoozeCount ?? 0} 项`
              : `服务未连接（${status.message || status.lastError || '本机未启动 muse-notify'}）· SSE ${status.sseConnected ? '已连接' : '断开'}`),
          status.lastReminder
            ? h('div', { className: 'ab-muted ab-small', style: { marginTop: 6 } },
              `最近投递：${status.lastReminder.title || status.lastReminder.type}（${fmtTime(status.lastReminder.deliveredAt)} · seq=${status.lastSeq ?? 0}）`)
            : null)),

    h(ui.Card, {
      title: '当前生效控制（' + controls.length + '）',
      desc: '每日 04:00 自动重置；也可以在 QQ 私聊直接和琳说“晚半小时再提醒”或“今天不提醒了”。',
      right: h(ui.Btn, { small: true, kind: 'ghost', onClick: loadStatus }, '刷新'),
    },
      controls.length === 0
        ? h(ui.Empty, { icon: '🟢', text: '当前没有推迟、静音或完成拦截。' })
        : h('div', { className: 'ab-list' }, controls.map((c) => h('div', { key: `${c.cycleDate}:${c.scope}`, className: 'ab-li' },
          h('div', { className: 'meta' }, c.cycleDate || '—', h('br'), CTRL_LABEL[c.status] || c.status),
          h('div', { className: 'body' },
            h('b', null, c.scope),
            c.snoozeUntil ? h('div', { className: 'ab-small' }, '推迟至：' + fmtTime(c.snoozeUntil)) : null,
            c.reason ? h('div', { className: 'ab-muted ab-small' }, '原因：' + c.reason) : null,
            h('div', { className: 'ab-flex', style: { marginTop: 4 } },
              h(ui.Btn, { small: true, kind: 'ghost', disabled: !!busy, onClick: () => runControl({ action: 'resume', scope: c.scope }, 'resume') }, '恢复提醒')))))),
      h('div', { className: 'ab-flex', style: { marginTop: 8, flexWrap: 'wrap' } },
        h(ui.Btn, { small: true, disabled: !!busy, onClick: () => runControl({ action: 'snooze', delayMinutes: 30, scope: 'type:game_unchecked' }, 'snooze30') }, '推迟 30 分钟'),
        h(ui.Btn, { small: true, disabled: !!busy, onClick: () => runControl({ action: 'mute_today', scope: 'type:game_unchecked' }, 'mute') }, '今日静音'),
        h(ui.Btn, { small: true, disabled: !!busy, onClick: () => runControl({ action: 'complete', scope: 'type:game_unchecked' }, 'complete') }, '标记完成'),
        h(ui.Btn, { small: true, kind: 'ghost', disabled: !!busy, onClick: () => runControl({ action: 'resume', scope: 'type:game_unchecked' }, 'resume_default') }, '恢复默认'))),

    h(ui.Card, {
      title: '最近提醒' + (reminders ? '（' + reminders.length + '）' : ''),
      desc: '服务在线时显示服务端队列；离线时回退显示本地已投递记录。',
      right: h(ui.Btn, { small: true, kind: 'ghost', onClick: loadReminders }, '刷新'),
    },
      !reminders ? h(ui.Empty, { icon: '⏳', text: '加载中…' }) : reminders.length === 0
        ? h(ui.Empty, { icon: '📭', text: '暂无提醒记录。' })
        : h('div', { className: 'ab-list' }, reminders.map((r) => h('div', { key: r.reminderId, className: 'ab-li' },
          h('div', { className: 'meta' },
            STATE_LABEL[r.state] || r.state || '—',
            h('br'),
            r.trigger === 'snooze_due' ? '推迟到期' : 'Muse 推送',
            r.snoozeCount > 0 ? h('span', null, h('br'), '推迟 ' + r.snoozeCount + ' 次') : null),
          h('div', { className: 'body' },
            h('b', null, r.title || r.type || '提醒'),
            r.scope ? h('span', { className: 'ab-muted' }, ' · ' + r.scope) : null,
            h('div', { className: 'ab-small' }, r.body || r.sentText || '（无正文）'),
            h('div', { className: 'ab-muted ab-small' }, '时间：' + fmtTime(r.deliveredAt || r.createdAt))))))),

    h(ui.Card, {
      title: '口吻预览',
      desc: '仅预览当前设置下的提醒文案生成效果，不会真正发给 QQ。',
      right: h(ui.Btn, { small: true, kind: 'primary', onClick: runPreview, disabled: !!busy }, busy === 'preview' ? '生成中…' : '预览效果'),
    },
      !preview
        ? h('div', { className: 'ab-muted ab-small' }, '点击右上角“预览效果”查看琳口吻与直发原文对比。')
        : h('div', { className: 'ab-list' },
          h('div', { className: 'ab-li' },
            h('div', { className: 'meta' }, '琳口吻'),
            h('div', { className: 'body' },
              preview.persona || '—',
              preview.personaError ? h('div', { className: 'ab-small', style: { color: 'var(--ab-warn)' } }, '转述失败（已回退原文）：' + preview.personaError) : null)),
          h('div', { className: 'ab-li' },
            h('div', { className: 'meta' }, '直发原文'),
            h('div', { className: 'body' }, preview.direct || '—')))),
  )
}
