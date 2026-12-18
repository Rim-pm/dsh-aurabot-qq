// 天气模块面板：状态概览、任意城市/多日快捷查询、早安话术预览。
const { useState, useEffect } = React

function fmtTime(ms) {
  if (!ms) return ''
  try {
    const d = new Date(ms)
    return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0')
  } catch {
    return ''
  }
}

const MORNING_TEXT = {
  sent: '今日已问候',
  pending: '等待到点问候',
  skipped: '今日已跳过（你已说话/试运行/静音）',
  disabled: '已关闭',
}

return function WeatherPanel({ settings, toast }) {
  const [status, setStatus] = useState(null)
  const [city, setCity] = useState('')
  const [days, setDays] = useState(1)
  const [busy, setBusy] = useState('')
  const [out, setOut] = useState(null)

  const loadStatus = () => call('/status')
    .then((r) => { if (r && r.ok !== false) setStatus(r) })
    .catch(() => {})

  useEffect(() => { loadStatus() }, [settings.city, settings.morningOn, settings.alertOn, settings.cnLiveOn])

  async function runQuery() {
    setBusy('query')
    try {
      const r = await call('/query', { city: city.trim(), days })
      if (!r || r.ok === false) {
        toast((r && r.message) || '没查到')
      } else {
        setOut({ ...r, sample: '' })
        loadStatus()
      }
    } catch (e) {
      toast(String((e && e.message) || e))
    } finally {
      setBusy('')
    }
  }

  async function runPreview() {
    setBusy('preview')
    try {
      const r = await call('/preview', { days })
      if (!r || r.ok === false) {
        toast((r && r.message) || '没查到')
      } else {
        setOut(r)
        loadStatus()
      }
    } catch (e) {
      toast(String((e && e.message) || e))
    } finally {
      setBusy('')
    }
  }

  const morning = status && status.morning
  const cache = status && status.cache
  const alert = status && status.alert
  const warnings = (status && Array.isArray(status.warnings)) ? status.warnings : []

  return h('div', { className: 'ab-grid' },
    h(ui.Card, {
      title: '运行状态',
      desc: '默认城市缓存、今日早安计划与突变提醒状态。',
      right: h(ui.Btn, { small: true, kind: 'ghost', onClick: loadStatus }, '刷新'),
    },
      !status
        ? h(ui.Empty, { icon: '⏳', text: '加载中…' })
        : h('div', { className: 'ab-list' },
          h('div', { className: 'ab-li' },
            h('div', { className: 'meta' }, '天气缓存'),
            h('div', { className: 'body' },
              cache
                ? `${cache.city} · ${cache.summary}${cache.aqi && cache.aqi.label ? ` · 空气${cache.aqi.label}` : ''}（${fmtTime(cache.updatedAt)} 更新 · ${cache.source}${cache.liveSource ? ` + ${cache.liveSource}实况` : ''}${cache.stale ? ' · 待刷新' : ''}）`
                : '尚未拉取默认城市天气')),
          h('div', { className: 'ab-li' },
            h('div', { className: 'meta' }, '主动早安'),
            h('div', { className: 'body' },
              (MORNING_TEXT[morning && morning.state] || '未知') +
              (morning && morning.state === 'sent' && morning.greetedAt ? `（${fmtTime(morning.greetedAt)}）` : '') +
              (morning && morning.state === 'pending' && morning.targetTime ? `（今日计划 ${morning.targetTime}）` : ''))),
          h('div', { className: 'ab-li' },
            h('div', { className: 'meta' }, '突变提醒'),
            h('div', { className: 'body' },
              !alert || !alert.enabled
                ? '已关闭'
                : (alert.sentToday ? `今日已提醒：${alert.reason || '天气变化'}` : '待命中（临近降雨 / 降温≥6℃ / 恶劣天气）'))),
          h('div', { className: 'ab-li' },
            h('div', { className: 'meta' }, '生效预警'),
            h('div', { className: 'body' },
              warnings.length
                ? warnings.map((w) => `[${w.level || '警'}] ${w.title || `${w.type}${w.levelText}`}`).join('；')
                : '当前无生效官方预警')),
          status.lastError
            ? h('div', { className: 'ab-note err', style: { marginTop: 8 } }, '最近网络异常：' + status.lastError)
            : null)),

    h(ui.Card, {
      title: '快捷查天气与早安预览',
      desc: '查任意城市或多日预报不消耗模型额度；点「预览早安话术」只展示效果，不会发到 QQ。',
    },
      h(ui.Row, { label: '城市（留空用默认）' },
        h('input', {
          className: 'ab-input',
          style: { maxWidth: 220 },
          placeholder: settings.city || '默认城市',
          value: city,
          onChange: (e) => setCity(e.target.value),
        })),
      h(ui.Row, { label: '预报范围' },
        h(ui.Seg, {
          value: days,
          onChange: (v) => setDays(Number(v)),
          options: [
            { value: 1, label: '今天' },
            { value: 3, label: '3 天' },
            { value: 5, label: '5 天' },
            { value: 7, label: '7 天' },
          ],
        })),
      h('div', { className: 'ab-flex', style: { gap: 8, marginTop: 8, flexWrap: 'wrap' } },
        h(ui.Btn, { disabled: !!busy, onClick: runQuery }, busy === 'query' ? '查询中…' : '查天气'),
        h(ui.Btn, { kind: 'ghost', disabled: !!busy, onClick: runPreview }, busy === 'preview' ? '生成中…' : '预览早安话术')),
      out && out.weather
        ? h('div', { className: 'ab-note', style: { whiteSpace: 'pre-wrap', marginTop: 12 } },
          out.weather + (out.source ? `\n\n[数据源: ${out.source}${out.liveSource ? ` + ${out.liveSource}实况` : ''}${out.stale ? ' · 离线兜底缓存' : ''}]` : ''))
        : null,
      out && out.sample
        ? h('div', { className: 'ab-note', style: { whiteSpace: 'pre-wrap', marginTop: 12 } }, '她大概会这么说：\n' + out.sample)
        : null),
  )
}
