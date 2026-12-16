// 三层分级主动触达与记忆防复读：
//   1) L0 显式闹钟穿透 <close> 主动静音，且普通主动推送被拦截时立刻触发 onTurnEnd；
//   2) L0 言行绑定写入主人私聊系统规则（仅在 purpose + 小闹钟开启时）；
//   3) wrapUp 摘要保留（closeSec）与主动静音时长（proactiveMuteSec）解耦；
//   4) purpose.pending 消费即消账（即使模型写了【状态】待续也不会原地无限复读）；
//   5) purposeConfig 排程偏移与 pending 参数默认值；
//   6) 长期记忆自动召回软冷却（打破高频记忆正反馈雪球，不漏精确单条命中）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { normalize } from '../src/core/config.js'
import { createFakeDsh } from './helpers/fake-dsh.js'
import { createHub } from '../src/chat/hub.js'
import { createWrapUpController } from '../src/chat/wrap-up.js'
import { rulesText } from '../src/persona/personas.js'
import { createPurpose, purposeConfig } from '../src/purpose/module.js'
import {
  addPendingPurpose,
  applyPurposeOutcome,
  createPurposeState,
  normalizePurposeConfig,
  planNextFire,
} from '../src/purpose/engine.js'
import { createMemoryStore } from '../src/features/memory.js'

const OWNER = '10000001'
const BOT = '20000002'
const PRIV = `private:${OWNER}`
const HOUR = 3600_000
const MIN = 60_000
const noopLog = { info() {}, warn() {}, debug() {}, error() {} }

function pad2(n) {
  return String(n).padStart(2, '0')
}

function formatClock(at) {
  const d = new Date(at)
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

async function until(fn, timeout = 3000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (fn()) return
    await new Promise((r) => setTimeout(r, 10))
  }
  throw new Error('等待超时')
}

test('L0 小闹钟：穿透 <close> 主动静音；普通主动推送被拦截时立刻回执 onTurnEnd', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'aurabot-layering-l0-'))
  const prev = process.env.AURABOT_DATA_DIR
  const prevWs = process.env.AURABOT_WORKSPACE
  process.env.AURABOT_DATA_DIR = dir
  process.env.AURABOT_WORKSPACE = join(dir, 'ws')
  mkdirSync(join(dir, 'ws'), { recursive: true })
  const sent = []
  const cfg = normalize({
    enabled: true,
    dryRun: false,
    setupDone: true,
    botQQ: BOT,
    ownerQQ: OWNER,
    ownerName: '主人',
    workspaceDir: join(dir, 'ws'),
    allow: { private: [OWNER], groups: [] },
    merge: { waitSec: 0.02, maxSec: 1 },
    stickers: { enabled: false, autoChance: 0, collect: false },
    voice: { enabled: false, autoChance: 0 },
    files: { enabled: false },
    wrapUp: { enabled: true, closeSec: 43200, proactiveMuteSec: 7200, proactiveMute: true, replyDelaySec: 0.02 },
    speakUp: { awakeFrom: 0, awakeTo: 24, idleMinutes: 9999, maxPerDay: 0, reminderEnabled: true },
    ext: { purpose: { enabled: true, minMaterials: 0 } },
  })
  const fake = createFakeDsh({
    brain: async ({ text }) => {
      if (String(text).includes('先睡啦')) return '好 晚安\n<close>\n摘要：主人先睡了\n下次：问候早安'
      if (String(text).includes('过二十分钟喊你晾衣服')) return '到点啦，快去把衣服晾了吧！'
      return '嗯'
    },
  })
  const onebot = {
    async call(action, params) {
      if (action === 'send_private_msg') { sent.push(params); return { message_id: String(sent.length) } }
      return {}
    },
  }
  const hub = createHub({
    dsh: fake.ctx,
    getConfig: () => cfg,
    log: noopLog,
    onebot,
    stickers: { enabled: false, match: () => null, pickForReply: () => null, segmentFor: () => null, markUsed: () => {} },
    tts: {},
    random: () => 1,
  })
  fake.ctx.on('session/event', (session, event) => hub.onSessionEvent(session, event))
  t.after(() => {
    hub.dispose()
    fake.dispose()
    if (prev === undefined) delete process.env.AURABOT_DATA_DIR
    else process.env.AURABOT_DATA_DIR = prev
    if (prevWs === undefined) delete process.env.AURABOT_WORKSPACE
    else process.env.AURABOT_WORKSPACE = prevWs
    try { rmSync(dir, { recursive: true, force: true }) } catch {}
  })

  // 先触发 <close> 进入主动静音
  await hub.onMessage({
    post_type: 'message',
    message_type: 'private',
    sub_type: 'friend',
    self_id: Number(BOT),
    user_id: Number(OWNER),
    message_id: 1,
    sender: { user_id: Number(OWNER), nickname: '主人' },
    message: [{ type: 'text', data: { text: '先睡啦' } }],
  })
  await until(() => sent.length === 1)
  assert.equal(hub.proactiveMuted(PRIV), true, '收尾后应进入主动静音')

  // 普通主动推送（未带 bypassProactiveMute）被拦，但必须立刻通知 onTurnEnd
  let mutedTurn = null
  const turnsBefore = fake.turns.length
  await hub.pushToSession(
    { chatId: PRIV, kind: 'private', userId: OWNER, nickname: '主人' },
    [{ type: 'text', text: '【系统提醒】普通主动搭话' }],
    '',
    { onTurnEnd: (r) => { mutedTurn = r } },
  )
  assert.equal(fake.turns.length, turnsBefore, '普通主动推送在静音期间应被拦截')
  assert.equal(mutedTurn?.ok, false)
  assert.equal(mutedTurn?.muted, true, '被拦截时也必须立刻回执 onTurnEnd')

  // 设一条小闹钟并拨到已到期，purpose.tick() 必须穿透静音唤醒并成功发出
  const purpose = createPurpose({
    getConfig: () => cfg,
    setConfig: (next) => Object.assign(cfg, next),
    hub,
    log: noopLog,
    isMuted: () => false,
    mood: () => null,
    memory: () => ({ list: () => [] }),
    personaText: () => '',
    use: () => null,
    pet: () => null,
  })
  const added = purpose.addReminder(formatClock(Date.now() + HOUR), '过二十分钟喊你晾衣服')
  assert.equal(added.ok, true)
  const file = join(dir, 'purpose', 'reminders.json')
  const list = JSON.parse(readFileSync(file, 'utf8'))
  list[0].at = Date.now() - 1000
  list[0].nextAt = list[0].at
  list[0].expiresAt = Date.now() + 10 * MIN
  writeFileSync(file, JSON.stringify(list))

  await purpose.tick()
  await until(() => sent.length === 2)
  assert.match(JSON.stringify(sent[1]), /把衣服晾了吧/, '小闹钟必须穿透收尾静音正常触发')
  assert.equal(purpose.state().reminders.length, 0, '触发成功后应删除小闹钟')
})

test('L0 系统规则：仅主人私聊且目的引擎与小闹钟同时开启时注入 qq_set_reminder 绑定规则', () => {
  const onCfg = normalize({
    ownerName: '主人',
    speakUp: { reminderEnabled: true },
    ext: { purpose: { enabled: true } },
    wrapUp: { enabled: true, proactiveMute: true, proactiveMuteSec: 7200 },
  })
  const privOn = rulesText('private', onCfg)
  assert.match(privOn, /qq_set_reminder/, '开启时必须教模型在约定时间时调 qq_set_reminder')
  assert.match(privOn, /2 小时内你不会主动找他闲聊.*小闹钟仍会按时响/, '收尾规则需对齐真实静音时长并注明小闹钟不受限')

  const offReminder = rulesText('private', normalize({
    ownerName: '主人',
    speakUp: { reminderEnabled: false },
    ext: { purpose: { enabled: true } },
  }))
  assert.doesNotMatch(offReminder, /qq_set_reminder/)

  const offPurpose = rulesText('private', onCfg, { off: new Set(['purpose']) })
  assert.doesNotMatch(offPurpose, /qq_set_reminder/)

  const social = rulesText('social', onCfg)
  assert.doesNotMatch(social, /qq_set_reminder/, '群聊/非主人私聊不注入主人私聊小闹钟规则')
})

test('wrapUp 解耦：closeSec(12h) 保留摘要，proactiveMuteSec(2h) 到点解除主动静音', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aurabot-wrap-decouple-'))
  const store = new Map()
  let now = 1_000_000
  const ctrl = createWrapUpController({
    getConfig: () => ({
      wrapUp: { enabled: true, recap: true, questionGuard: false, proactiveMute: true, closeSec: 43200, proactiveMuteSec: 7200 },
    }),
    dataDir: (name) => join(dir, name),
    readJson: (f, fb) => (store.has(f) ? JSON.parse(store.get(f)) : fb),
    writeJson: (f, v) => { store.set(f, JSON.stringify(v)) },
    chatLogDays: () => [],
    chatLogOf: () => [],
    log: noopLog,
    now: () => now,
  })
  try {
    ctrl.apply(PRIV, { close: true, summary: '聊了明天的日程', resume: '问进度' }, '先忙去吧', { own: true })
    assert.equal(ctrl.proactiveMuted(PRIV), true)
    assert.equal(ctrl.stateOf(PRIV).closed, true)

    now += 1 * HOUR
    assert.equal(ctrl.proactiveMuted(PRIV), true, '1 小时内仍在主动静音窗内')

    now += 2 * HOUR // 累计 3 小时：超过 proactiveMuteSec(2h)，未超过 closeSec(12h)
    assert.equal(ctrl.proactiveMuted(PRIV), false, '超过 2 小时后主动静音解除')
    assert.equal(ctrl.stateOf(PRIV).closed, true, '12 小时内收尾摘要仍然保留供下次对话接续')
  } finally {
    ctrl.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('purpose.pending 消费即消账：即使备忘写【状态】待续也不会原地无限复读', () => {
  const now = Date.now()
  const config = normalizePurposeConfig({})
  const state = createPurposeState(now)
  const item = addPendingPurpose(state, { text: '看她晚上吃什么', kind: 'care', need: 'care', now, config })
  assert.equal(state.pending.length, 1)

  // 同义重复的【状态】待续：消费掉旧条，且不允许原地复活同一条
  applyPurposeOutcome(state, {
    now: now + MIN,
    config,
    outcome: 'sent',
    text: '晚上打算吃点什么呀？',
    memo: { purpose: '关心她晚上吃什么', kind: 'care', need: 'care', status: '待续', followUp: '看她晚上吃什么' },
    planned: { id: item.id, text: item.text, kind: 'care', need: 'care', fromPending: true },
  })
  assert.equal(state.pending.length, 0, '消费过的旧 pending 不得被相似待续原地复活')

  // 真正新的衍生待续：旧条消掉，只留新条
  const item2 = addPendingPurpose(state, { text: '问她电脑修没修好', kind: 'care', need: 'care', now, config })
  assert.equal(state.pending.length, 1)
  applyPurposeOutcome(state, {
    now: now + 2 * MIN,
    config,
    outcome: 'sent',
    text: '显卡后来修好了吗？',
    memo: { purpose: '问电脑情况', kind: 'care', need: 'care', status: '待续', followUp: '等她下周挑好新笔记本再看看配置' },
    planned: { id: item2.id, text: item2.text, kind: 'care', need: 'care', fromPending: true },
  })
  assert.equal(state.pending.length, 1)
  assert.match(state.pending[0].text, /新笔记本/)
})

test('purposeConfig 默认关闭星期偏移并收紧小时偏移与 pending 滞留期', () => {
  const c = purposeConfig({ ownerQQ: OWNER })
  assert.equal(c.weekdayMaxShiftHours, 0)
  assert.equal(c.hourMaxShiftMinutes, 60)
  assert.equal(c.pendingTtlDays, 2)
  assert.equal(c.pendingShareProbability, 0.25)

  // 验证 hourMaxShiftMinutes=0 时彻底跳过小时学习偏移
  const base = new Date(2026, 11, 16, 19, 0, 0).getTime()
  const replyHours = new Array(24).fill(0)
  replyHours[22] = 100
  const cfgNoHour = normalizePurposeConfig({
    gapMinMs: 30 * MIN,
    gapMaxMs: 30 * MIN,
    dailyMax: 20,
    quietStart: '23:30',
    quietEnd: '08:30',
    weekdayMaxShiftHours: 0,
    hourMaxShiftMinutes: 0,
  })
  const at = planNextFire({ now: base, config: cfgNoHour, lastRunAt: base, countToday: 1, replyHours, random: () => 0 })
  assert.equal(at, base + 30 * MIN, 'hourMaxShiftMinutes=0 时不应被推向 22 点')
})

test('长期记忆自动召回软冷却：泛查询下避免同一条死锁霸榜，单一精确查询仍可召回', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'aurabot-mem-cooldown-'))
  const prev = process.env.AURABOT_DATA_DIR
  process.env.AURABOT_DATA_DIR = dir
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const cfg = normalize({
    ownerQQ: OWNER,
    ownerName: '主人',
    memory: { enabled: true, recallMode: 'always', recallCount: 1, recallCooldownMinutes: 30, assoc: { enabled: false } },
  })
  const mem = createMemoryStore({
    dsh: { get: () => null, llm: { async *stream() {} } },
    getConfig: () => cfg,
    hub: { chatLogDays: () => [], chatLogOf: () => [], speakersOf: () => [] },
    log: noopLog,
  })
  t.after(() => {
    mem.close()
    if (prev === undefined) delete process.env.AURABOT_DATA_DIR
    else process.env.AURABOT_DATA_DIR = prev
    try { rmSync(dir, { recursive: true, force: true }) } catch {}
  })

  const chat = { kind: 'private', userId: OWNER, chatId: PRIV }
  mem.add({ text: '主人周末打算研究项目初稿结构', about: OWNER, aboutName: '主人', speaker: OWNER, importance: 0.7, source: 'auto', chatId: PRIV, saidAt: now - 3600_000 })
  mem.add({ text: '主人周末打算去买机械键盘轴体', about: OWNER, aboutName: '主人', speaker: OWNER, importance: 0.65, source: 'auto', chatId: PRIV, saidAt: now - 3600_000 })

  const hint1 = mem.recallHint(chat, '周末打算干嘛')
  assert.match(hint1, /项目初稿/, '首轮高分条先出现')

  const hint2 = mem.recallHint(chat, '周末打算干嘛')
  assert.match(hint2, /机械键盘/, '冷却期内泛查询应让位给另一条新鲜记忆')

  // 针对唯一命中记忆的精确查询：软降权不会硬过滤，仍能召回
  const hintExact = mem.recallHint(chat, '项目初稿怎么写')
  assert.match(hintExact, /项目初稿/, '精确命中单一记忆时不得因冷却而漏忆')

  // 超过冷却期（31 分钟后）恢复正常排序
  now += 31 * MIN
  const hintAfter = mem.recallHint(chat, '周末打算干嘛')
  assert.match(hintAfter, /项目初稿/, '超过冷却期后恢复原相关性排序')
})
