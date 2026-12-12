// 抖音转存模块自定义面板（函数体形式执行，拿到 React、h、ui、call）。
// 包含三张卡片：环境自检卡、富元数据试看预览、最近 50 条历史回看与一键重发。

const { useState, useEffect } = React

return function DouyinPanel({ settings, toast }) {
  const [status, setStatus] = useState(null)
  const [statusBusy, setStatusBusy] = useState(false)

  const [url, setUrl] = useState('')
  const [comments, setComments] = useState(0)
  const [transcript, setTranscript] = useState(true)
  const [busy, setBusy] = useState(false)
  const [out, setOut] = useState(null)

  const [history, setHistory] = useState([])
  const [histBusy, setHistBusy] = useState(false)
  const [resending, setResending] = useState('')

  async function loadStatus() {
    setStatusBusy(true)
    try {
      const r = await call('/status')
      if (r && r.ok !== false) setStatus(r)
    } catch (e) {
      toast(String((e && e.message) || e))
    } finally {
      setStatusBusy(false)
    }
  }

  async function loadHistory() {
    setHistBusy(true)
    try {
      const r = await call('/history')
      if (r && Array.isArray(r.items)) setHistory(r.items)
    } catch (e) {
      toast(String((e && e.message) || e))
    } finally {
      setHistBusy(false)
    }
  }

  useEffect(() => {
    loadStatus()
    loadHistory()
  }, [])

  async function runLook() {
    if (!url.trim()) return toast('先贴一条链接')
    setBusy(true)
    try {
      const r = await call('/look', { url: url.trim(), comments: Number(comments) || 0, transcript })
      if (!r || r.ok === false) {
        toast((r && r.message) || '没看成')
        setOut(null)
      } else {
        setOut(r)
      }
    } catch (e) {
      toast(String((e && e.message) || e))
    } finally {
      setBusy(false)
    }
  }

  async function resendItem(item) {
    setResending(item.id)
    try {
      const r = await call('/resend', { id: item.id, chatId: item.chatId })
      if (!r || r.ok === false) toast((r && r.message) || '重发失败')
      else {
        toast(r.message || '已重发')
        loadHistory()
        loadStatus()
      }
    } catch (e) {
      toast(String((e && e.message) || e))
    } finally {
      setResending('')
    }
  }

  const kindLabel = (k) => (k === 'image_album' ? '图集' : k === 'live' ? '直播间' : k === 'profile' ? '主页' : '视频')

  const meta = out
    ? [
      out.title ? `《${out.title}》` : '（没有标题）',
      `${out.platform === 'bilibili' ? 'B站' : '抖音'}${kindLabel(out.kind)}${out.dur ? ' · ' + out.dur : ''}`,
    ].join(' ')
    : ''

  return h('div', { style: { display: 'flex', flexDirection: 'column', gap: 14 } },
    h(ui.Card, {
      title: '环境自检',
      desc: '纯 JS 内置解析，不依赖外部下载容器；这里确认 ffmpeg、视频理解模块与可选 Cookie 状态。',
    },
      status
        ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
          h('div', { className: 'ab-small' }, '解析引擎：纯 Node.js 内置（抖音移动端分享页 + B 站公开 API）'),
          h('div', { className: 'ab-small' },
            status.ffmpeg && status.ffmpeg.available
              ? `ffmpeg：可用（${status.ffmpeg.path}）`
              : 'ffmpeg：未检测到（图集 webp 转 jpg、B 站分轨合并与 BGM 转码将受限）'),
          h('div', { className: 'ab-small' },
            status.videoUnderstand && status.videoUnderstand.available
              ? '视频理解（video-understand）：已启用（支持语音转写与画面理解）'
              : '视频理解（video-understand）：未启用（仅 B 站自带字幕可用，语音转写需在「已安装」开启）'),
          h('div', { className: 'ab-small ab-muted' },
            `可选 Cookie：抖音 ${status.cookies && status.cookies.douyin ? '已填' : '未填'} · B站 ${status.cookies && status.cookies.bilibili ? '已填' : '未填'} · 今日转存 ${status.todaySaved || 0} 条 · 历史 ${status.historyCount || 0} 条`),
        )
        : h('div', { className: 'ab-muted ab-small' }, statusBusy ? '正在检查…' : '暂无状态'),
      h('div', { style: { marginTop: 10 } },
        h(ui.Btn, { disabled: statusBusy, onClick: loadStatus }, statusBusy ? '刷新中…' : '刷新自检')),
    ),

    h(ui.Card, {
      title: '试看一条链接',
      desc: '贴链接看看她「看」这条时会拿到什么：标题、作者、互动统计、BGM、文字稿、热评与缩略图。不会发到 QQ。',
    },
      h(ui.Row, { label: '链接' },
        h('input', {
          className: 'ab-input',
          placeholder: 'https://v.douyin.com/… 或 https://b23.tv/…',
          value: url,
          onChange: (e) => setUrl(e.target.value),
          onKeyDown: (e) => { if (e.key === 'Enter' && !busy) runLook() },
        })),
      h(ui.Row, { label: '热评条数', hint: '0 = 不看；临时覆盖，不改默认设置' },
        h('input', {
          className: 'ab-input',
          style: { maxWidth: 100 },
          type: 'number',
          min: 0,
          max: 30,
          value: comments,
          onChange: (e) => setComments(e.target.value),
        })),
      h(ui.Row, { label: '读文字稿', hint: 'B 站优先免费字幕；其余需开启 video-understand' },
        h(ui.Switch, { on: transcript, onChange: setTranscript })),
      h(ui.Row, null,
        h(ui.Btn, { kind: 'primary', disabled: busy, onClick: runLook }, busy ? '看着呢…' : '看这条'),
        h('span', { className: 'ab-muted ab-small', style: { marginLeft: 10 } },
          settings.lookTranscript === false ? '默认不读稿' : '默认读稿')),

      out
        ? h('div', { style: { marginTop: 14 } },
          h('div', { style: { fontWeight: 620, marginBottom: 4 } }, meta),
          out.metaLine ? h('div', { className: 'ab-small ab-muted', style: { marginBottom: 6 } }, out.metaLine) : null,
          out.audio && (out.audio.title || out.audio.author)
            ? h('div', { className: 'ab-small', style: { marginBottom: 6 } },
              `BGM：${out.audio.title || '原声'}${out.audio.author ? ' - ' + out.audio.author : ''}${out.audio.dur ? '（' + out.audio.dur + '）' : ''}`)
            : null,
          out.link ? h('a', { className: 'ab-small', href: out.link, target: '_blank', rel: 'noreferrer' }, out.link) : null,
          (out.notes || []).length
            ? h('div', { className: 'ab-note', style: { marginTop: 10 } }, out.notes.join('；'))
            : null,
          (out.thumbs || []).length
            ? h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 12 } },
              out.thumbs.map((src, i) => h('img', {
                key: i,
                src,
                style: { width: 120, height: 120, objectFit: 'cover', borderRadius: 8, border: '1px solid rgba(127,127,127,.25)' },
              })),
              out.imageTotal ? h('div', { className: 'ab-muted ab-small', style: { alignSelf: 'flex-end' } }, `共 ${out.imageTotal} 张`) : null)
            : null,
          out.transcript
            ? h('div', { style: { marginTop: 12 } },
              h('div', { className: 'ab-small ab-muted', style: { marginBottom: 4 } },
                `文字稿${out.transcriptSource ? '（' + out.transcriptSource + '）' : ''}${out.transcriptDur ? '（' + out.transcriptDur + '）' : ''}，共 ${out.transcriptTotal} 字`
                + (out.transcriptMore ? `，后面还有 ${out.transcriptMore} 字没给她` : '')),
              h('div', { className: 'ab-note', style: { whiteSpace: 'pre-wrap', maxHeight: 260, overflow: 'auto' } }, out.transcript))
            : null,
          out.comments
            ? h('div', { style: { marginTop: 12 } },
              h('div', { className: 'ab-small ab-muted', style: { marginBottom: 4 } },
                `热评 ${out.commentsCount} 条` + (out.commentsMore ? `，后面还有 ${out.commentsMore} 字` : '')),
              h('div', { className: 'ab-note', style: { whiteSpace: 'pre-wrap', maxHeight: 260, overflow: 'auto' } }, out.comments))
            : null,
        )
        : null,
    ),

    h(ui.Card, {
      title: '最近记录',
      desc: '保留最近 50 条转存 / BGM 提取记录，支持回看与一键重发到原聊天。',
    },
      h('div', { style: { marginBottom: 10 } },
        h(ui.Btn, { disabled: histBusy, onClick: loadHistory }, histBusy ? '加载中…' : '刷新记录')),
      history.length
        ? h('div', { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
          history.map((item) => h('div', {
            key: item.id,
            style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, padding: '8px 10px', borderRadius: 8, border: '1px solid rgba(127,127,127,.2)' },
          },
            h('div', { style: { minWidth: 0, flex: 1 } },
              h('div', { className: 'ab-small', style: { fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
                `[${item.platform === 'bilibili' ? 'B站' : '抖音'}${item.action === 'bgm' ? '·BGM' : '·' + kindLabel(item.kind)}] ${item.title || item.url}`),
              h('div', { className: 'ab-muted ab-small', style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
                `${item.author ? item.author + ' · ' : ''}${item.summary || item.url}`),
            ),
            h(ui.Btn, {
              disabled: resending === item.id,
              onClick: () => resendItem(item),
            }, resending === item.id ? '重发中…' : '重发'),
          )))
        : h(ui.Empty, { text: '还没有转存记录' }),
    ),
  )
}
