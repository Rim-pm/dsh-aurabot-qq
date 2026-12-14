import { test, describe, beforeEach, afterEach, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Script } from 'node:vm'
import { normalize, mergeFromPanel } from '../src/core/config.js'
import * as usage from '../src/core/usage.js'
import { BUDGET_PAUSED, isBudgetPaused, periodKeyOf, spendUSDOf, evaluateBudget, createBudgetGuard } from '../src/core/budget.js'
import { askModel, setBudgetPauseCheck } from '../src/core/llm.js'
import { startMockOneBot } from './helpers/mock-onebot.js'
import { createFakeDsh } from './helpers/fake-dsh.js'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function until(fn, ms = 10000) {
  const t = Date.now()
  while (Date.now() - t < ms) {
    const v = await fn()
    if (v) return v
    await sleep(50)
  }
  throw new Error('等不到条件成立')
}

describe('config.budget 归一化与默认隔离', () => {
  test('默认关闭，cost 保持不变；非法参数清洗并保证 hardPct > warnPct', () => {
    const base = normalize({})
    assert.deepEqual(base.cost, { offPeak: false, offPeakHolidays: [] })
    assert.deepEqual(base.budget, {
      enabled: false,
      monthlyUSD: 100,
      window: 'calendar',
      warnPct: 80,
      hardPct: 95,
      fallbackModel: { provider: '', model: '', reasoningEffort: 'low' },
      pauseBackgroundAtHard: true,
      blockChatAtHard: false,
      notifyOwner: true,
    })

    const messy = normalize({
      budget: {
        enabled: 'yes',
        monthlyUSD: -10,
        window: 'weekly',
        warnPct: 90,
        hardPct: 85,
        fallbackModel: { provider: ' gemini ', model: ' gemini-3.5-flash-lite ', reasoningEffort: 'turbo' },
        pauseBackgroundAtHard: 0,
        blockChatAtHard: true,
        notifyOwner: false,
      },
    })
    assert.equal(messy.budget.enabled, false)
    assert.equal(messy.budget.monthlyUSD, 1)
    assert.equal(messy.budget.window, 'calendar')
    assert.equal(messy.budget.warnPct, 90)
    assert.equal(messy.budget.hardPct, 91)
    assert.deepEqual(messy.budget.fallbackModel, { provider: 'gemini', model: 'gemini-3.5-flash-lite', reasoningEffort: 'low' })
    assert.equal(messy.budget.pauseBackgroundAtHard, true)
    assert.equal(messy.budget.blockChatAtHard, true)
    assert.equal(messy.budget.notifyOwner, false)

    const merged = mergeFromPanel(base, {
      budget: {
        enabled: true,
        monthlyUSD: 80,
        window: 'rolling30',
        warnPct: 75,
        hardPct: 90,
        fallbackModel: { provider: 'gemini', model: 'gemini-3.5-flash-lite', reasoningEffort: 'high' },
      },
    })
    assert.equal(merged.budget.enabled, true)
    assert.equal(merged.budget.window, 'rolling30')
    assert.equal(merged.budget.fallbackModel.reasoningEffort, 'high')
  })
})

describe('budget 纯计算与持久化守卫', () => {
  let dir
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'aurabot-budget-'))
    process.env.AURABOT_DATA_DIR = dir
    usage.initUsage()
  })
  afterEach(() => {
    setBudgetPauseCheck(null)
    usage.closeUsage()
    delete process.env.AURABOT_DATA_DIR
    rmSync(dir, { recursive: true, force: true })
  })

  test('calendar 与 rolling30 窗口、官方美元价、自定义人民币折算及部分报价', () => {
    const now = Date.parse('2026-12-14T10:00:00+08:00')
    assert.equal(periodKeyOf('calendar', now), '2026-12')
    assert.equal(periodKeyOf('rolling30', now), '2026-12-14')

    assert.deepEqual(spendUSDOf({ officialUSD: 12.5, officialMissing: 0 }), { spentUSD: 12.5, source: 'official', missingCalls: 0 })
    const customFx = spendUSDOf({ officialUSD: 3, officialMissing: 1, cost: 73.388 }, { pricingCurrency: '元', fx: { rates: { EUR: 1, CNY: 7.3388, USD: 1.099 } } })
    assert.equal(customFx.source, 'custom')
    assert.ok(Math.abs(customFx.spentUSD - 10.99) < 1e-6)
    assert.deepEqual(spendUSDOf({ officialUSD: 4.2, officialMissing: 2 }), { spentUSD: 4.2, source: 'official-partial', missingCalls: 2 })

    // 跨自然月对比：上月 11-28 与本月 12-10
    usage.recordUsage({ provider: 'google', model: 'gemini-3.5-flash-lite', usage: { inputTokens: 10_000_000, outputTokens: 0 }, at: Date.parse('2026-11-28T10:00:00+08:00') })
    usage.recordUsage({ provider: 'google', model: 'gemini-3.5-flash-lite', usage: { inputTokens: 20_000_000, outputTokens: 0 }, at: Date.parse('2026-12-10T10:00:00+08:00') })

    const cfgCal = normalize({ budget: { enabled: true, monthlyUSD: 10, window: 'calendar', warnPct: 50, hardPct: 90, fallbackModel: { provider: 'google', model: 'gemini-3.5-flash-lite' } } })
    const repCal = usage.usageReport({ range: 'month', now })
    const stCal = evaluateBudget(cfgCal, repCal, { now })
    assert.equal(stCal.level, 'warn')
    assert.ok(Math.abs(stCal.spentUSD - 6) < 1e-6)
    assert.equal(stCal.degradeModel, true)
    assert.equal(stCal.pauseBackground, false)

    const cfgRoll = normalize({ budget: { enabled: true, monthlyUSD: 10, window: 'rolling30', warnPct: 50, hardPct: 90 } })
    const repRoll = usage.usageReport({ range: '30', now })
    const stRoll = evaluateBudget(cfgRoll, repRoll, { now })
    assert.equal(stRoll.level, 'hard')
    assert.ok(Math.abs(stRoll.spentUSD - 9) < 1e-6)
    assert.equal(stRoll.pauseBackground, true)
  })

  test('createBudgetGuard 通知去重、重开不重复发、调高预算后重置、兜底模型不可用时不强切', async () => {
    const now = Date.parse('2026-12-14T10:00:00+08:00')
    let cfg = normalize({
      budget: {
        enabled: true,
        monthlyUSD: 10,
        window: 'calendar',
        warnPct: 80,
        hardPct: 95,
        fallbackModel: { provider: 'google', model: 'gemini-3.5-flash-lite', reasoningEffort: 'low' },
      },
    })
    const notices = []
    const makeGuard = () => createBudgetGuard({
      getConfig: () => cfg,
      getReport: (range) => usage.usageReport({ range, now }),
      onNotify: (st) => { notices.push(st.level) },
    })

    let guard = makeGuard()
    // 未达标不提醒也不降级
    usage.recordUsage({ provider: 'google', model: 'gemini-3.8-flash', usage: { inputTokens: 1_000_000, outputTokens: 0 }, at: now })
    assert.equal(guard.checkAndNotify(now).level, 'ok')
    assert.deepEqual(notices, [])
    assert.deepEqual(guard.overrideModel({ provider: 'google', model: 'gemini-3.8-flash' }), { provider: 'google', model: 'gemini-3.8-flash' })

    // 达到 80% 预警：发一次通知 + 切到兜底模型
    usage.recordUsage({ provider: 'google', model: 'gemini-3.8-flash', usage: { inputTokens: 10_000_000, outputTokens: 0 }, at: now })
    assert.equal(guard.checkAndNotify(now).level, 'warn')
    assert.equal(guard.checkAndNotify(now).level, 'warn')
    assert.deepEqual(notices, ['warn'])
    assert.equal(guard.overrideModel({ provider: 'google', model: 'gemini-3.8-flash' }, [{ provider: 'google', model: 'gemini-3.5-flash-lite' }], now).model, 'gemini-3.5-flash-lite')
    // 兜底模型不在 DSH 列表时，不强切
    assert.equal(guard.overrideModel({ provider: 'google', model: 'gemini-3.8-flash' }, [{ provider: 'google', model: 'gemini-3.8-flash' }], now).model, 'gemini-3.8-flash')

    // 重建 guard 读持久化状态，同周期不重复发 warn
    guard = makeGuard()
    assert.equal(guard.checkAndNotify(now).level, 'warn')
    assert.deepEqual(notices, ['warn'])

    // 达到 95% 硬熔断：发一次 hard 通知 + 暂停后台
    usage.recordUsage({ provider: 'google', model: 'gemini-3.8-flash', usage: { inputTokens: 2_000_000, outputTokens: 0 }, at: now })
    assert.equal(guard.checkAndNotify(now).level, 'hard')
    assert.equal(guard.shouldPauseBackground(now), true)
    assert.equal(guard.shouldBlockChat(now), false)
    assert.deepEqual(notices, ['warn', 'hard'])

    // 调高预算回到安全线以下（< 75%）自动解除并允许之后再报警
    cfg = normalize({ ...cfg, budget: { ...cfg.budget, monthlyUSD: 100 } })
    assert.equal(guard.syncConfig(now).level, 'ok')
    assert.equal(guard.shouldPauseBackground(now), false)
    cfg = normalize({ ...cfg, budget: { ...cfg.budget, monthlyUSD: 10 } })
    assert.equal(guard.syncConfig(now).level, 'hard')
    assert.deepEqual(notices, ['warn', 'hard', 'hard'])
  })

  test('askModel 熔断拦截后台任务，但放行 model-ping 与 allowDuringBudgetPause', async () => {
    let calls = 0
    const fakeDsh = {
      llm: {
        async *stream() {
          calls++
          yield { type: 'text-delta', text: 'ok' }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
        async resolveModelInfo() { return { inputModalities: ['text'], reasoningEfforts: null } },
      },
      get(name) { return name === 'llm' ? this.llm : null },
    }
    setBudgetPauseCheck(() => true)
    await assert.rejects(
      () => askModel(fakeDsh, { system: 's', text: 't', module: 'memory', model: { provider: 'p', model: 'm' } }),
      (err) => isBudgetPaused(err) && err.code === BUDGET_PAUSED,
    )
    assert.equal(calls, 0)

    assert.equal(await askModel(fakeDsh, { system: 's', text: 't', module: 'model-ping', model: { provider: 'p', model: 'm' } }), 'ok')
    assert.equal(await askModel(fakeDsh, { system: 's', text: 't', module: 'background', allowDuringBudgetPause: true, model: { provider: 'p', model: 'm' } }), 'ok')
    assert.equal(calls, 2)
  })
})

describe('hub + host 预算预警降级与硬熔断端到端', () => {
  const OWNER = '10000001'
  const BOT = '20000002'
  let mock, fake, api, dir, seq = 0

  const privMsg = (uid, t) => ({
    message_type: 'private',
    sub_type: 'friend',
    user_id: Number(uid),
    message_id: ++seq,
    sender: { user_id: Number(uid), nickname: '主人' },
    message: [{ type: 'text', data: { text: t } }],
  })
  const agentOf = (chatId) => {
    try { return fake.agents.get(JSON.parse(readFileSync(join(dir, 'sessions.json'), 'utf8')).chats[chatId]?.sessionId) } catch { return null }
  }
  const lastSel = (chatId) => agentOf(chatId)?.events.filter((x) => x.type === 'model/selection').at(-1)?.data || null

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'aurabot-budget-e2e-'))
    process.env.AURABOT_DATA_DIR = dir
    process.env.AURABOT_WORKSPACE = join(dir, 'ws')
    mock = await startMockOneBot({ selfId: BOT })
    writeFileSync(join(dir, 'config.json'), JSON.stringify({
      enabled: true, dryRun: false, setupDone: true, botQQ: BOT, ownerQQ: OWNER,
      allow: { private: [OWNER], groups: [] },
      chatModels: { privates: { [OWNER]: { provider: 'fake', model: 'm-owner', reasoningEffort: 'high' } } },
      usage: {
        pricing: {
          currency: 'USD',
          models: {
            'fake::m-owner': { provider: 'fake', in: 1, out: 2, cached: 0 },
            'fake::m-pdef': { provider: 'fake', in: 0.1, out: 0.2, cached: 0 },
          },
        },
      },
      budget: {
        enabled: true,
        monthlyUSD: 10,
        window: 'calendar',
        warnPct: 80,
        hardPct: 95,
        fallbackModel: { provider: 'fake', model: 'm-pdef', reasoningEffort: 'low' },
        pauseBackgroundAtHard: true,
        blockChatAtHard: true,
        notifyOwner: true,
      },
      snowluma: { autoStart: false, autoAttach: false, httpUrl: mock.httpUrl, wsUrl: mock.wsUrl, httpToken: mock.token, wsToken: mock.token, dir: join(dir, 'no-snowluma') },
      voice: { engine: 'windows', autoChance: 0 }, stickers: { autoChance: 0 },
      merge: { waitSec: 0.1, maxSec: 1 },
      modules: { bili: { enabled: false } },
    }))
    fake = createFakeDsh({ brain: async () => '嗯' })
    const host = await import('../src/host.js')
    api = host.apply(fake.ctx)
    await api.ready
    await fake.call('/onebot/reconnect')
    await until(() => mock.connected() > 0)
    await fake.call('/models')
  })

  after(async () => {
    fake?.dispose()
    await mock?.close()
    delete process.env.AURABOT_DATA_DIR
    delete process.env.AURABOT_WORKSPACE
    rmSync(dir, { recursive: true, force: true })
    setTimeout(() => process.exit(0), 200).unref()
  })

  test('超过预警线切兜底模型并通知；超过硬线停后台并阻断新对话', async () => {
    const chatId = `private:${OWNER}`
    mock.push(privMsg(OWNER, '第一句'))
    await until(() => lastSel(chatId)?.model === 'm-owner')
    assert.equal(lastSel(chatId).reasoningEffort, 'high')

    // 记入 $8.50 消耗（85% >= 80%）
    usage.recordUsage({ provider: 'fake', model: 'm-owner', chat: chatId, usage: { inputTokens: 8_500_000, outputTokens: 0 } })
    await until(() => mock.sent('send_private_msg').some((m) => JSON.stringify(m).includes('【预算预警】')))
    assert.equal(api.hub.modelFor({ kind: 'private', userId: OWNER, chatId }).model, 'm-pdef')

    const uRes = (await fake.call('/usage?range=month')).json()
    assert.equal(uRes.budget.level, 'warn')
    assert.equal(uRes.budget.degradeModel, true)

    mock.push(privMsg(OWNER, '预警后下一句'))
    await until(() => lastSel(chatId)?.model === 'm-pdef')
    assert.equal(lastSel(chatId).reasoningEffort, 'low')

    // 记入 $1.50 消耗（累计 $10.00 = 100% >= 95%）
    const turnsBefore = fake.turns.length
    usage.recordUsage({ provider: 'fake', model: 'm-owner', chat: chatId, usage: { inputTokens: 1_500_000, outputTokens: 0 } })
    await until(() => mock.sent('send_private_msg').some((m) => JSON.stringify(m).includes('【预算熔断】')))

    await assert.rejects(
      () => api.hub.runSystemTurn('diary', '写日记', 'test'),
      (err) => isBudgetPaused(err) && err.code === BUDGET_PAUSED,
    )

    mock.push(privMsg(OWNER, '熔断后发的消息'))
    await sleep(400)
    assert.equal(fake.turns.length, turnsBefore, 'blockChatAtHard=true 时新消息不再进模型')
  })
})

describe('面板：月预算护栏与本月用量契约', () => {
  function loadPanel() {
    const source = readFileSync(new URL('../client/client.js', import.meta.url), 'utf8')
    const marker = '    exports.apply = apply'
    assert.ok(source.includes(marker))
    const script = new Script(
      source.replace(marker, '    exports.panelTest = { Overview, UsageSummary, Model, BudgetCard }\n' + marker),
      { filename: 'client/client.js' },
    )
    let hook = 0
    const state = []
    const React = {
      reset() { hook = 0 },
      createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
      Fragment: 'fragment',
      Component: class {},
      useState(init) {
        const i = hook++
        if (!(i in state)) state[i] = typeof init === 'function' ? init() : init
        return [state[i], (v) => { state[i] = typeof v === 'function' ? v(state[i]) : v }]
      },
      useEffect(fn) { try { fn() } catch {} },
      useRef: (v) => ({ current: v === undefined ? null : v }),
      useCallback: (fn) => fn,
      useMemo: (fn) => fn(),
    }
    const env = {
      localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
      fetch: async () => ({ json: async () => ({ ok: true }) }),
      window: { __ModuleLoader__: { load(value) { env.loader = value } } },
      setInterval: () => 1,
      clearInterval: () => {},
      setTimeout: () => 1,
      clearTimeout: () => {},
    }
    script.runInNewContext(env)
    const { panelTest } = env.loader.factory(() => React)
    const expand = (node, depth = 0) => {
      if (node == null || typeof node !== 'object' || depth > 28) return node
      if (Array.isArray(node)) return node.map((n) => expand(n, depth))
      if (typeof node.type === 'function') {
        if (/^\s*class\s/.test(String(node.type))) return node
        const kids = [].concat(node.children ?? []).filter((c) => c !== undefined)
        const merged = Object.assign({}, node.props, kids.length || !node.props.children ? { children: kids.length ? kids : node.props.children } : {})
        return expand(node.type(merged), depth + 1)
      }
      return { type: node.type, props: node.props, children: expand(node.children, depth) }
    }
    const render = (comp, props) => {
      React.reset()
      return expand(panelTest[comp](props || {}))
    }
    return { render }
  }
  const textOf = (node) => (node == null || typeof node === 'boolean' ? '' : typeof node !== 'object' ? String(node) : Array.isArray(node) ? node.map(textOf).join('') : textOf(node.children))

  test('BudgetCard、Model、Overview 告警横幅与 UsageSummary 本月选项正常渲染', () => {
    const p1 = loadPanel()
    const budgetDraft = normalize({
      budget: {
        enabled: true,
        monthlyUSD: 100,
        window: 'calendar',
        warnPct: 80,
        hardPct: 95,
        fallbackModel: { provider: 'gemini', model: 'gemini-3.5-flash-lite', reasoningEffort: 'low' },
      },
    })
    const st = {
      config: budgetDraft,
      personas: [{ id: 'dafeiyu', name: '大肥鱼' }],
      onebot: { state: 'connected', login: {} },
      snowluma: { installed: false, running: false },
      mood: { value: 60, label: '平常' },
      stickers: { count: 0 },
      diary: { next: 0, last: null },
      speakUp: { count: 0 },
      stats: {},
      sessions: {},
      budget: { enabled: true, level: 'warn', spentUSD: 82.5, monthlyUSD: 100, pct: 82.5, degradeModel: true, fallbackModel: { provider: 'gemini', model: 'gemini-3.5-flash-lite' }, pauseBackground: false, blockChat: false },
    }
    const ovText = textOf(p1.render('Overview', { st, toast: () => {}, go: () => {} }))
    assert.match(ovText, /预算已达预警线/)
    assert.match(ovText, /\$82\.50 \/ \$100\.00/)

    const p2 = loadPanel()
    const mText = textOf(p2.render('Model', { st, draft: budgetDraft, setDraft: () => {}, toast: () => {} }))
    assert.match(mText, /月预算护栏与熔断/)
    assert.match(mText, /已预警降级/)
    assert.match(mText, /预警兜底模型/)
    assert.match(mText, /硬阈值暂停后台任务/)

    const src = readFileSync(new URL('../client/client.js', import.meta.url), 'utf8')
    assert.ok(src.includes("['month','本月']"))
  })
})
