// Phase 3 离线单元测试：业务引擎（judge / dynamics / duty）与 index.mjs 模块装配、鉴权加固、独立存储。
import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let mod, dutyMod, dynMod, judgeMod, reportMod, seenMod

before(async () => {
  process.env.AURABOT_DATA_DIR = mkdtempSync(join(tmpdir(), 'aurabot-bili-gzr-p3-'))
  mod = (await import('../index.mjs')).default
  dutyMod = await import('../lib/duty.mjs')
  dynMod = await import('../lib/dynamics.mjs')
  judgeMod = await import('../lib/judge.mjs')
  reportMod = await import('../lib/report.mjs')
  seenMod = await import('../lib/seen.mjs')
})

function mkHarness({ ownerAll = true, hasHubAllOwner = true, level = 'full', settingsOver = {}, configOver = {}, hasVu = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'aurabot-gzr-harness-'))
  const modDir = join(dir, 'modules-data', 'bili-gzr')
  mkdirSync(modDir, { recursive: true })
  const settings = { ...mod.defaults, enabled: true, ...settingsOver }
  const cfg = { enabled: true, dryRun: true, ownerQQ: '10000001', ownerName: '主人', speakUp: { awakeFrom: 8, awakeTo: 23 }, ...configOver }
  const routes = new Map()
  const builders = []
  const timers = []
  const listeners = new Map()
  const rules = []
  const sentTexts = []
  const sentImages = []

  const api = {
    id: 'bili-gzr',
    config: () => cfg,
    settings: () => settings,
    saveSettings: (patch) => Object.assign(settings, patch),
    dataDir: (...parts) => {
      mkdirSync(modDir, { recursive: true })
      return join(modDir, ...parts)
    },
    log: { info() {}, debug() {}, warn() {} },
    on: (ev, fn) => {
      if (!listeners.has(ev)) listeners.set(ev, [])
      listeners.get(ev).push(fn)
    },
    rule: (fn) => rules.push(fn),
    tool: (fn) => builders.push(fn),
    defineTool: (def) => def,
    every: (_ms, _fn, name) => timers.push(name),
    route: (path, fn) => routes.set(path, fn),
    sendText: async (chatId, text) => { sentTexts.push({ chatId, text }); return { message_id: 'sim-1' } },
    sendImage: async (chatId, src) => { sentImages.push({ chatId, src }); return { message_id: 'sim-2' } },
    sendSegments: async () => ({ message_id: 'sim-3' }),
    think: async () => '',
    ask: async () => '',
    lazy: () => null,
    use: (id) => (id === 'video-understand' && hasVu ? { understand: async () => ({ transcript: 'vu text' }) } : null),
    has: (id) => false,
    core: {
      hub: hasHubAllOwner
        ? { turnHasOwner: () => true, turnSendersAllOwner: () => ownerAll, feedChatId: () => '' }
        : { turnHasOwner: () => true },
      local: {},
      listModels: async () => [{ provider: 'p', model: 'm', name: 'M', vision: true }],
      media: { ffmpegPath: () => '' },
      http: { body: async (req) => req.body || {}, query: (req) => req.query || {}, send: (_res, code, body) => ({ code, body }) },
    },
  }

  const exports = mod.setup(api)
  const chat = { kind: 'private', userId: '10000001', chatId: 'private:10000001' }
  return { dir, settings, cfg, routes, builders, timers, listeners, rules, sentTexts, sentImages, chat, level, exports }
}

test('index.mjs：装配路线、定时任务、无 /config 死路由、导出 diaryShots', () => {
  const h = mkHarness()
  for (const p of ['/models', '/bili/state', '/bili/subs', '/bili/sub/add', '/bili/sub/update', '/bili/sub/del', '/bili/subs/check', '/bili/account', '/bili/run', '/bili/seen', '/bili/report', '/bili/fav/folders', '/bili/shots', '/bili/shot/image', '/bili/shot/delete']) {
    assert.ok(h.routes.has(p), `缺少路由 ${p}`)
  }
  for (const dead of ['/config', '/config/save', '/bili/replies', '/bili/danmaku/state', '/bili/danmaku/send']) {
    assert.equal(h.routes.has(dead), false, `不应再有死路由 ${dead}`)
  }
  assert.ok(h.timers.includes('刷B站'))
  assert.ok(h.timers.includes('订阅B站动态'))
  assert.equal(typeof h.exports.diaryShots, 'function')
  assert.equal(h.exports.diaryShots().root, join(h.dir, 'modules-data', 'bili-gzr', 'shots'))
})

test('index.mjs：bili_subscribe / bili_unsubscribe 使用 turnSendersAllOwner + level=full 鉴权', async () => {
  // 场景1：turnHasOwner=true 但 turnSendersAllOwner=false（群混聊借权）必须拒绝
  const mixed = mkHarness({ ownerAll: false, hasHubAllOwner: true, level: 'social' })
  const mixedTools = mixed.builders[0]({ chat: mixed.chat, level: 'social', sessionId: 's1' })
  assert.match((await mixedTools.find((t) => t.name === 'bili_subscribe').execute({ who: '42' })).message, /只有主人/)
  assert.match((await mixedTools.find((t) => t.name === 'bili_unsubscribe').execute({ who: '42' })).message, /只有主人/)

  // 场景2：宿主没有 turnSendersAllOwner 时兜底 level === 'full'
  const fallbackDeny = mkHarness({ hasHubAllOwner: false, level: 'social' })
  const fbTools = fallbackDeny.builders[0]({ chat: fallbackDeny.chat, level: 'social', sessionId: 's2' })
  assert.match((await fbTools.find((t) => t.name === 'bili_subscribe').execute({ who: '42' })).message, /只有主人/)
  assert.match((await fbTools.find((t) => t.name === 'qq_send_shot').execute({})).message, /只给主人/)
})

test('index.mjs：model hook 同时拦 system:bili 与 system:ext-bili-gzr', () => {
  const h = mkHarness({ settingsOver: { browseModel: { provider: 'p', model: 'cheap' } } })
  const hook = h.listeners.get('model')[0]
  assert.deepEqual(hook({}, { chatId: 'system:bili' }), { provider: 'p', model: 'cheap' })
  assert.deepEqual(hook({}, { chatId: 'system:ext-bili-gzr' }), { provider: 'p', model: 'cheap' })
  assert.equal(hook({}, { chatId: 'private:1' }), undefined)
})

test('dynamics：订阅独立存 subs.json，风控空列表不推进游标，AI 过滤与失败拆发', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aurabot-gzr-dyn-'))
  const dataDir = (...p) => { mkdirSync(dir, { recursive: true }); return join(dir, ...p) }
  const sent = []
  let feed = [{ id: '100', kind: 'word', text: '旧动态', author: 'UP', images: [] }]
  const fakeApi = {
    card: async (mid) => ({ mid, name: '官方号' }),
    dynamicFeed: async () => feed,
  }
  const settings = { ...mod.defaults, enabled: true, aiFilter: true, subDigest: true, subForwardImages: false }
  const subs = dynMod.createSubs({
    dataDir,
    getSettings: () => settings,
    getConfig: () => ({ enabled: true, dryRun: false, ownerQQ: '10000001', ownerName: '主人' }),
    sendText: async (to, text) => { sent.push({ to, text }); return { message_id: '1' } },
    sendImage: async () => ({ message_id: '2' }),
    ask: async () => JSON.stringify([{ i: 1, keep: true, level: 3, title: '开服维护', points: ['送十连'], why: '福利' }]),
    log: { info() {}, debug() {}, warn() {} },
    api: fakeApi,
  })

  const added = await subs.subscribe('123456', ['lottery'])
  assert.equal(added.ok, true, added.message)
  assert.ok(existsSync(dataDir('subs.json')), '订阅写入独立 subs.json')
  assert.equal(JSON.parse(readFileSync(dataDir('subs.json'), 'utf8')).items[0].mid, '123456')

  // B 站返回空列表（风控降级）时绝不推进游标，fails +1
  feed = []
  await subs.poll({ force: true })
  assert.equal(subs.list()[0].cursor, '100')
  assert.equal(subs.list()[0].fails, 1)

  // 有新动态时通过 AI 过滤并推送
  feed = [
    { id: '100', kind: 'word', text: '旧动态', author: 'UP', images: [] },
    { id: '101', kind: 'word', text: '维护公告', author: 'UP', images: [] },
  ]
  const res = await subs.poll({ force: true })
  assert.equal(res.pushed, 1)
  assert.equal(sent.length, 1)
  assert.match(sent[0].text, /开服维护/)
  assert.equal(subs.list()[0].cursor, '101')
  assert.equal(subs.list()[0].fails, 0)
})

test('duty：无字幕走 video-understand 软依赖、推荐流回退热门、点赞收藏日上限与无 csrf 跳过', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aurabot-gzr-duty-'))
  const dataDir = (...p) => join(dir, ...p)
  const sent = []
  let likeCalls = 0
  let favCalls = 0
  const fakeApi = {
    recommend: async () => { throw new Error('recommend down') },
    popular: async () => [
      { bvid: 'BV1aaaaaaaaa', aid: 1, title: '视频A', author: 'UP', play: 1000 },
      { bvid: 'BV1bbbbbbbbb', aid: 2, title: '视频B', author: 'UP', play: 2000 },
    ],
    view: async ({ bvid }) => ({ bvid, aid: bvid === 'BV1aaaaaaaaa' ? 1 : 2, cid: 9, title: bvid === 'BV1aaaaaaaaa' ? '视频A' : '视频B', author: 'UP', play: 2000, desc: '简介' }),
    subtitle: async () => '',
    comments: async () => [],
    danmakuText: async () => [],
    likeVideo: async () => { likeCalls++; return { ok: true } },
    favVideo: async () => { favCalls++; return { ok: true } },
  }
  const settings = {
    ...mod.defaults,
    enabled: true,
    perRun: 2,
    like: true,
    maxLikesPerDay: 1,
    maxFavsPerDay: 1,
    favWorthFolderId: 10,
    favOkFolderId: 20,
    transcribe: true,
    shotChance: 0,
  }
  const bili = dutyMod.createBili({
    dataDir,
    getSettings: () => settings,
    getConfig: () => ({ enabled: true, dryRun: false, ownerQQ: '10000001', ownerName: '主人' }),
    getCookie: () => 'SESSDATA=s; bili_jct=csrf',
    sendText: async (to, text) => { sent.push({ to, text }); return { message_id: '1' } },
    sendImage: async () => ({ message_id: '2' }),
    thinkFn: async () => JSON.stringify([
      { i: 1, tier: 'worth', why: '很棒', feeling: '赞', share: '快看', remember: '' },
      { i: 2, tier: 'worth', why: '也不错', feeling: '好', share: '', remember: '' },
    ]),
    getVideoUnderstand: () => ({ understand: async () => ({ transcript: '语音转写字幕' }) }),
    log: { info() {}, debug() {}, warn() {} },
    api: fakeApi,
  })

  const r = await bili.run({ force: true })
  assert.equal(r.ok, true)
  assert.equal(r.watched, 2)
  assert.equal(likeCalls, 1, '受 maxLikesPerDay=1 限制，第 2 条不发请求')
  assert.equal(favCalls, 1, '受 maxFavsPerDay=1 限制，第 2 条不发请求')
  assert.equal(sent.length, 1)
  assert.ok(existsSync(dataDir('seen.json')))
  assert.ok(existsSync(dataDir('state.json')))
  assert.equal(bili.reportOf().count, 2, 'worth 有转写证据支持，两条都进日报')

  // 确认 state 不再含 posture / comments / replies
  const st = bili.state()
  assert.equal('posture' in st, false)
  assert.equal('comments' in st, false)
  assert.equal(st.seenTotal, 2)
})

test('duty：没有字幕和画面证据时 worth 降级为 ok；没有 bili_jct 跳过点赞收藏', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aurabot-gzr-downgrade-'))
  const dataDir = (...p) => join(dir, ...p)
  let wrote = 0
  const bili = dutyMod.createBili({
    dataDir,
    getSettings: () => ({ ...mod.defaults, enabled: true, perRun: 1, like: true, favWorthFolderId: 1, favOkFolderId: 2, shotChance: 0 }),
    getConfig: () => ({ enabled: true, dryRun: false, ownerQQ: '10000001' }),
    getCookie: () => 'SESSDATA=only_sess',
    sendText: async () => ({ message_id: '1' }),
    sendImage: async () => ({ message_id: '2' }),
    thinkFn: async () => JSON.stringify([{ i: 1, tier: 'worth', why: '猜的', feeling: '还行', share: '分享' }]),
    log: { info() {}, debug() {}, warn() {} },
    api: {
      recommend: async () => [{ bvid: 'BV1ccccccccc', aid: 3, title: '无字幕', author: 'UP', play: 100 }],
      view: async () => ({ bvid: 'BV1ccccccccc', aid: 3, cid: 9, title: '无字幕', author: 'UP', play: 100 }),
      subtitle: async () => '',
      comments: async () => [],
      danmakuText: async () => [],
      likeVideo: async () => { wrote++; return { ok: true } },
      favVideo: async () => { wrote++; return { ok: true } },
    },
  })
  const r = await bili.run({ force: true })
  assert.equal(r.ok, true)
  assert.equal(wrote, 0)
  assert.equal(bili.seenList().items[0].tier, 'ok', '无证据 worth 强制降级为 ok')
})

test('judge：超时立即 abort 底层请求，不空等', async () => {
  let aborted = false
  const j = judgeMod.createJudge({
    getSettings: () => ({ aiFilter: true, aiFilterTimeoutSec: 0.05 }),
    ask: ({ signal }) => new Promise((_res, rej) => {
      signal.addEventListener('abort', () => { aborted = true; rej(new Error('aborted')) })
    }),
    log: { debug() {} },
  })
  const out = await j.judge({ mid: '1', name: 'UP' }, [{ id: '1', kind: 'word', text: '测试超时', images: [] }])
  assert.equal(aborted, true)
  assert.equal(out[0].by, 'fail')
  assert.equal(out[0].keep, true, 'fail-open 保留不吞动态')
})
