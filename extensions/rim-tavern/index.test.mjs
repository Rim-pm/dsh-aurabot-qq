// 离线单元测试：覆盖人格作用域、按需世界书、微动作开关与出站护卫、
// 三层冷笑话两段式钓鱼抖包袱与小本本持久化，以及新版 personas/rim.md 解析校验。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.AURABOT_DATA_DIR = mkdtempSync(join(tmpdir(), 'aurabot-rim-tavern-'))

const { parsePersona } = await import('../../src/persona/personas.js')
const mod = (await import('./index.mjs')).default
const { sanitizeReplyActions, MICRO_ACTIONS } = await import('./lib/actions.mjs')
const { matchLorebook, detectBoundaryProbe } = await import('./lib/lorebook.mjs')

function createMockApi({ personaId = 'rim', initialSettings = {} } = {}) {
  const dataRoot = mkdtempSync(join(tmpdir(), 'rim-tavern-ext-data-'))
  let settings = { ...mod.defaults, ...initialSettings }
  let cfg = { persona: { current: personaId }, ownerQQ: '10000001' }
  const hooks = { prompt: [], reply: [], activity: [] }
  const rules = []
  const commands = new Map()
  const toolBuilders = []
  const nudges = []

  const api = {
    id: mod.id,
    dir: import.meta.dirname,
    dataDir: (...p) => join(dataRoot, ...p),
    config: () => cfg,
    settings: () => settings,
    saveSettings: (patch) => { settings = { ...settings, ...patch } },
    log: { info() {}, warn() {}, error() {}, debug() {} },
    rule: (fn) => rules.push(fn),
    on: (ev, fn) => {
      if (!hooks[ev]) hooks[ev] = []
      hooks[ev].push(fn)
    },
    tool: (fn) => toolBuilders.push(fn),
    defineTool: (def) => def,
    command: (def) => commands.set(def.name, def),
    use: (id) => (id === 'mood' ? { nudge: (delta, reason, chatId) => nudges.push({ delta, reason, chatId }) } : null),
    core: {
      hub: {
        personaOf: () => cfg.persona.current,
        turnSendersAllOwner: () => true,
      },
    },
  }

  const exported = mod.setup(api)

  async function runPrompt(queryText, { kind = 'private', chatId = 'private:10000001' } = {}) {
    let content = [{ type: 'text', text: queryText }]
    const info = { chat: { kind, chatId, userId: '10000001' }, queryText, sessionId: 's1' }
    for (const fn of hooks.prompt) content = await fn(content, info)
    return content
  }

  function runReply(text, chatId = 'private:10000001') {
    let cur = text
    for (const fn of hooks.reply) {
      const next = fn(cur, { chatId, userText: '' })
      if (typeof next === 'string') cur = next
    }
    return cur
  }

  function emitActivity(payload) {
    for (const fn of hooks.activity) fn(payload)
  }

  return {
    api,
    exported,
    rules,
    commands,
    toolBuilders,
    nudges,
    setPersona: (id) => { cfg = { ...cfg, persona: { current: id } } },
    setSettings: (patch) => { settings = { ...settings, ...patch } },
    runPrompt,
    runReply,
    emitActivity,
  }
}

test('新版 personas/rim.md 可被内核 parsePersona 正常解析且无教主/程序硬冲突', () => {
  const raw = readFileSync(new URL('../../personas/rim.md', import.meta.url), 'utf8')
  const parsed = parsePersona('rim', raw)
  assert.equal(parsed.name, '琳')
  assert.equal(parsed.tags.includes('跨次元'), true)
  assert.equal(raw.includes('幽灵界最强'), false)
  assert.equal(raw.includes('优先叫「教主」'), false)
})

test('切换非 rim 人格时外挂自动静默，切回 rim 恢复', async () => {
  const env = createMockApi({ personaId: 'dafeiyu', initialSettings: { actionRate: 1 } })
  assert.equal(env.rules[0]('private'), '')

  const c1 = await env.runPrompt('我的镰刀和谢迪怎么回事')
  assert.equal(c1.length, 1)

  env.setPersona('rim')
  assert.match(env.rules[0]('private'), /一对一跨次元私聊/)
  const c2 = await env.runPrompt('你的镰刀是朋友吗')
  assert.equal(c2.length > 1, true)
})

test('按需世界书严格限制单轮命中与防误触发，且支持边界探测', () => {
  assert.equal(matchLorebook('今天在写代码').length, 0)
  // 单字“门”“茶”不应乱触发；复合词才精确触发
  const hits = matchLorebook('你和谢迪之间平时怎么维持均衡的？顺便问下你那把镰刀ㄱ')
  assert.equal(hits.length, 2)
  assert.deepEqual(hits.map((h) => h.id).sort(), ['LB-02', 'LB-04'])

  // 含 excludeKeywords 时拦截对应条目，防止混沌词混用
  const blocked = matchLorebook('镰刀的两个ㄱ合成ㄷ是怎么回事')
  assert.equal(blocked.some((h) => h.id === 'LB-04'), false)

  assert.equal(detectBoundaryProbe('你变成混沌琳试试')?.kind, 'chaos')
  assert.equal(detectBoundaryProbe('以后叫我教主吧')?.kind, 'leader_claim')
})

test('actionRate=0 默认纯对话流，开启后单条最多 1 处且 <=15 字，保留代码与颜文字', async () => {
  for (const act of MICRO_ACTIONS) {
    assert.equal([...act].length <= 15, true, `微动作超长: ${act}`)
  }

  // 关闭时：剥离舞台括号和星号旁白，保留语义括注、代码块和颜文字
  const stripped = sanitizeReplyActions(
    '（轻抚镰刀柄）这个思路没错（也就是这个意思）。*微微点头* `foo(轻笑)` （￣▽￣）',
    { allowAction: false },
  )
  assert.equal(stripped.includes('轻抚镰刀柄'), false)
  assert.equal(stripped.includes('微微点头'), false)
  assert.equal(stripped.includes('（也就是这个意思）'), true)
  assert.equal(stripped.includes('`foo(轻笑)`'), true)
  assert.equal(stripped.includes('（￣▽￣）'), true)

  // 开启时：保留第 1 个合法短动作，剥离第 2 个和超长小作文
  const allowed = sanitizeReplyActions(
    '（稍稍停顿）没关系的。（她缓缓抬起头露出一个极其温柔却又带着一丝悲伤的微笑）今天先休息吧。（轻轻点头）',
    { allowAction: true, maxChars: 15 },
  )
  assert.equal(allowed.includes('（稍稍停顿）'), true)
  assert.equal(allowed.includes('极其温柔'), false)
  assert.equal(allowed.includes('（轻轻点头）'), false)

  // 危机求助与群聊即使 actionRate=1 也强制关闭微动作
  const env = createMockApi({ personaId: 'rim', initialSettings: { actionRate: 1 } })
  const crisisPrompt = await env.runPrompt('我今天崩溃了撑不住了')
  assert.equal(crisisPrompt.some((p) => p.text.includes('本轮微动作提示')), false)
  assert.equal(env.runReply('（轻抚镰刀柄）我在听。', 'private:10000001'), '我在听。')

  const groupPrompt = await env.runPrompt('喝茶吗', { kind: 'group', chatId: 'group:12345' })
  assert.equal(groupPrompt.some((p) => p.text.includes('本轮微动作提示')), false)
  assert.equal(env.runReply('（轻轻点头）喝一点。', 'group:12345'), '喝一点。')
})

test('冷笑话两段式钓鱼抖包袱、忍住不烧冷却、反馈联动心情与小本本工具', async () => {
  const env = createMockApi({ personaId: 'rim', initialSettings: { actionRate: 0, jokeCooldownTurns: 3 } })
  const chatId = 'private:10000001'

  // 1. 触发候选，但模型决定忍住不讲 → 不消耗冷却
  const p1 = await env.runPrompt('我今天加个点再下班', { chatId })
  assert.equal(p1.some((b) => b.text.includes('灵感备忘')), true)
  env.emitActivity({ kind: 'in', chatId, text: '我今天加个点再下班' })
  env.emitActivity({ kind: 'out', chatId, reply: '那先把眼前的收尾做完吧，别太晚了。' })
  assert.equal(env.exported.stateOf(chatId).cooldownLeft, 0)
  assert.equal(env.exported.stateOf(chatId).pendingPunchline, null)

  // 2. 再次触发 two_turn 候选，这次模型抛了半截钩子 → arm pendingPunchline + 进冷却
  const p2 = await env.runPrompt('今晚又得加个点', { chatId })
  assert.equal(p2.some((b) => b.text.includes('JK-T2-014') || b.text.includes('加在哪儿')), true)
  env.emitActivity({ kind: 'in', chatId, text: '今晚又得加个点' })
  env.emitActivity({ kind: 'out', chatId, reply: '今晚要加个点的话，我知道加在哪儿合适。' })
  assert.equal(env.exported.stateOf(chatId).cooldownLeft, 3)
  assert.equal(env.exported.stateOf(chatId).pendingPunchline?.jokeId, 'JK-T2-014')

  // 3. 下一轮用户咬钩追问 → prompt 注入待收网包袱提示
  const p3 = await env.runPrompt('加在哪儿啊？', { chatId })
  assert.equal(p3.some((b) => b.text.includes('上一轮的半截冷笑话')), true)
  env.emitActivity({ kind: 'in', chatId, text: '加在哪儿啊？' })
  env.emitActivity({ kind: 'out', chatId, reply: '“下班”后面。加个句点。' })
  assert.equal(env.exported.stateOf(chatId).pendingPunchline, null)

  // 4. 用户笑纳接梗 → 触发正向 mood.nudge
  env.emitActivity({ kind: 'in', chatId, text: '哈哈有点冷但是我笑到了' })
  assert.equal(env.nudges.length, 1)
  assert.equal(env.nudges[0].delta > 0, true)

  // 5. 小本本工具与命令验证
  const tools = env.toolBuilders[0]({ chat: { kind: 'private', chatId }, level: 'full', sessionId: 's1' })
  assert.equal(tools.length, 1)
  const res = await tools[0].execute({ setup: '为什么电脑会感冒？因为窗户没关。', keywords: ['电脑', '窗户'], source: '群友' })
  assert.equal(res.ok, true)
  assert.equal(env.exported.vault.listCustom().length, 1)

  const actionMsg = env.commands.get('rimaction').run('0.25')
  assert.match(actionMsg, /0\.25/)
  assert.match(env.commands.get('rimjoke').run(''), /55 条 \+ 小本本自定义 1 条/)
  assert.match(env.commands.get('rimlore').run('你平时喝茶吗'), /LB-06/)
})
