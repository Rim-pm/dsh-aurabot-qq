// 手机控制台管理面板：只读展示接口前缀、鉴权方式、反代限流状态、已挂载扩展命名空间与备份进度。
const { useState, useEffect } = React

return function MobileConsolePanel({ settings, toast }) {
  const [st, setSt] = useState(null)
  const [err, setErr] = useState('')

  const load = () => call('/panel-status')
    .then((r) => {
      if (r && r.ok) { setSt(r); setErr('') }
      else setErr(r?.message || '读取状态失败')
    })
    .catch((e) => setErr(e?.message || '读取状态失败'))

  useEffect(() => { load() }, [])

  const copyPrefix = async () => {
    const text = st?.basePath || '/aurabot/api/ext/mobile-console'
    try {
      await navigator.clipboard.writeText(text)
      toast('已复制接口前缀：' + text, 'ok')
    } catch {
      toast('接口前缀：' + text, 'ok')
    }
  }

  return h('div', { className: 'ab-grid' },
    h(ui.Card, {
      title: '开放接口概览',
      desc: '手机 App 通过 Bearer 鉴权直连下面前缀，不依赖宿主管理面开关。',
      right: h(ui.Btn, { small: true, onClick: load }, '刷新'),
    },
      err ? h('div', { className: 'ab-note err' }, err) : null,
      !st ? h(ui.Empty, { icon: '⏳', text: '加载中…' }) : h('div', { className: 'ab-list' },
        h('div', { className: 'ab-li' },
          h('div', { className: 'meta' }, '接口前缀'),
          h('div', { className: 'body' },
            h('code', null, st.basePath),
            ' ',
            h(ui.Btn, { small: true, kind: 'ghost', onClick: copyPrefix }, '复制'),
          ),
        ),
        h('div', { className: 'ab-li' },
          h('div', { className: 'meta' }, '鉴权模式'),
          h('div', { className: 'body' },
            st.authMode === 'custom'
              ? '使用本扩展独立密钥'
              : st.bridgeHttp
                ? '复用「扩展 → 联动」Bearer 密钥（已开启）'
                : '联动未开启且未设独立密钥：远程请求将返回 401',
          ),
        ),
        h('div', { className: 'ab-li' },
          h('div', { className: 'meta' }, '限流 IP'),
          h('div', { className: 'body' },
            st.trustedProxy
              ? '已启用反代模式（按可信反代 X-Forwarded-For 分桶）'
              : '直连模式（按 socket.remoteAddress 分桶）',
          ),
        ),
        h('div', { className: 'ab-li' },
          h('div', { className: 'meta' }, '可用能力'),
          h('div', { className: 'body ab-small ab-muted' },
            '表情包：', st.modules?.stickers ? '开' : '关',
            ' · 记忆：', st.modules?.memory ? '开' : '关',
            ' · 生图：', st.modules?.imagegen ? '开' : '关',
            ' · 小本本：', st.modules?.littleNotes ? '开' : '关',
            ' · Muse 提醒：', st.modules?.museNotify ? '开' : '关',
            ' · 抖音草稿箱：', st.modules?.douyinSave ? '开' : '关',
            ' · 组网拓扑：', st.networkState === 'configured'
              ? '开'
              : st.networkState === 'invalid'
                ? '地址非回环（已拒绝）'
                : '未配置',
            ' · Magpie 额度：', st.magpieState === 'configured'
              ? '开'
              : st.magpieState === 'invalid'
                ? '地址非回环（已拒绝）'
                : '未配置',
            ' · 消耗与预算：', st.modules?.usage ? '开' : '关',
            ' · 模型与方案：', st.modules?.models ? `开（${st.presetsCount ?? 0} 套）` : '关',
          ),
        ),
        h('div', { className: 'ab-li' },
          h('div', { className: 'meta' }, '手机下载备份'),
          h('div', { className: 'body' },
            st.allowBackupDownload
              ? '已开启（手机端可流式下载 backups/*.zip；用完建议关掉）'
              : '已关闭（手机端仅可触发打包与云备份推送，不允许下载）',
          ),
        ),
        (st.backupJob || st.backupPushJob) ? h('div', { className: 'ab-li' },
          h('div', { className: 'meta' }, '手机备份任务'),
          h('div', { className: 'body ab-small ab-muted' },
            st.backupJob
              ? (st.backupJob.running
                ? `打包中 ${st.backupJob.done || 0}/${st.backupJob.total || 0}`
                : st.backupJob.error
                  ? `最近打包失败：${st.backupJob.error}`
                  : `最近打包完成：${st.backupJob.result?.name || ''}`)
              : '',
            (st.backupJob && st.backupPushJob) ? ' ｜ ' : '',
            st.backupPushJob
              ? (st.backupPushJob.running
                ? `云备份${st.backupPushJob.stage === 'packing' ? '打包中' : '推送中'}`
                : st.backupPushJob.error
                  ? `最近云推送失败：${st.backupPushJob.error}`
                  : (st.backupPushJob.message || '云推送完成'))
              : '',
          ),
        ) : null,
      ),
    ),

    h(ui.Card, {
      title: '已挂载扩展命名空间',
      desc: '其他扩展（如 oas-notify、muse-notify）可通过 api.use(\'mobile-console\').registerNamespace(...) 挂载到这里。',
    },
      !st ? h(ui.Empty, { icon: '⏳', text: '加载中…' })
        : !(st.namespaces || []).length
          ? h(ui.Empty, { icon: '🧩', text: '暂无额外扩展挂载（/oas/* 与 /muse-notify/* 未运行且请求时会返回休眠默认态）。' })
          : h('div', { className: 'ab-list' }, st.namespaces.map((ns) => h('div', { key: ns.namespace, className: 'ab-li' },
            h('div', { className: 'meta' }, '/' + ns.namespace),
            h('div', { className: 'body' },
              h('b', null, ns.moduleId),
              h('div', { className: 'ab-small ab-muted' }, (ns.routes || []).join(' · ')),
            ),
          ))),
    ),
  )
}
