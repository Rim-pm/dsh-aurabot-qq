// B 站订阅推送走信息投放群：getFeedChatId 提供投放群时用它，否则回落主人私聊。
import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let dyn
const OWNER = '10000001'
const GROUP = '1128591624'

before(async () => {
  process.env.AURABOT_DATA_DIR = mkdtempSync(join(tmpdir(), 'aurabot-feed-bili-'))
  dyn = await import('../extensions/bili-gzr/lib/dynamics.mjs')
})

const item = (id, text = '正文') => ({
  id, kind: 'draw', text, author: 'A', mid: '161775300', pubTs: 0, title: '',
  images: [], bvid: '', live: null, forward: false, lottery: false,
  url: `https://www.bilibili.com/opus/${id}`,
})

function makeEngine({ feed, getFeedChatId }) {
  const dir = mkdtempSync(join(tmpdir(), 'aurabot-feed-bili-case-'))
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'subs.json'), JSON.stringify({ version: 1, items: [{ mid: '161775300', name: 'A' }] }), 'utf8')
  const sent = []
  const settings = { enabled: true, subGapSec: 0, subMaxPerPoll: 3, subForwardImages: false }
  const cfg = { enabled: true, dryRun: false, ownerQQ: OWNER }
  const engine = dyn.createSubs({
    dataDir: (...p) => join(dir, ...p),
    getSettings: () => settings,
    getConfig: () => cfg,
    sendText: async (to, text) => { sent.push({ to, text }); return { message_id: '1' } },
    sendImage: async (to, src) => { sent.push({ to, src }); return { message_id: '2' } },
    getFeedChatId,
    log: { info() {}, warn() {}, debug() {} },
    api: { dynamicFeed: feed, card: async (mid) => ({ mid, name: 'A' }), searchUser: async () => [], dynamicAuthor: async () => ({ mid: '161775300', name: 'A' }) },
    sleep: async () => {},
  })
  return { engine, sent }
}

test('配了投放群：订阅动态推到 group:<群号>，不发主人私聊', async () => {
  let items = [item('100')]
  const { engine, sent } = makeEngine({
    feed: async () => items,
    getFeedChatId: () => `group:${GROUP}`,
  })
  await engine.poll({ force: true })
  items = [item('101', '新公告'), item('100')]
  await engine.poll({ force: true })
  assert.ok(sent.length, '应该发出去了')
  assert.ok(sent.every((s) => s.to === `group:${GROUP}`), '全部发到投放群')
})

test('没配投放群：回落主人私聊 private:<ownerQQ>', async () => {
  let items = [item('100')]
  const { engine, sent } = makeEngine({
    feed: async () => items,
  })
  await engine.poll({ force: true })
  items = [item('101', '新公告'), item('100')]
  await engine.poll({ force: true })
  assert.ok(sent.length)
  assert.ok(sent.every((s) => s.to === `private:${OWNER}`), '回落主人私聊')
})

test('getFeedChatId 抛错也不影响推送（回落私聊）', async () => {
  let items = [item('100')]
  const { engine, sent } = makeEngine({
    feed: async () => items,
    getFeedChatId: () => { throw new Error('boom') },
  })
  await engine.poll({ force: true })
  items = [item('101', '新公告'), item('100')]
  await engine.poll({ force: true })
  assert.ok(sent.every((s) => s.to === `private:${OWNER}`))
})
