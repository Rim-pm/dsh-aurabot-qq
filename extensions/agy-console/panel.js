// Antigravity 控制台面板：展示工作站在线态、10 态会话表与一键盯守、事件时间线及口吻预览。
const { useState, useEffect } = React

const STATE_LABEL = {
  running: '运行中',
  chat_wait: '等待对话',
  waiting_exp: '等待实验',
  waiting_task: '等待任务',
  waiting_subagent: '等待子代理',
  waiting_timer: '等待定时',
  waiting_user: '等你拍板',
  stale: '疑似卡死',
  idle: '已结束',
  cancelled: '已取消',
}

const EVENT_LABEL = {
  completed: '已结束',
  waiting_user: '等你拍板',
  stale: '疑似卡死',
  cancelled: '已取消',
  manual_notify: '主动汇报',
}

function fmtTime(ms) {
  if (!ms || !Number.isFinite(Number(ms))) return '—'
  return new Date(Number(ms)).toLocaleString()
}

return function AgyConsolePanel({ toast }) {
  const [status, setStatus] = useState(null)
  const [sessions, setSessions] = useState(null)
  const [events, setEvents] = useState(null)
  const [preview, setPreview] = useState(null)
  const [busy, setBusy] = useState('')

  const loadAll = () => {
    call('/status')
      .then((r) => setStatus(r))
      .catch((e) => setStatus({ ok: false, message: e.message || '加载失败' }))
    call('/sessions')
      .then((r) => setSessions(r.items || []))
      .catch(() => setSessions([]))
    call('/events')
      .then((r) => setEvents(r.items || []))
      .catch(() => setEvents([]))
  }

  useEffect(() => {
    loadAll()
  }, [])

  const toggleWatch = async (item) => {
    setBusy(item.id)
    try {
      const r = await call('/watch', { conversationId: item.id, watched: !item.watched, mode: 'once' })
      toast(r.ok ? (r.watched ? '已开启盯守' : '已取消盯守') : (r.message || '操作失败'), r.ok ? 'ok' : 'err')
      loadAll()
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
    } catch (e) {
      toast(e.message || '预览失败', 'err')
    } finally {
      setBusy('')
    }
  }

  const sendTest = async () => {
    setBusy('test')
    try {
      const r = await call('/test-notify', {})
      toast(r.message || (r.ok ? '已发送测试提醒' : '发送失败'), r.ok ? 'ok' : 'err')
      loadAll()
    } catch (e) {
      toast(e.message || '测试失败', 'err')
    } finally {
      setBusy('')
    }
  }

  const counts = status?.counts || {}

  return h('div', { className: 'ab-grid' },
    h(ui.Card, {
      title: '工作站与上报状态',
      desc: '接收本机 agent/agy_reporter.py 通过 Tailscale 内网 HTTPS 单向上报的脱敏快照。',
      right: h('div', { className: 'ab-flex' },
        h(ui.Btn, { small: true, kind: 'ghost', onClick: loadAll }, '刷新'),
        h(ui.Btn, { small: true, kind: 'ghost', onClick: runPreview, disabled: !!busy }, busy === 'preview' ? '生成中…' : '预览口吻'),
        h(ui.Btn, { small: true, kind: 'primary', onClick: sendTest, disabled: !!busy }, busy === 'test' ? '发送中…' : '测试提醒')),
    },
      !status
        ? h(ui.Empty, { icon: '⏳', text: '加载中…' })
        : h('div', null,
          h('div', { className: 'ab-note ' + (status.workstationOnline ? 'ok' : 'err') },
            !status.tokenConfigured
              ? '尚未配置「工作站上报密钥（Bearer）」，所有 /ingest/* 上报将被拒绝（HTTP 401）。'
              : status.workstationOnline
                ? `工作站在线（${status.workstationId || 'win-main'}）· 运行 ${counts.running ?? 0} · 等待 ${counts.waiting ?? 0}（chat_wait ${counts.chatWait ?? 0}）· 关注 ${counts.attention ?? 0} · 盯守 ${counts.watched ?? 0} · 建议间隔 ${status.pollHintSec ?? 15}s`
                : `工作站离线 · 最后心跳：${fmtTime(status.lastHeartbeatAt)} · 盯守中 ${counts.watched ?? 0}`),
          preview
            ? h('div', { className: 'ab-muted ab-small', style: { marginTop: 8, whiteSpace: 'pre-wrap' } },
              `【直发原文】\n${preview.direct}\n\n【琳口吻（${preview.usedStyle}）】\n${preview.persona}`)
            : null)),

    h(ui.Card, {
      title: `会话列表（${sessions ? sessions.length : 0}）`,
      desc: '可在此直接开启或取消单次盯守，与手机端和 QQ /agy 命令共享同一份 Watchlist。',
    },
      !sessions || sessions.length === 0
        ? h(ui.Empty, { icon: '🛰️', text: '暂无已上报会话。' })
        : h('div', { className: 'ab-list' }, sessions.slice(0, 30).map((s) => h('div', { key: s.id, className: 'ab-li' },
          h('div', { className: 'meta' }, STATE_LABEL[s.state] || s.state, h('br'), s.projectName || '—'),
          h('div', { className: 'body' },
            h('b', null, s.title),
            s.wait?.targetTitle ? h('div', { className: 'ab-small' }, `等待目标：${s.wait.targetTitle}`) : null,
            s.lastSummary ? h('div', { className: 'ab-muted ab-small' }, s.lastSummary) : null,
            h('div', { className: 'ab-muted ab-small' }, `${s.model || '未知模型'} · 更新于 ${fmtTime(s.updatedAt)}`)),
          h('div', { className: 'actions' },
            h(ui.Btn, {
              small: true,
              kind: s.watched ? 'ghost' : 'primary',
              disabled: busy === s.id,
              onClick: () => toggleWatch(s),
            }, s.watched ? '取消盯守' : '盯守')))))),

    h(ui.Card, {
      title: `最近提醒事件（${events ? events.length : 0}）`,
      desc: '只记录脱敏后的状态跃迁与投递结果，不存代码和本机路径。',
    },
      !events || events.length === 0
        ? h(ui.Empty, { icon: '📭', text: '暂无提醒事件记录。' })
        : h('div', { className: 'ab-list' }, events.slice(0, 20).map((ev) => h('div', { key: `${ev.seq}-${ev.eventId}`, className: 'ab-li' },
          h('div', { className: 'meta' }, EVENT_LABEL[ev.eventType] || ev.eventType, h('br'), ev.deliveryStatus),
          h('div', { className: 'body' },
            h('b', null, `${ev.projectName ? `[${ev.projectName}] ` : ''}${ev.title}`),
            ev.summary ? h('div', { className: 'ab-muted ab-small' }, ev.summary) : null,
            h('div', { className: 'ab-muted ab-small' }, `${fmtTime(ev.createdAt)} · ${ev.style}`)))))),
  )
}
