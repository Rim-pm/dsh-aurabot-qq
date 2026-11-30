// 信息投放群面板：FeedTarget 卡渲染、设群号、一键「设为仅模块群」同时改 allow.groups + moduleOnlyGroups。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { Script } from 'node:vm'
import { normalize } from '../src/core/config.js'

const source = readFileSync(new URL('../client/client.js', import.meta.url), 'utf8')
const GROUP = '1128591624'

function panel(initial) {
  let loader, cursor = 0, slots = []
  let draft = normalize(initial || {})
  const frames = new Map(); let frame = 'root', child = 0
  function inFrame(key, fn) {
    const old = [frame, child, slots, cursor]; frame = key; child = 0; cursor = 0
    if (!frames.has(key)) frames.set(key, [])
    slots = frames.get(key)
    try { return fn() } finally { [frame, child, slots, cursor] = old }
  }
  const React = { Component: class {}, createElement(type, props, ...children) {
    const key = frame + '/' + (props?.key ?? child++) + ':' + (type?.name || type)
    return { type: typeof type === 'function' ? p => inFrame(key, () => type(p)) : type, props: props || {}, children }
  },
    useState: init => { const i = cursor++, cell = slots; if (!(i in cell)) cell[i] = typeof init === 'function' ? init() : init; return [cell[i], v => { cell[i] = typeof v === 'function' ? v(cell[i]) : v }] },
    useRef: v => ({ current: v }), useEffect: () => {}, useMemo: fn => (typeof fn === 'function' ? fn() : fn), useCallback: fn => fn, Fragment: 'fragment' }
  new Script(source.replace('exports.AurabotPage = AurabotPage', 'exports.FeedTarget = FeedTarget; exports.AurabotPage = AurabotPage')).runInNewContext({ window: { __ModuleLoader__: { load: v => { loader = v } } } })
  const { FeedTarget } = loader.factory(() => React)
  return { get draft() { return draft }, render() { return inFrame('FeedTarget', () => FeedTarget({ draft, setDraft: v => { draft = JSON.parse(JSON.stringify(v)) } })) } }
}
function nodes(root) {
  const expand = (node, depth = 0) => {
    if (!node || typeof node !== 'object' || depth > 24) return node
    if (Array.isArray(node)) return node.map(n => expand(n, depth + 1))
    if (typeof node.type === 'function') {
      try {
        const kids = [].concat(node.children ?? []).filter(c => c !== undefined)
        const merged = Object.assign({}, node.props, kids.length || !node.props.children ? { children: kids.length ? kids : node.props.children } : {})
        return expand(node.type(merged), depth + 1)
      } catch { return { type: node.type, props: node.props, children: [] } }
    }
    return { type: node.type, props: node.props, children: expand(node.children, depth + 1) }
  }
  const collect = node => [node, ...(Array.isArray(node?.children) ? node.children : []).flat(Infinity).filter(v => v && typeof v === 'object').flatMap(collect)]
  return collect(expand(root))
}
const find = (tree, predicate) => { const n = nodes(tree).find(predicate); assert.ok(n, 'control exists'); return n }
const text = node => typeof node === 'string' ? node : (node?.children || []).flat(Infinity).map(text).join('')

test('默认关闭、空群号；输入群号后「设为仅模块群」同时进白名单和仅模块名单', () => {
  const p = panel({ allow: { groups: [] } })
  let tree = p.render()
  assert.equal(find(tree, n => n.props.title === '启用信息投放群').props['aria-checked'], false)
  find(tree, n => n.props['aria-label'] === '信息投放群号').props.onChange({ target: { value: GROUP } })
  assert.equal(p.draft.feed.groupId, GROUP)
  find(p.render(), n => text(n) === '设为仅模块群' && n.props.onClick).props.onClick()
  assert.equal(p.draft.feed.enabled, true)
  assert.equal(p.draft.feed.groupId, GROUP)
  assert.deepEqual(p.draft.allow.groups, [GROUP])
  assert.deepEqual(p.draft.group.moduleOnlyGroups, [GROUP])
})

test('非数字群号给出提示且不出现设为仅模块按钮', () => {
  const p = panel()
  find(p.render(), n => n.props['aria-label'] === '信息投放群号').props.onChange({ target: { value: '群abc' } })
  const tree = p.render()
  assert.equal(nodes(tree).some(n => text(n) === '设为仅模块群' && n.props.onClick), false)
  assert.match(text(tree), /5～12 位数字群号/)
})

test('已是仅模块群时不重复提示设为仅模块', () => {
  const p = panel({ allow: { groups: [GROUP] }, group: { moduleOnlyGroups: [GROUP] }, feed: { enabled: true, groupId: GROUP } })
  const tree = p.render()
  assert.equal(nodes(tree).some(n => text(n) === '设为仅模块群' && n.props.onClick), false)
  assert.match(text(tree), /当前是「仅模块」/)
})
