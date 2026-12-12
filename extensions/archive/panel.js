// 长期归档扩展面板：本地归档概览、按日期导出历史快照、服务器轻盘 Pull 同步指引。
const { useState, useEffect } = React

const MODE_LABELS = {
  local: '本地归档',
  serverOnly: '仅同步服务（服务器轻盘）',
  both: '本地归档 + 同步服务',
}

function fmtSize(n) {
  const bytes = Number(n) || 0
  if (bytes >= 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + ' MB'
  return Math.max(1, Math.ceil(bytes / 1024)) + ' KB'
}

return function ArchivePanel({ toast }) {
  const [st, setSt] = useState(null)
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState(false)

  const load = () => call('/state')
    .then((r) => {
      if (r && r.ok) { setSt(r); setErr('') }
      else setErr(r?.message || '读取归档状态失败')
    })
    .catch((e) => setErr(e?.message || '读取归档状态失败'))

  useEffect(() => { load() }, [])

  const running = Boolean(st?.job?.running)
  useEffect(() => {
    if (!running) return
    const t = setInterval(load, 1000)
    return () => clearInterval(t)
  }, [running])

  const action = async (path, body) => {
    setBusy(true)
    try {
      const r = await call(path, body || {})
      toast(r?.message || (r?.ok ? '完成' : '操作失败'), r?.ok ? 'ok' : 'err')
      await load()
    } catch (e) {
      toast(e?.message || '请求失败', 'err')
    } finally {
      setBusy(false)
    }
  }

  const copyText = async (text, label) => {
    try {
      await navigator.clipboard.writeText(text)
      toast('已复制' + label, 'ok')
    } catch {
      toast(label + '：' + text, 'ok')
    }
  }

  const cfg = st?.config || {}
  const status = st?.status || {}
  const snapshots = st?.snapshots || []
  const disabled = busy || running
  const syncCmd = `node extensions/archive/scripts/pull.mjs pull --url http://服务器地址:端口 --token 你的密钥 --dir D:\\RimBot-Archive`

  return h('div', { className: 'ab-grid' },
    h(ui.Card, {
      title: '长期归档（内容寻址去重）',
      desc: '按文件 SHA-256 去重存储并按日/周/月保留快照；导出的标准 zip 可在「系统 → 备份」直接导入恢复。',
      right: h(ui.Btn, { small: true, onClick: load }, '刷新'),
    },
      err ? h('div', { className: 'ab-note err', style: { marginBottom: 10 } }, err) : null,
      !st ? h(ui.Empty, { icon: '⏳', text: '加载中…' }) : h('div', null,
        h('div', { className: 'ab-list' },
          h('div', { className: 'ab-li' },
            h('div', { className: 'meta' }, '运行模式'),
            h('div', { className: 'body' }, MODE_LABELS[cfg.mode] || cfg.mode, cfg.autoRun && cfg.mode !== 'serverOnly' ? `（每天 ${cfg.time} 自动）` : '（未开定时）'),
          ),
          h('div', { className: 'ab-li' },
            h('div', { className: 'meta' }, '归档目录'),
            h('div', { className: 'body' }, h('code', null, st.archiveDir || '')),
          ),
          h('div', { className: 'ab-li' },
            h('div', { className: 'meta' }, '导出目录'),
            h('div', { className: 'body' }, h('code', null, st.exportDir || '')),
          ),
          cfg.mode !== 'serverOnly' ? h('div', { className: 'ab-li' },
            h('div', { className: 'meta' }, '对象库与策略'),
            h('div', { className: 'body ab-small ab-muted' },
              `${status.objects || 0} 个对象（${fmtSize(status.bytes)}）· ${status.snapshots || 0} 份快照`,
              status.latest ? ` · 最新 ${status.latest}` : '',
              ` · 留存 ${cfg.keepDaily}天/${cfg.keepWeekly}周/${cfg.keepMonthly}月`,
            ),
          ) : null,
        ),
        st.job?.error ? h('div', { className: 'ab-note err', style: { marginTop: 10 } }, '上次失败：' + st.job.error) : null,
        st.job?.result?.file ? h('div', { className: 'ab-small ab-muted', style: { marginTop: 10 } }, `最近导出：${st.job.result.file}（${st.job.result.files} 个文件）`) : null,
        h('div', { className: 'ab-flex', style: { marginTop: 12, gap: 8, flexWrap: 'wrap' } },
          h(ui.Btn, { small: true, kind: 'primary', disabled: disabled || cfg.mode === 'serverOnly', onClick: () => action('/run') }, running ? `处理中 ${(st.job?.done || 0)}/${st.job?.total || '…'}` : '立即归档'),
          h(ui.Btn, { small: true, disabled: disabled || cfg.mode === 'serverOnly', onClick: () => action('/prune') }, '按策略清理'),
          h(ui.Btn, { small: true, disabled: disabled || cfg.mode === 'serverOnly', onClick: () => action('/compact') }, '孤儿回收'),
          h(ui.Btn, { small: true, disabled: disabled || cfg.mode === 'serverOnly' || !snapshots.length, onClick: () => action('/export', {}) }, '导出最新备份'),
        ),
      ),
    ),

    cfg.mode !== 'serverOnly' ? h(ui.Card, {
      title: '历史快照（按日期导出）',
      desc: '可选任意保留日期生成完整备份 zip，再回到「系统 → 备份」导入恢复到该日状态。',
    },
      !st ? h(ui.Empty, { icon: '⏳', text: '加载中…' })
        : !snapshots.length
          ? h(ui.Empty, { icon: '📦', text: '还没有快照，点上面的「立即归档」生成第一份。' })
          : h('div', { className: 'ab-list' }, snapshots.slice(0, 20).map((s) => h('div', { key: s.date, className: 'ab-li' },
            h('div', { className: 'meta' }, s.date),
            h('div', { className: 'body ab-flex', style: { justifyContent: 'space-between', alignItems: 'center', gap: 8 } },
              h('span', { className: 'ab-small ab-muted' }, `${s.files} 个文件 + ${s.sessions} 个会话 · ${fmtSize(s.bytes)}`),
              h(ui.Btn, { small: true, kind: 'ghost', disabled, onClick: () => action('/export', { date: s.date }) }, '导出该日 zip'),
            ),
          ))),
    ) : null,

    h(ui.Card, {
      title: '跨机 Pull 同步（服务器轻盘模式）',
      desc: '服务器模式设为「仅同步服务」时不在服务器留存对象库，家用电脑运行 pull.mjs 按哈希增量拉取。',
    },
      !st ? h(ui.Empty, { icon: '⏳', text: '加载中…' }) : h('div', { className: 'ab-list' },
        h('div', { className: 'ab-li' },
          h('div', { className: 'meta' }, '同步端点'),
          h('div', { className: 'body' }, h('code', null, `${st.basePath}/sync`)),
        ),
        h('div', { className: 'ab-li' },
          h('div', { className: 'meta' }, '鉴权状态'),
          h('div', { className: 'body' },
            cfg.syncTokenSet
              ? '使用本扩展独立 syncToken'
              : cfg.bridgeHttp
                ? '复用「扩展 → 联动」Bearer 密钥（已开启）'
                : '未配置密钥：远端 Pull 将返回 401（请在扩展设置填写 syncToken）',
          ),
        ),
        h('div', { className: 'ab-li' },
          h('div', { className: 'meta' }, '活动会话'),
          h('div', { className: 'body ab-small ab-muted' }, `${st.activeSyncSessions || 0} 个进行中的 Pull 会话`),
        ),
        h('div', { className: 'ab-li' },
          h('div', { className: 'meta' }, '拉取命令'),
          h('div', { className: 'body' },
            h('code', { className: 'ab-small', style: { wordBreak: 'break-all' } }, syncCmd),
            ' ',
            h(ui.Btn, { small: true, kind: 'ghost', onClick: () => copyText(syncCmd, '拉取命令') }, '复制'),
          ),
        ),
      ),
    ),
  )
}
