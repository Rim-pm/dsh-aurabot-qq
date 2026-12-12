// Phase 4 面板渲染测试：用极小 React hooks 运行时把 extensions/bili-gzr/panel.js 真渲染一遍，
// 验证观察者卡片、draftSettings/setSettings 共用原生表单、原版内置 bili 冲突提醒、无 posture 与 /config/save。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const src = readFileSync(join(import.meta.dirname, '..', 'panel.js'), 'utf8')

function createRuntime() {
  const containers = new Map()
  let cur = null
  let dirty = false
  let effects = []
  let seen = []

  const React = {
    Fragment: Symbol('Fragment'),
    useState(init) {
      const c = cur
      const i = c.index++
      if (!(i in c.hooks)) c.hooks[i] = { value: typeof init === 'function' ? init() : init }
      const slot = c.hooks[i]
      return [slot.value, (v) => {
        const next = typeof v === 'function' ? v(slot.value) : v
        if (next !== slot.value) { slot.value = next; dirty = true }
      }]
    },
    useEffect(fn, deps) {
      const c = cur
      const i = c.index++
      const slot = c.hooks[i] || (c.hooks[i] = {})
      const prev = slot.deps
      const changed = !prev || !deps || deps.length !== prev.length || deps.some((d, j) => !Object.is(d, prev[j]))
      slot.deps = deps
      if (changed) effects.push(fn)
    },
    useRef(init) {
      const c = cur
      const i = c.index++
      if (!(i in c.hooks)) c.hooks[i] = { ref: { current: init } }
      return c.hooks[i].ref
    },
  }

  const h = (type, props, ...children) => ({ type, props: { ...(props || {}), children } })

  function render(el, path) {
    if (el == null || el === false || el === true) return ''
    if (typeof el === 'string' || typeof el === 'number') return String(el)
    if (Array.isArray(el)) return el.map((c, i) => render(c, path + '/' + i)).join('')
    seen.push(el)
    const { type, props } = el
    if (type === React.Fragment) return render(props.children, path)
    if (typeof type === 'function') {
      const c = containers.get(path) || { hooks: [], index: 0 }
      containers.set(path, c)
      const prev = cur
      cur = c
      c.index = 0
      let out
      try { out = type(props) } finally { cur = prev }
      return render(out, path + '>')
    }
    return render(props.children, path)
  }

  return {
    React,
    h,
    async flush(Comp, props, max = 30) {
      let text = ''
      for (let i = 0; i < max; i++) {
        seen = []
        effects = []
        dirty = false
        text = render(h(Comp, props), 'root')
        for (const fn of effects) fn()
        await new Promise((r) => setTimeout(r, 0))
        await new Promise((r) => setTimeout(r, 0))
        if (!dirty) return { text, elements: seen }
      }
      throw new Error('面板渲染没有稳定下来')
    },
  }
}

function uiStubs(h) {
  return {
    Card: ({ title, desc, right, children }) => h('section', { 'data-card': title || '' }, title ? h('h3', null, title) : null, desc ? h('p', null, desc) : null, right, children),
    Row: ({ label, hint, children }) => h('div', { className: 'row' }, label ? h('span', null, label) : null, hint ? h('small', null, hint) : null, children),
    Btn: ({ children, onClick, disabled, title, kind, small }) => h('button', { onClick, disabled, title, 'data-kind': kind, 'data-small': small }, children),
    Switch: ({ on, onChange, disabled, title }) => h('input', { type: 'checkbox', checked: !!on, disabled, title, onChange: (e) => onChange && onChange(e.target.checked) }),
    Empty: ({ icon, text }) => h('div', { className: 'empty' }, icon || '', text || ''),
    Select: ({ value, options, onChange, placeholder, width }) => h('select', { value, placeholder, 'data-width': width, onChange: (e) => onChange && onChange(e.target.value) },
      (options || []).map((o) => h('option', { key: o.value, value: o.value }, o.label))),
    Seg: ({ value, options, onChange }) => h('div', { className: 'seg' }, (options || []).map((o) => h('button', { key: o.value, onClick: () => onChange && onChange(o.value) }, o.label))),
    Range: ({ min, max, step, value, onChange, fmt }) => h('input', { type: 'range', min, max, step, value, onChange: (e) => onChange && onChange(Number(e.target.value)), 'data-fmt': fmt ? fmt(value) : '' }),
  }
}

const SETTINGS = {
  enabled: true, subsOnly: false, vision: true, shotLibrary: 300,
  favWorthFolderId: 0, favOkFolderId: 0, aiFilter: true, aiFilterVision: false,
  aiFilterModel: {}, browseModel: {},
}

function routesFor({ builtinBiliRunning = false } = {}) {
  return (p) => {
    const path = p.split('?')[0]
    if (path === '/models') return { ok: true, list: [{ provider: 'p', model: 'm', name: '模型M', vision: true }] }
    if (path === '/bili/state') {
      return {
        ok: true, runs: 2, likes: 1, favs: 0, skipped: 3, seenTotal: 1, lastRun: Date.now() - 3600_000,
        canPost: true, pauseReason: '', digestDay: '', shots: { count: 2 },
        vision: { ffmpeg: 'C:\\ffmpeg\\ffmpeg.exe' },
        builtinBiliRunning,
        videoUnderstand: true,
        account: { isLogin: true, uname: '测试号' },
        history: [{ at: Date.now() - 3600_000, kind: 'watch', title: '一个视频', bvid: 'BV1aaaaaaaaa', text: '还行' }],
      }
    }
    if (path === '/bili/subs') {
      return {
        ok: true,
        items: [{ mid: '123456', name: '官方号', mode: 'auto', prompt: '', examples: [{ text: '例子', keep: true, why: '重要' }], lastPollAt: Date.now(), filters: ['lottery'], fails: 0 }],
        judged: [{ id: 'd1', keep: true, level: 3, at: Date.now(), name: '官方号', title: '摘要', why: '值得', by: 'ai' }],
      }
    }
    if (path === '/bili/shots') return { ok: true, total: 2, hasMore: false, items: [{ file: 'aabbccddeeff.jpg', title: '一个视频', clock: '1:15', note: '' }], limit: 300 }
    if (path === '/bili/seen') return { ok: true, total: 1, items: [{ bvid: 'BV1aaaaaaaaa', title: '一个视频', tier: 'worth', up: 'UP主', at: Date.now(), status: 'liked', why: '有意思' }] }
    if (path === '/bili/report') return { ok: true, date: '2026-11-13', dates: ['2026-11-13'], count: 1, markdown: '# 今天的日报' }
    if (path === '/bili/fav/folders') return { ok: true, folders: [{ id: 1, title: '夹A', count: 3 }] }
    return { ok: false, message: '没有这个接口：' + path }
  }
}

function setup(opts = {}) {
  const rt = createRuntime()
  const calls = []
  const call = (p, body) => { calls.push({ path: p, body }); return Promise.resolve(routesFor(opts)(p)) }
  const C = new Function('React', 'h', 'ui', 'call', src)(rt.React, rt.h, uiStubs(rt.h), call)
  assert.equal(typeof C, 'function')
  return { rt, C, calls }
}

test('panel.js：无 posture 与 /config 桥接，使用新截图 URL 前缀', () => {
  assert.equal(src.includes('/config/save'), false)
  assert.equal(src.includes('posture'), false)
  assert.ok(src.includes('/aurabot/api/ext/bili-gzr/bili/shot/image?file='))
})

test('面板能渲染观察者全部卡片，且显示原版内置 bili 冲突提醒', async () => {
  const { rt, C } = setup({ builtinBiliRunning: true })
  const { text } = await rt.flush(C, { settings: SETTINGS, draftSettings: SETTINGS, setSettings() {}, toast() {} })
  for (const label of ['观察者状态与自检', '模型与收藏夹', '订阅 UP 主动态（1）', '截图库（2 / 300）', '它刷过的视频（1 条）', '今天的日报（1 条）', 'ta刷过什么']) {
    assert.ok(text.includes(label), '缺了：' + label)
  }
  assert.match(text, /关闭内置 bili/)
  assert.match(text, /已登录：测试号/)
  assert.match(text, /视频理解（video-understand）：已启用/)
})

test('只要订阅：隐藏刷视频 / 模型与收藏夹 / 截图库 / 日报卡片', async () => {
  const { rt, C } = setup()
  const subsOnly = { ...SETTINGS, subsOnly: true }
  const { text } = await rt.flush(C, { settings: subsOnly, draftSettings: subsOnly, setSettings() {}, toast() {} })
  assert.ok(text.includes('订阅 UP 主动态（1）'))
  for (const label of ['模型与收藏夹', '截图库', '它刷过的视频', '今天的日报', 'ta刷过什么']) {
    assert.equal(text.includes(label), false, '不该出现：' + label)
  }
})

test('AI 过滤关闭时不渲染判定模型与最近判定', async () => {
  const { rt, C } = setup()
  const noAi = { ...SETTINGS, aiFilter: false }
  const { text } = await rt.flush(C, { settings: noAi, draftSettings: noAi, setSettings() {}, toast() {} })
  assert.equal(text.includes('判定用的模型'), false)
  assert.equal(text.includes('最近判定'), false)
})

test('选模型与收藏夹直接通过 setSettings 更新草稿，不单独打 /config/save', async () => {
  const { rt, C, calls } = setup()
  const patches = []
  const { elements } = await rt.flush(C, {
    settings: SETTINGS,
    draftSettings: SETTINGS,
    setSettings: (p) => patches.push(p),
    toast() {},
  })
  const selects = elements.filter((el) => el.type && el.type.name === 'Select')
  // 第 1 个 Select 是刷 B 站模型，第 2 个是值得看收藏夹
  selects[0].props.onChange('p::m')
  selects[1].props.onChange('1')
  assert.deepEqual(patches[0], { browseModel: { provider: 'p', model: 'm' } })
  assert.deepEqual(patches[1], { favWorthFolderId: 1 })
  assert.equal(calls.some((c) => c.path.includes('/config')), false)
})
