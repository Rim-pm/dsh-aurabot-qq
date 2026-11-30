// B 站订阅推送走信息投放群：hub 提供 feedChatId 时用它，否则回落主人私聊。
import './helpers/bili-lib.js'
import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let dyn
let normalize
let dataDir
const OWNER = '10000001'
const GROUP = '1128591624'

before(async () => {
  process.env.AURABOT_DATA_DIR = mkdtempSync(join(tmpdir(), 'aurabot-feed-bili-'))
  dyn = await import('../extensions/bili-observer/bili/dynamics.js')
  ;({ normalize } = await import('../src/core/config.js'))
  ;({ dataDir } = await import('../src/core/store.js'))
})

const reset = () => rmSync(dataDir('bili-subs.json'), { force: true })
const item = (id, text = '正文') => ({
  id, kind: 'draw', text, author: 'A', mid: '161775300', pubTs: 0, title: '',
  images: [], bvid: '', live: null, forward: false, lottery: false,
  url: `https://www.bilibili.com/opus/${id}`,
})

function makeEngine({ cfg, feed, hubExtra = {} }) {
  const state = { cfg: normalize({ enabled: true, dryRun: false, ownerQQ: OWNER, ...cfg }) }
  const sent = []
  const engine = dyn.createSubs({
    getConfig: () => state.cfg,
    setConfig: (fn) => { state.cfg = normalize(typeof fn === 'function' ? fn(state.cfg) : fn) },
    hub: {
      sendText: async (to, text) => { sent.push({ to, text }); return { message_id: '1' } },
      sendImage: async (to, src) => { sent.push({ to, image: src }); return { message_id: '2' } },
      ...hubExtra,
    },
    log: { info() {}, warn() {}, debug() {} },
    api: { dynamicFeed: feed, card: async (mid) => ({ mid, name: 'A' }), searchUser: async () => [], dynamicAuthor: async () => ({ mid: '161775300', name: 'A' }) },
    sleep: async () => {},
  })
  return { engine, state, sent }
}

test('配了投放群：订阅动态推到 group:<群号>，不发主人私聊', async () => {
  reset()
  let items = [item('100')]
  const { engine, sent } = makeEngine({
    cfg: { bili: { enabled: true, subs: [{ mid: '161775300', name: 'A' }], subGapSec: 0 }, feed: { enabled: true, groupId: GROUP } },
    feed: async () => items,
    hubExtra: { feedChatId: () => `group:${GROUP}` },
  })
  await engine.poll({ force: true })
  items = [item('101', '新公告'), item('100')]
  await engine.poll({ force: true })
  assert.ok(sent.length, '应该发出去了')
  assert.ok(sent.every((s) => s.to === `group:${GROUP}`), '全部发到投放群')
})

test('没配投放群：回落主人私聊 private:<ownerQQ>', async () => {
  reset()
  let items = [item('100')]
  const { engine, sent } = makeEngine({
    cfg: { bili: { enabled: true, subs: [{ mid: '161775300', name: 'A' }], subGapSec: 0 } },
    feed: async () => items,
    // hub 没提供 feedChatId（旧宿主）：回落私聊
  })
  await engine.poll({ force: true })
  items = [item('101', '新公告'), item('100')]
  await engine.poll({ force: true })
  assert.ok(sent.length)
  assert.ok(sent.every((s) => s.to === `private:${OWNER}`), '回落主人私聊')
})

test('hub.feedChatId 抛错也不影响推送（回落私聊）', async () => {
  reset()
  let items = [item('100')]
  const { engine, sent } = makeEngine({
    cfg: { bili: { enabled: true, subs: [{ mid: '161775300', name: 'A' }], subGapSec: 0 } },
    feed: async () => items,
    hubExtra: { feedChatId: () => { throw new Error('boom') } },
  })
  await engine.poll({ force: true })
  items = [item('101', '新公告'), item('100')]
  await engine.poll({ force: true })
  assert.ok(sent.every((s) => s.to === `private:${OWNER}`))
})
