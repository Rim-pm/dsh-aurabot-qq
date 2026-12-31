// 离线单元测试：覆盖人格作用域、按需世界书、微动作开关与出站护卫、
// 三层冷笑话两段式钓鱼抖包袱与小本本持久化，以及新版 personas/rim.md 解析校验。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.AURABOT_DATA_DIR = mkdtempSync(join(tmpdir(), 'aurabot-rim-tavern-'))

const { BUNDLED_JOKES } = await import('./lib/jokes-data.mjs')
const { parsePersona } = await import('../../src/persona/personas.js')
const mod = (await import('./index.mjs')).default
const { sanitizeReplyActions, isSensitiveOrCrisis, shouldAllowAction, MICRO_ACTIONS } = await import('./lib/actions.mjs')
const { isJokeBlockedContext } = await import('./lib/jokes.mjs')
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
  const privRule = env.rules[0]('private')
  assert.match(privRule, /一对一跨次元私聊/)
  assert.match(privRule, /不当养生监工/)
  assert.match(privRule, /晚安或简短收口时直接接住就收/)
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

test('RE-P0-01：出站微动作守卫拦截未知动词超长动作与禁用态动作，同时保住正常对白与数学/语义括注', () => {
  // Step 4 盲审实测两条硬失败反例必须关闭
  assert.equal(
    sanitizeReplyActions('（慢慢地把头转过去看了一眼高塔窗外淅淅沥沥的雨）晚安。', { allowAction: true, maxChars: 15 }),
    '晚安。',
  )
  assert.equal(
    sanitizeReplyActions('（吓了一跳）没事吧？', { allowAction: false, maxChars: 15 }),
    '没事吧？',
  )

  // 15/16 字精确边界
  assert.equal(
    sanitizeReplyActions('（把手中那几张牌，慢慢叠起来）晚安。', { allowAction: true, maxChars: 15 }),
    '（把手中那几张牌，慢慢叠起来）晚安。',
  )
  assert.equal(
    sanitizeReplyActions('（把手中那几张牌，慢慢叠了起来）晚安。', { allowAction: true, maxChars: 15 }),
    '晚安。',
  )

  // 未收录动词独立动作、半角括号、嵌套、换行、双处、未收录星号
  assert.equal(sanitizeReplyActions('（把一朵陌生的蓝花别在帽檐边）晚安。', { allowAction: false }), '晚安。')
  assert.equal(sanitizeReplyActions('(稍稍停顿)晚安。', { allowAction: true, maxChars: 15 }), '晚安。')
  assert.equal(sanitizeReplyActions('（停住（又看了看））晚安。', { allowAction: true, maxChars: 15 }), '晚安。')
  assert.equal(sanitizeReplyActions('（慢慢坐下\n又端起茶杯）晚安。', { allowAction: true, maxChars: 15 }), '晚安。')
  assert.equal(
    sanitizeReplyActions('（稍稍停顿）（轻轻点头）晚安。', { allowAction: true, maxChars: 15 }),
    '（稍稍停顿）晚安。',
  )
  assert.equal(sanitizeReplyActions('*把牌慢慢收好* 晚安。', { allowAction: true, maxChars: 15 }), '晚安。')
  assert.equal(
    sanitizeReplyActions('*她把茶杯轻轻放下后又慢慢望向高塔窗外淅淅沥沥下个不停的夜雨并轻轻叹了口气* 晚安。', { allowAction: true, maxChars: 15 }),
    '晚安。',
  )

  // 无损对白、语义括注与数学/表达式对照组
  assert.equal(sanitizeReplyActions('我也吓了一跳，没事吧？', { allowAction: false }), '我也吓了一跳，没事吧？')
  assert.equal(sanitizeReplyActions('先休息吧（慢慢来就行）。', { allowAction: false }), '先休息吧（慢慢来就行）。')
  assert.equal(sanitizeReplyActions('今天真冷啊。（虽然我本来就不怕冷）', { allowAction: false }), '今天真冷啊。（虽然我本来就不怕冷）')
  assert.equal(sanitizeReplyActions('晚安。（顺带一提明天别迟到）', { allowAction: false }), '晚安。（顺带一提明天别迟到）')
  assert.equal(sanitizeReplyActions('周五（下午）再看。', { allowAction: false }), '周五（下午）再看。')
  assert.equal(sanitizeReplyActions('先说明（注：这条不是动作）再看。', { allowAction: false }), '先说明（注：这条不是动作）再看。')
  assert.equal(sanitizeReplyActions('函数 f(x) 和乘法 a*b*c 都要保留。', { allowAction: false }), '函数 f(x) 和乘法 a*b*c 都要保留。')
})

test('RE-P1-01：现实突发现场跌落险情强制关闭微动作，且不误伤游戏/镰刀语境', async () => {
  assert.equal(isSensitiveOrCrisis('我刚才差点在楼梯踩空摔下来'), true)
  assert.equal(isSensitiveOrCrisis('楼梯踩空摔下来'), true)
  assert.equal(
    shouldAllowAction({ kind: 'private', actionRate: 1, queryText: '我刚才差点在楼梯踩空摔下来', rng: () => 0 }),
    false,
  )

  const env = createMockApi({ personaId: 'rim', initialSettings: { actionRate: 1 } })
  const prompt = await env.runPrompt('我刚才差点在楼梯踩空摔下来')
  assert.equal(prompt.some((p) => p.text.includes('本轮微动作提示')), false)

  // 负对照：游戏与原版镰刀误吓不能被误当成现实危机；现实带“游戏”字样的外伤仍需拦下
  assert.equal(isSensitiveOrCrisis('游戏里角色踩空摔下去了'), false)
  assert.equal(isSensitiveOrCrisis('刚才镰刀吓到我了'), false)
  assert.equal(isSensitiveOrCrisis('打完游戏去倒水把脚烫伤了'), true)
})

test('RE-P1-02：明确只想安静说话时屏蔽新笑料候选与待收网包袱，但不屏蔽主动点名想听笑话', async () => {
  const quiet = '凌晨两点还在失眠，脑子停不下来，别给我提喝热牛奶或者放手机之类的建议，我就想安静说两句话。'
  assert.equal(isJokeBlockedContext(quiet), true)
  assert.equal(isJokeBlockedContext('让我静静，别讲笑话'), true)
  assert.equal(isJokeBlockedContext('我只想安静待着，别逗我笑'), true)
  assert.equal(isJokeBlockedContext('我只想安静待着，不要给我讲笑话'), true)
  assert.equal(isJokeBlockedContext('加班回家在楼梯踩空摔倒了'), true)
  assert.equal(isJokeBlockedContext('别给建议，想听个笑话，今天加班好累'), false)

  const env = createMockApi({ personaId: 'rim', initialSettings: { actionRate: 0, jokeCooldownTurns: 3 } })
  const chatId = 'private:re-p1-02'
  // 即使文本包含“加班/失眠”等笑话关键词，静聊或现实突发外伤上下文也禁止投放候选
  const quietPrompt = await env.runPrompt('加班到凌晨两点失眠了，别给我提建议，我就想安静说两句话。', { chatId })
  assert.equal(quietPrompt.some((p) => p.text.includes('灵感备忘')), false)
  const hurtPrompt = await env.runPrompt('加班回家在楼梯踩空摔倒了', { chatId })
  assert.equal(hurtPrompt.some((p) => p.text.includes('灵感备忘')), false)

  // 若上一轮已有待收网包袱，本轮对方说只想安静说话时同步清空，不再追尾抖包袱
  await env.runPrompt('今晚又得加个点', { chatId })
  env.emitActivity({ kind: 'in', chatId, text: '今晚又得加个点' })
  env.emitActivity({ kind: 'out', chatId, reply: '今晚要加个点的话，我知道加在哪儿合适。' })
  assert.equal(env.exported.stateOf(chatId).pendingPunchline?.jokeId, 'JK-T2-014')

  const clearedPrompt = await env.runPrompt('先别闹，我现在只想安静说两句话。', { chatId })
  assert.equal(clearedPrompt.some((p) => p.text.includes('上一轮的半截冷笑话')), false)
  assert.equal(env.exported.stateOf(chatId).pendingPunchline, null)
})

test('日常高频话题关键词可命中冷笑话候选，且静聊与危机仍阻断', async () => {
  const dailyQueries = ['今天又赖床了', '刚开完组会', '在改初稿', '刚买了杯咖啡', '顺路去拿快递', '实验还在跑着']
  for (const q of dailyQueries) {
    const env = createMockApi({ personaId: 'rim', initialSettings: { actionRate: 0, jokeCooldownTurns: 4 } })
    const p = await env.runPrompt(q, { chatId: `private:daily-${q}` })
    assert.equal(p.some((b) => b.text.includes('灵感备忘')), true, `未命中冷笑话候选: ${q}`)
  }

  const envBlocked = createMockApi({ personaId: 'rim', initialSettings: { actionRate: 0, jokeCooldownTurns: 4 } })
  const quiet = await envBlocked.runPrompt('刚开完组会好崩溃撑不住了，只想安静说两句话')
  assert.equal(quiet.some((b) => b.text.includes('灵感备忘')), false)
})

test('私聊熟络反差、不催睡说教硬禁令、统一称呼「你」与晚安不触发冷笑话', async () => {
  const raw = readFileSync(new URL('../../personas/rim.md', import.meta.url), 'utf8')
  assert.match(raw, /彻底禁止/)
  assert.match(raw, /严禁根据对方发的表情包角色外观去臆测对方的性别/)
  assert.match(raw, /稳定统一用「你」/)

  const env = createMockApi({ personaId: 'rim', initialSettings: { actionRate: 0, jokeCooldownTurns: 4 } })
  const privRule = env.rules[0]('private')
  assert.match(privRule, /更松弛、软乎/)
  assert.match(privRule, /彻底禁止再催睡觉/)
  assert.match(privRule, /严禁根据表情包外观臆测对方性别/)
  assert.match(privRule, /稳定统一用「你」/)

  const groupRule = env.rules[0]('social')
  assert.match(groupRule, /礼貌带点冷清/)

  // 词库保持 55 条且不再含生硬的「您」
  assert.equal(BUNDLED_JOKES.length, 55)
  assert.equal(BUNDLED_JOKES.some((j) => String(j.setup || '').includes('您') || String(j.punchline || '').includes('您')), false)

  // 「晚安」直接收尾，不应再触发棉被冷笑话候选
  const gn = await env.runPrompt('晚安', { chatId: 'private:gn-check' })
  assert.equal(gn.some((b) => b.text.includes('灵感备忘')), false)
})
