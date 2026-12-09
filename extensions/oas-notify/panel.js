// OAS 联动面板：设置表单由模块的 settings 自动生成，这里补状态、告警、黑名单和测试。
const { useState, useEffect } = React

const STATE_TEXT = { inactive: '未运行', running: '运行中', warning: '异常', updating: '更新中' }
const KIND_TEXT = { fatal: '致命', error: '错误', warning: '警告', info: '消息' }

function timeAgo(t) {
  if (!t) return '—'
  const s = Math.round((Date.now() - t) / 1000)
  if (s < 60) return '刚刚'
  if (s < 3600) return Math.floor(s / 60) + ' 分钟前'
  if (s < 86400) return Math.floor(s / 3600) + ' 小时前'
  return new Date(t).toLocaleDateString()
}

return function OasNotifyPanel({ toast }) {
  const [status, setStatus] = useState(null)
  const [statusErr, setStatusErr] = useState('')
  const [alerts, setAlerts] = useState(null)
  const [actions, setActions] = useState(null)
  const [black, setBlack] = useState(null)
  const [busy, setBusy] = useState('')

  const loadStatus = () => call('/status')
    .then((r) => { setStatus(r); setStatusErr(r.ok === false ? (r.message || '查不到状态') : '') })
    .catch((e) => { setStatus(null); setStatusErr(e.message || '查不到状态') })
  const loadAlerts = () => call('/alerts').then((r) => setAlerts(r.items || [])).catch(() => setAlerts([]))
  const loadActions = () => call('/actions').then((r) => setActions(r.items || [])).catch(() => setActions([]))
  const loadBlack = () => call('/blacklist').then((r) => setBlack(r.items || [])).catch(() => setBlack([]))
  useEffect(() => { loadStatus(); loadAlerts(); loadActions(); loadBlack() }, [])

  const test = async () => {
    setBusy('test')
    const r = await call('/test', {})
    setBusy('')
    toast(r.message || (r.ok ? '已发送' : '发送失败'), r.ok ? 'ok' : 'err')
  }
  const unmute = async (id) => {
    const r = await call('/unmute', { id })
    toast(r.message || '已处理', 'ok')
    loadBlack()
  }

  const instances = status && Array.isArray(status.instances) ? status.instances : []

  return h('div', { className: 'ab-grid' },
    h(ui.Card, {
      title: 'OAS 状态',
      desc: '只读：直接查 OAS 的 GET /home/status。地址和端口在上面的设置里改。',
      right: h(ui.Btn, { small: true, onClick: loadStatus }, '刷新'),
    },
      statusErr ? h('div', { className: 'ab-note err' }, statusErr) : null,
      !status ? h(ui.Empty, { icon: '⏳', text: '加载中…' }) : instances.length === 0
        ? h(ui.Empty, { icon: '📭', text: 'OAS 没有返回实例。' })
        : h('div', { className: 'ab-list' }, instances.map((it) => h('div', { key: it.name, className: 'ab-li' },
          h('div', { className: 'meta' }, STATE_TEXT[it.state] || it.state || '未知', h('br'), it.nextRun ? '下次 ' + it.nextRun : '—'),
          h('div', { className: 'body' },
            h('b', null, it.name || '（未命名）'),
            it.runningTask ? h('span', { className: 'ab-muted' }, '　任务 ' + it.runningTask) : null,
            it.elapsedSec ? h('span', { className: 'ab-muted' }, '　已跑 ' + Math.floor(it.elapsedSec / 60) + ' 分钟') : null,
            it.progress && it.progress.battles
              ? h('div', { className: 'ab-muted ab-small' }, '进度：场次 ' + (it.progress.battles.started || 0) + ' · 胜 ' + (it.progress.battles.won || 0) + ' · 负 ' + (it.progress.battles.lost || 0))
              : null,
            it.lastError ? h('div', { className: 'ab-small', style: { color: 'var(--ab-warn)' } },
              '最近错误：' + (KIND_TEXT[it.lastError.kind] || it.lastError.kind || '错误') + ' · ' + (it.lastError.task || '—') + ' · ' + (it.lastError.message || '—')) : null)))),
    ),

    h(ui.Card, {
      title: '最近告警' + (alerts ? '（' + alerts.length + '）' : ''),
      desc: '包含被去重、静音、静默时段忽略的记录；原始报错不会进聊天流水和记忆。',
      right: h(ui.Btn, { small: true, kind: 'ghost', onClick: loadAlerts }, '刷新'),
    },
      !alerts ? h(ui.Empty, { icon: '⏳', text: '加载中…' }) : alerts.length === 0
        ? h(ui.Empty, { icon: '🔔', text: '还没有收到告警。' })
        : h('div', { className: 'ab-list' }, alerts.map((r) => h('div', { key: r.id, className: 'ab-li' },
          h('div', { className: 'meta' }, '#' + r.id, h('br'), timeAgo(r.at), h('br'), r.status || ''),
          h('div', { className: 'body' },
            h('b', null, KIND_TEXT[r.kind] || r.kind || '消息'), ' · ', r.instance || 'OAS',
            r.task ? h('span', { className: 'ab-muted' }, ' · ' + r.task) : null,
            h('div', { className: 'ab-small' }, r.content || r.title || '（没有内容）')))))),

    h(ui.Card, {
      title: '最近控制' + (actions ? '（' + actions.length + '）' : ''),
      desc: '在 QQ 里用 /oas start|stop|restart <实例> 执行；这里只读，审计文件是 actions.jsonl。',
      right: h(ui.Btn, { small: true, kind: 'ghost', onClick: loadActions }, '刷新'),
    },
      !actions ? h(ui.Empty, { icon: '⏳', text: '加载中…' }) : actions.length === 0
        ? h(ui.Empty, { icon: '🕹️', text: '还没有控制记录。' })
        : h('div', { className: 'ab-list' }, actions.map((r) => h('div', { key: r.id, className: 'ab-li' },
          h('div', { className: 'meta' }, '#' + r.id, h('br'), timeAgo(r.at), h('br'), r.ok ? '成功' : '失败'),
          h('div', { className: 'body' },
            h('b', null, r.action || '?'), ' · ', r.instance || '?',
            r.message ? h('div', { className: 'ab-small' }, r.message) : null))))),

    h(ui.Card, {
      title: '黑名单' + (black ? '（' + black.length + '）' : ''),
      desc: '在 QQ 里用 /oas mute last|#编号 [all] 添加；这里可以移除。',
      right: h(ui.Btn, { small: true, kind: 'ghost', onClick: loadBlack }, '刷新'),
    },
      !black ? h(ui.Empty, { icon: '⏳', text: '加载中…' }) : black.length === 0
        ? h(ui.Empty, { icon: '🧹', text: '黑名单是空的。' })
        : h('div', { className: 'ab-list' }, black.map((x) => h('div', { key: x.id, className: 'ab-li' },
          h('div', { className: 'meta' }, x.id, h('br'), x.scope === 'all' ? '同类' : '精确', h('br'), timeAgo(x.at)),
          h('div', { className: 'body' },
            h('b', null, x.instance || 'OAS'), x.task ? h('span', { className: 'ab-muted' }, ' · ' + x.task) : null,
            h('div', { className: 'ab-small' }, (KIND_TEXT[x.kind] || x.kind || '') + '：' + (x.content || '（没有内容）')),
            h('div', { className: 'ab-flex', style: { marginTop: 4 } },
              h(ui.Btn, { small: true, kind: 'ghost', onClick: () => unmute(x.id) }, '移除'))))))),

    h(ui.Card, { title: '测试', desc: '发一条测试通知到设置里的目标（留空就是主人私聊）。' },
      h(ui.Btn, { small: true, kind: 'primary', onClick: test, disabled: !!busy }, busy === 'test' ? '发送中…' : '发一条测试通知')),
  )
}
