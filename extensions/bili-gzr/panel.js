// B 站观察者扩展面板（函数体形式执行，拿到 React、h、ui、call）。
// 与原生 settings 表单共用 draftSettings / setSettings，不再自建配置桥接与社交姿态切换。

const { useState, useEffect, Fragment } = React

const timeAgo = (t) => {
  if (!t) return '—'
  const s = Math.round((Date.now() - t) / 1000)
  if (s < 60) return '刚刚'
  if (s < 3600) return Math.floor(s / 60) + ' 分钟前'
  if (s < 86400) return Math.floor(s / 3600) + ' 小时前'
  return new Date(t).toLocaleDateString()
}

const BILI_KIND = { watch: '看了', share: '分享给你', shot: '发你截图', like: '点赞', fav: '收藏', skip: '跳过', digest: '日报摘要', error: '没成功' }
const BILI_TIER = { worth: '值得看', ok: '可以看', skip: '跳过' }
const BILI_TIER_SEG = [{ value: '', label: '全部' }, { value: 'worth', label: '值得看' }, { value: 'ok', label: '可以看' }, { value: 'skip', label: '跳过' }]
const SHOTS_PAGE = 24

function ShotCell({ it, onChanged, toast }) {
  const src = '/aurabot/api/ext/bili-gzr/bili/shot/image?file=' + encodeURIComponent(it.file)
  const cap = (it.title ? '《' + it.title + '》' : '截图') + (it.clock ? '　' + it.clock : '')
  return h('div', { className: 'ab-shot' },
    h('a', { href: src, target: '_blank', rel: 'noreferrer' }, h('img', { src, alt: cap, loading: 'lazy' })),
    h('div', { className: 'cap', title: it.note || '' }, cap),
    h('button', {
      type: 'button',
      className: 'ab-btn sm danger x',
      title: '删除',
      onClick: async () => {
        if (!confirm('删掉这张截图？\n' + cap)) return
        const r = await call('/bili/shot/delete', { file: it.file })
        toast(r.message || '删掉了', r.ok ? 'ok' : 'err')
        onChanged()
      },
    }, '✕'),
  )
}

function BiliSubsCard({ ds, patch, models, modelsErr, toast }) {
  const [items, setItems] = useState(null)
  const [judged, setJudged] = useState([])
  const [who, setWho] = useState('')
  const [filters, setFilters] = useState('')
  const [edits, setEdits] = useState({})
  const [exOpen, setExOpen] = useState({})
  const [exText, setExText] = useState({})
  const [exWhy, setExWhy] = useState({})
  const [exKeep, setExKeep] = useState({})
  const [busy, setBusy] = useState('')

  const aiOn = !!ds.aiFilter
  const load = () => call('/bili/subs')
    .then((r) => { setItems(r.items || []); setJudged(r.judged || []) })
    .catch((e) => { setItems([]); setJudged([]); toast(e.message, 'err') })

  useEffect(() => { load() }, [])

  const fm = ds.aiFilterModel || {}
  const fmKey = fm.provider && fm.model ? fm.provider + '::' + fm.model : ''
  const fmHit = fmKey && models ? models.find((m) => m.provider + '::' + m.model === fmKey) : null
  const fmGone = !!(fmKey && models && !modelsErr && !fmHit)
  const pickFilterModel = (v) => {
    const [provider, ...rest] = String(v || '').split('::')
    patch({ aiFilterModel: { provider: v ? provider : '', model: v ? rest.join('::') : '' } })
  }

  const editOf = (it) => ({ prompt: it.prompt || '', mode: it.mode || 'auto', examples: it.examples || [], ...(edits[it.mid] || {}) })
  const setEdit = (mid, p) => setEdits((e) => ({ ...e, [mid]: { ...(e[mid] || {}), ...p } }))
  const dirty = (it) => {
    const e = editOf(it)
    return e.prompt !== (it.prompt || '') || e.mode !== (it.mode || 'auto') || JSON.stringify(e.examples) !== JSON.stringify(it.examples || [])
  }
  const addExample = (it) => {
    const text = String(exText[it.mid] || '').trim()
    if (!text) return toast('先写一句例子：这个号发过的一条动态，或者一句话', 'err')
    const e = editOf(it)
    if (e.examples.length >= 5) return toast('最多 5 条例子，删一条再加', 'err')
    setEdit(it.mid, { examples: [...e.examples, { text, keep: exKeep[it.mid] !== false, why: String(exWhy[it.mid] || '').trim() }] })
    setExText((x) => ({ ...x, [it.mid]: '' }))
    setExWhy((x) => ({ ...x, [it.mid]: '' }))
  }
  const delExample = (it, i) => setEdit(it.mid, { examples: editOf(it).examples.filter((_, j) => j !== i) })
  const add = async () => {
    const v = who.trim()
    if (!v) return toast('填 UID 或主页链接', 'err')
    setBusy('add')
    const r = await call('/bili/sub/add', { who: v, filters: filters.trim() })
    setBusy('')
    toast(r.message, r.ok ? 'ok' : 'err')
    if (r.ok) { setWho(''); setFilters(''); load() }
  }
  const del = async (mid) => {
    const r = await call('/bili/sub/del', { mid })
    toast(r.message, r.ok ? 'ok' : 'err')
    load()
  }
  const saveSub = async (it) => {
    const e = editOf(it)
    setBusy('save:' + it.mid)
    const r = await call('/bili/sub/update', { mid: it.mid, prompt: e.prompt, mode: e.mode, examples: e.examples })
    setBusy('')
    toast(r.message, r.ok ? 'ok' : 'err')
    if (r.ok) { setEdits((x) => { const n = { ...x }; delete n[it.mid]; return n }); load() }
  }
  const check = async () => {
    setBusy('check')
    const r = await call('/bili/subs/check', {})
    setBusy('')
    toast(r.message, r.ok ? 'ok' : 'err')
    load()
  }

  return h(ui.Card, {
    title: '订阅 UP 主动态' + (items ? '（' + items.length + '）' : ''),
    desc: '按动态 id 记游标，支持图文动态、AI 过滤（在上方表单开启）与一轮多条合并 digest。',
    right: h(ui.Btn, { small: true, onClick: check, disabled: !!busy }, busy === 'check' ? '正在查…' : '现在查一轮'),
  },
    h('div', { className: 'ab-flex', style: { marginBottom: 8, flexWrap: 'wrap' } },
      h('input', { className: 'ab-input', style: { flex: '1 1 220px' }, placeholder: 'UID / 主页链接 / 动态链接 / UP 主名字', value: who, onChange: (e) => setWho(e.target.value), onKeyDown: (e) => e.key === 'Enter' && add() }),
      h('input', { className: 'ab-input', style: { flex: '0 1 190px' }, placeholder: '过滤（可空）：lottery forward', value: filters, onChange: (e) => setFilters(e.target.value) }),
      h(ui.Btn, { small: true, kind: 'primary', onClick: add, disabled: !!busy }, busy === 'add' ? '添加中…' : '添加')),
    !items ? h(ui.Empty, { icon: '⏳', text: '加载中…' }) : items.length === 0 ? h(ui.Empty, { icon: '📮', text: '还没订阅。填个游戏官方的 UID 或主页链接试试。' }) :
      h('div', { className: 'ab-list' }, items.map((it) => {
        const e = editOf(it)
        return h('div', { key: it.mid, className: 'ab-li' },
          h('div', { className: 'meta' }, it.mid, h('br'), it.fails ? '连续失败 ' + it.fails + ' 次' : it.lastPollAt ? timeAgo(it.lastPollAt) + '查过' : '还没查过'),
          h('div', { className: 'body' },
            h('b', null, it.name || '（还没查到名字）'),
            it.filters && it.filters.length ? h('div', { className: 'ab-muted ab-small' }, '过滤：' + it.filters.join(' ')) : null,
            it.lastError ? h('div', { className: 'ab-small', style: { color: 'var(--ab-warn)' } }, it.lastError) : null,
            aiOn ? h('div', { className: 'ab-flex', style: { marginTop: 6, flexWrap: 'wrap', gap: 6 } },
              h(ui.Seg, {
                value: e.mode,
                options: [{ value: 'auto', label: 'AI 摘要' }, { value: 'raw', label: '原样转' }],
                onChange: (v) => setEdit(it.mid, { mode: v }),
              }),
              h('input', {
                className: 'ab-input', style: { flex: '1 1 200px' },
                placeholder: '这个号的情况（可空）：比如「明日方舟官号，只看活动公告和补偿」',
                value: e.prompt, onChange: (ev) => setEdit(it.mid, { prompt: ev.target.value }),
              }),
              dirty(it) ? h(ui.Btn, { small: true, kind: 'primary', disabled: !!busy, onClick: () => saveSub(it) }, busy === 'save:' + it.mid ? '保存中…' : '保存') : null) : null,
            aiOn ? h('div', { style: { marginTop: 6 } },
              h('div', { className: 'ab-flex', style: { flexWrap: 'wrap', gap: 6 } },
                h(ui.Btn, { small: true, kind: 'ghost', onClick: () => setExOpen((x) => ({ ...x, [it.mid]: !x[it.mid] })) }, (exOpen[it.mid] ? '收起判定例子' : '判定例子') + '（' + e.examples.length + '/5）'),
                dirty(it) ? h('span', { className: 'ab-muted ab-small' }, '有改动，点上面的「保存」') : null),
              exOpen[it.mid] ? h('div', { style: { marginTop: 4 } },
                e.examples.length
                  ? h('div', { className: 'ab-list' }, e.examples.map((ex, i) => h('div', { key: i, className: 'ab-li' },
                    h('div', { className: 'meta' }, ex.keep ? '推' : '不推'),
                    h('div', { className: 'body' }, ex.text,
                      ex.why ? h('div', { className: 'ab-muted ab-small' }, ex.why) : null,
                      h('div', { className: 'ab-flex', style: { marginTop: 4 } },
                        h(ui.Btn, { small: true, kind: 'ghost', onClick: () => delExample(it, i) }, '删掉'))))))
                  : h('div', { className: 'ab-muted ab-small' }, '还没有例子。贴一条这个号发过的原话，标上「推 / 不推」，判定时一起给模型看。'),
                e.examples.length < 5
                  ? h('div', { className: 'ab-flex', style: { marginTop: 6, flexWrap: 'wrap', gap: 6 } },
                    h('input', { className: 'ab-input', style: { flex: '1 1 220px' }, placeholder: '这个号发过的一条动态，或一句话', value: exText[it.mid] || '', onChange: (ev) => setExText((x) => ({ ...x, [it.mid]: ev.target.value })) }),
                    h('input', { className: 'ab-input', style: { flex: '0 1 150px' }, placeholder: '为什么（可空）', value: exWhy[it.mid] || '', onChange: (ev) => setExWhy((x) => ({ ...x, [it.mid]: ev.target.value })) }),
                    h(ui.Seg, { value: exKeep[it.mid] === false ? 'drop' : 'keep', options: [{ value: 'keep', label: '推' }, { value: 'drop', label: '不推' }], onChange: (v) => setExKeep((x) => ({ ...x, [it.mid]: v === 'keep' })) }),
                    h(ui.Btn, { small: true, onClick: () => addExample(it) }, '加'))
                  : h('div', { className: 'ab-muted ab-small', style: { marginTop: 4 } }, '到 5 条上限了，删一条再加。')) : null) : null,
            h('div', { className: 'ab-flex', style: { marginTop: 4 } },
              h(ui.Btn, { small: true, kind: 'ghost', onClick: () => del(it.mid) }, '取消订阅')))
        )
      })),
    aiOn ? h(ui.Row, { label: '判定用的模型', hint: '留空跟随聊天模型；改动后请点页面底部「保存设置」' },
      h(ui.Select, {
        value: fmKey, width: 320,
        options: [{ value: '', label: '跟随聊天模型', desc: '和「模型」页选的一样' }].concat((models || []).map((m) => ({
          value: m.provider + '::' + m.model,
          label: m.name + (m.vision === true ? '（能看图）' : m.vision === false ? '（不看图）' : ''),
          desc: m.provider,
          group: m.provider,
        }))),
        onChange: pickFilterModel,
      }),
      models === null ? h('span', { className: 'ab-muted ab-small' }, ' 正在查模型…') : null,
      modelsErr ? h('span', { className: 'ab-small', style: { color: 'var(--ab-warn)' } }, ' 查不到模型列表：' + modelsErr) : null,
      fmGone ? h('span', { className: 'ab-small', style: { color: 'var(--ab-warn)' } }, ` 存的 ${fm.provider}::${fm.model} 已经不在列表里了，判定仍按它走；要换就在上面挑一个`) : null,
      fmHit && fmHit.vision === false && ds.aiFilterVision
        ? h('span', { className: 'ab-small', style: { color: 'var(--ab-warn)' } }, ' 这个模型看不了图，纯图动态会跳过看图照转') : null) : null,
    aiOn && judged.length ? h('div', { style: { marginTop: 12 } },
      h('div', { className: 'ab-label' }, h('b', null, '最近判定'), h('small', null, '模型为什么推 / 为什么没推')),
      h('div', { className: 'ab-list' }, judged.slice(0, 8).map((x, i) => h('div', { key: x.id + '-' + i, className: 'ab-li' },
        h('div', { className: 'meta' }, x.keep ? '推了' : '没推', x.level ? h('br') : null, x.level ? x.level + ' 级' : null, h('br'), timeAgo(x.at)),
        h('div', { className: 'body' },
          h('b', null, x.name || x.mid),
          h('div', { className: 'ab-small' }, x.title || '（没有摘要）'),
          x.why ? h('div', { className: 'ab-muted ab-small' }, x.why) : null,
          x.by === 'fail' ? h('div', { className: 'ab-small', style: { color: 'var(--ab-warn)' } }, '判定失败，原样转了') : null,
          x.by === 'skip' ? h('div', { className: 'ab-small', style: { color: 'var(--ab-muted)' } }, '没有正文，照转') : null,
          x.by === 'raw' ? h('div', { className: 'ab-small', style: { color: 'var(--ab-muted)' } }, '这个号设的是「原样转」，没走 AI') : null))))) : null,
  )
}

return function BiliGzrPanel({ settings, draftSettings, setSettings, save, toast }) {
  const ds = draftSettings || settings || {}
  const patch = (p) => (typeof setSettings === 'function' ? setSettings(p) : save && save(p))
  const [busy, setBusy] = useState('')
  const [s, setS] = useState(null)
  const [shotsPage, setShotsPage] = useState(null)
  const [shotsOffset, setShotsOffset] = useState(0)
  const [seen, setSeen] = useState(null)
  const [seenTier, setSeenTier] = useState('')
  const [seenOffset, setSeenOffset] = useState(0)
  const [report, setReport] = useState(null)
  const [folders, setFolders] = useState([])
  const [folderErr, setFolderErr] = useState('')
  const [models, setModels] = useState(null)
  const [modelsErr, setModelsErr] = useState('')

  const onlySubs = !!ds.subsOnly
  const load = () => call('/bili/state').then(setS).catch((e) => toast(e.message, 'err'))
  const loadShots = (offset = 0) => call('/bili/shots?offset=' + offset + '&limit=' + SHOTS_PAGE)
    .then((r) => { setShotsPage(r); setShotsOffset(offset) })
    .catch((e) => { setShotsPage({ items: [], total: 0, hasMore: false }); toast(e.message, 'err') })
  const loadSeen = (tier = '', offset = 0) => call('/bili/seen?tier=' + encodeURIComponent(tier) + '&offset=' + offset + '&limit=20')
    .then((r) => { setSeen(r); setSeenTier(tier); setSeenOffset(offset) })
    .catch(() => setSeen({ ok: false, items: [], total: 0 }))
  const loadReport = (date = '') => call('/bili/report' + (date ? '?date=' + encodeURIComponent(date) : ''))
    .then(setReport)
    .catch(() => setReport({ ok: false, markdown: '', dates: [] }))
  const loadFolders = () => call('/bili/fav/folders')
    .then((r) => { setFolders(r.folders || []); setFolderErr(r.ok ? '' : (r.message || '读不到收藏夹')) })
    .catch((e) => setFolderErr(e.message))

  useEffect(() => {
    call('/models')
      .then((r) => { setModels(r.list || []); setModelsErr(r.ok === false ? (r.message || '查不到模型列表') : '') })
      .catch((e) => { setModels([]); setModelsErr(e.message || '查不到模型列表') })
  }, [])

  useEffect(() => {
    load()
    if (!onlySubs) {
      loadShots(0)
      loadSeen('', 0)
      loadReport()
      loadFolders()
    }
  }, [onlySubs])

  const act = (path, label) => async () => {
    setBusy(label)
    const r = await call(path, {})
    setBusy('')
    toast(r.message, r.ok ? 'ok' : 'err')
    load()
    loadShots(0)
    loadSeen(seenTier, 0)
    loadReport()
  }

  const acct = s && s.account
  const bm = ds.browseModel || {}
  const bmKey = bm.provider && bm.model ? bm.provider + '::' + bm.model : ''
  const bmHit = bmKey && models ? models.find((m) => m.provider + '::' + m.model === bmKey) : null
  const bmGone = !!(bmKey && models && !modelsErr && !bmHit)
  const pickBrowseModel = (v) => {
    const [provider, ...rest] = String(v || '').split('::')
    patch({ browseModel: { provider: v ? provider : '', model: v ? rest.join('::') : '' } })
  }
  const favOptions = [{ value: '0', label: '不收藏' }, ...folders.map((x) => ({ value: String(x.id), label: x.title + '（' + x.count + '）' }))]
  const shotItems = shotsPage ? (shotsPage.items || []) : null
  const shotTotal = shotsPage && typeof shotsPage.total === 'number' ? shotsPage.total : (shotItems ? shotItems.length : 0)

  return h('div', { className: 'ab-grid' },
    h(ui.Card, {
      title: '观察者状态与自检',
      desc: '纯观察者模式：只看只记，不评论、不发弹幕、不改资料，账号仅保留点赞与收藏。原版 Aurabot 用户安装前请先关闭内置 bili 模块，避免双实例冲突。',
      right: h('div', { className: 'ab-flex' },
        h(ui.Btn, { small: true, onClick: async () => { await call('/bili/account'); load() } }, '检查登录'),
        !onlySubs ? h(ui.Btn, { small: true, kind: 'primary', onClick: act('/bili/run', 'run'), disabled: !!busy }, busy === 'run' ? h(Fragment, null, h('i', { className: 'ab-spin' }), ' 正在刷…') : '现在刷一轮') : null),
    },
      s && s.builtinBiliRunning ? h('div', { className: 'ab-note warn', style: { marginBottom: 8 } }, '检测到原版内置 bili 模块仍在运行，请到「已安装」页先关闭内置 bili，避免双实例同时刷号与写入冲突。') : null,
      s && s.pauseReason ? h('div', { className: 'ab-note warn', style: { marginBottom: 8 } }, '今天先不点赞和收藏了：' + s.pauseReason + '。登录失效请保存新 Cookie 后点「检查登录」。') : null,
      h('div', { className: 'ab-flex', style: { flexWrap: 'wrap', gap: 12 } },
        acct ? h('span', { className: 'ab-small', style: { color: acct.isLogin ? 'var(--ab-ok)' : 'var(--ab-warn)' } }, acct.isLogin ? '已登录：' + acct.uname : '未登录（只读可用，点赞收藏需 SESSDATA + bili_jct）') : h('span', { className: 'ab-muted ab-small' }, '正在检查登录…'),
        s && s.vision ? h('span', { className: 'ab-small', style: { color: s.vision.ffmpeg ? 'var(--ab-ok)' : 'var(--ab-warn)' } }, (s.vision.ffmpeg ? '✓ 已找到 ffmpeg：' + s.vision.ffmpeg : '✗ 未找到 ffmpeg（抽帧跳过）') + (s.shots ? ' · 截图 ' + s.shots.count + ' 张' : '')) : null,
        s ? h('span', { className: 'ab-small ab-muted' }, s.videoUnderstand ? '视频理解（video-understand）：已启用' : '视频理解（video-understand）：未启用') : null),
      s ? h('div', { className: 'ab-muted ab-small', style: { marginTop: 6 } }, '今天自动刷了 ' + s.runs + ' 轮 · 点赞 ' + (s.likes || 0) + ' 条 · 收藏 ' + (s.favs || 0) + ' 条' + (s.lastRun ? ' · 上次 ' + timeAgo(s.lastRun) : '')) : null,
    ),

    onlySubs ? null : h(ui.Card, {
      title: '模型与收藏夹',
      desc: '模型与收藏夹选择随上方设置表单统一保存；选择后请点页面底部「保存设置」。',
    },
      h(ui.Row, { label: '刷 B 站用的模型', hint: '挑关键词、看完写想法与看画面都用它；留空跟随聊天模型' },
        h(ui.Select, {
          value: bmKey, width: 320,
          options: [{ value: '', label: '跟随聊天模型', desc: '和「模型」页选的一样' }].concat((models || []).map((m) => ({
            value: m.provider + '::' + m.model,
            label: m.name + (m.vision === true ? '（能看图）' : m.vision === false ? '（不看图）' : ''),
            desc: m.provider,
            group: m.provider,
          }))),
          onChange: pickBrowseModel,
        }),
        models === null ? h('span', { className: 'ab-muted ab-small' }, ' 正在查模型…') : null,
        modelsErr ? h('span', { className: 'ab-small', style: { color: 'var(--ab-warn)' } }, ' 查不到模型列表：' + modelsErr) : null,
        bmGone ? h('span', { className: 'ab-small', style: { color: 'var(--ab-warn)' } }, ` 存的 ${bm.provider}::${bm.model} 已经不在列表里了`) : null,
        bmHit && bmHit.vision === false && ds.vision
          ? h('span', { className: 'ab-small', style: { color: 'var(--ab-warn)' } }, ' 这个模型看不了图，抽帧会被跳过') : null),
      h(ui.Row, { label: '值得看 → 收藏夹', hint: folderErr || '0 = 不收藏' },
        h(ui.Select, { value: String(ds.favWorthFolderId ?? 0), options: favOptions, onChange: (v) => patch({ favWorthFolderId: Number(v) }), width: 240 })),
      h(ui.Row, { label: '可以看 → 收藏夹', hint: folderErr || '0 = 不收藏（B 站收藏夹默认公开，请按需设成私密）' },
        h(ui.Select, { value: String(ds.favOkFolderId ?? 0), options: favOptions, onChange: (v) => patch({ favOkFolderId: Number(v) }), width: 240 })),
    ),

    h(BiliSubsCard, { ds, patch, models, modelsErr, toast }),

    onlySubs ? null : h(ui.Card, {
      title: '截图库' + (shotsPage ? '（' + shotTotal + ' / ' + (ds.shotLibrary || 300) + '）' : ''),
      right: h(ui.Btn, { small: true, kind: 'ghost', onClick: () => loadShots(shotsOffset) }, '刷新'),
    },
      !shotItems ? h(ui.Empty, { icon: '⏳', text: '加载中…' }) : shotItems.length === 0 ? h(ui.Empty, { icon: '🎬', text: '还没有截图。打开「抽帧看画面」刷一轮 B 站，就会开始截。' }) :
        h('div', { className: 'ab-shots' }, shotItems.map((it) => h(ShotCell, { key: it.file, it, onChanged: () => { loadShots(shotsOffset); load() }, toast }))),
      shotsPage && shotTotal > SHOTS_PAGE ? h('div', { className: 'ab-flex', style: { marginTop: 8 } },
        h(ui.Btn, { small: true, kind: 'ghost', disabled: shotsOffset <= 0, onClick: () => loadShots(Math.max(0, shotsOffset - SHOTS_PAGE)) }, '上一页'),
        h('span', { className: 'ab-small ab-muted' }, (shotsOffset + 1) + '–' + Math.min(shotsOffset + SHOTS_PAGE, shotTotal) + ' / ' + shotTotal),
        h(ui.Btn, { small: true, kind: 'ghost', disabled: !shotsPage.hasMore, onClick: () => loadShots(shotsOffset + SHOTS_PAGE) }, '下一页')) : null,
    ),

    onlySubs ? null : h(ui.Card, {
      title: '它刷过的视频' + (seen ? '（' + seen.total + ' 条）' : ''),
      right: h(ui.Seg, { value: seenTier, options: BILI_TIER_SEG, onChange: (v) => loadSeen(v, 0) }),
    },
      !seen ? h(ui.Empty, { icon: '⏳', text: '加载中…' }) : seen.items.length === 0 ? h(ui.Empty, { icon: '📼', text: seenTier ? '这个档位还没有记录。' : '还没有记录。点上面的「现在刷一轮」试试。' }) :
        h('div', { className: 'ab-list' }, seen.items.map((x) => h('div', { key: x.bvid, className: 'ab-li' },
          h('div', { className: 'meta' }, BILI_TIER[x.tier] || x.tier, h('br'), x.at ? timeAgo(x.at) : ''),
          h('div', { className: 'body' },
            h('a', { href: 'https://www.bilibili.com/video/' + x.bvid, target: '_blank', rel: 'noreferrer' }, '《' + (x.title || x.bvid) + '》'),
            x.up ? h('span', { className: 'ab-muted' }, '　' + x.up) : null,
            x.status === 'liked' ? h('span', { className: 'ab-small', style: { marginLeft: 6 } }, '♥ 点赞') : null,
            x.status === 'faved' ? h('span', { className: 'ab-small', style: { marginLeft: 6 } }, '★ 收藏') : null,
            x.why ? h('div', { className: 'ab-muted' }, x.why) : null)))),
      seen && seen.total > 20 ? h('div', { className: 'ab-flex', style: { marginTop: 8 } },
        h(ui.Btn, { small: true, kind: 'ghost', disabled: seenOffset <= 0, onClick: () => loadSeen(seenTier, Math.max(0, seenOffset - 20)) }, '上一页'),
        h('span', { className: 'ab-small ab-muted' }, (seenOffset + 1) + '–' + Math.min(seenOffset + 20, seen.total) + ' / ' + seen.total),
        h(ui.Btn, { small: true, kind: 'ghost', disabled: seenOffset + 20 >= seen.total, onClick: () => loadSeen(seenTier, seenOffset + 20) }, '下一页')) : null,
    ),

    onlySubs ? null : h(ui.Card, {
      title: '今天的日报' + (report ? '（' + (report.count || 0) + ' 条）' : ''),
      right: h('div', { className: 'ab-flex' },
        h(ui.Select, { value: report?.date || '', options: (report?.dates || []).map((d) => ({ value: d, label: d })), onChange: (d) => loadReport(d), placeholder: '今天', width: 150 }),
        h(ui.Btn, { small: true, kind: 'ghost', onClick: () => loadReport() }, '今天')),
    },
      !report ? h(ui.Empty, { icon: '⏳', text: '加载中…' }) : report.markdown
        ? h('pre', { className: 'ab-code', style: { whiteSpace: 'pre-wrap', maxHeight: 360, overflow: 'auto' } }, report.markdown)
        : h(ui.Empty, { icon: '📄', text: '这一天还没有日报。' }),
    ),

    onlySubs ? null : h(ui.Card, { title: 'ta刷过什么' },
      !s ? h(ui.Empty, { icon: '⏳', text: '加载中…' }) : s.history.length === 0 ? h(ui.Empty, { icon: '📺', text: '还没刷过。点上面的「现在刷一轮」试试。' }) :
        h('div', { className: 'ab-list' }, s.history.map((x, i) => h('div', { key: i, className: 'ab-li' },
          h('div', { className: 'meta' }, timeAgo(x.at), h('br'), BILI_KIND[x.kind] || x.kind),
          h('div', { className: 'body' }, x.bvid ? h('a', { href: 'https://www.bilibili.com/video/' + x.bvid, target: '_blank', rel: 'noreferrer' }, '《' + x.title + '》') : h('b', null, '《' + x.title + '》'), x.text ? h('div', { className: 'ab-muted' }, x.text) : null)))),
    ),
  )
}
