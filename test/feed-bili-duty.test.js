// B 站刷视频这条线（duty.mjs）走信息投放群：日报摘要、刷完分享、顺手截图都应发到
// getFeedChatId() 解析出的 group:<群号>，没配投放群才回落主人私聊。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const initRoot = mkdtempSync(join(tmpdir(), 'aurabot-feed-bili-duty-init-'))
process.env.AURABOT_DATA_DIR = initRoot

const { createBili } = await import('../extensions/bili-gzr/lib/duty.mjs')
const { appendReport, dateKey } = await import('../extensions/bili-gzr/lib/report.mjs')

const OWNER = '10000001'
const GROUP = '1128591624'
const log = { info() {}, warn() {}, debug() {} }

function freshData() {
  const root = mkdtempSync(join(tmpdir(), 'aurabot-feed-bili-duty-'))
  process.env.AURABOT_DATA_DIR = root
  return (...p) => join(root, ...p)
}

function makeDeps(dataDir, { settingsOver = {}, configOver = {}, feedChatId = `group:${GROUP}` } = {}) {
  const sent = []
  const settings = {
    enabled: true, autoBrowse: false, dailyDigest: true, dailyDigestHour: 0, perRun: 1,
    shotChance: 1, shareToOwner: true, vision: true, ...settingsOver,
  }
  const config = {
    enabled: true, dryRun: false, ownerQQ: OWNER, ownerName: '主人',
    speakUp: { awakeFrom: 0, awakeTo: 0 },
    ...configOver,
  }
  return {
    sent,
    dataDir,
    getSettings: () => settings,
    getConfig: () => config,
    sendText: async (to, text) => { sent.push({ to, text }); return { message_id: '1' } },
    sendImage: async (to, src) => { sent.push({ to, image: src }); return { message_id: '2' } },
    getFeedChatId: () => feedChatId,
    log,
  }
}

test('日报摘要 maybeDigest：配了投放群就发到 group:<群号>', async () => {
  const dataDir = freshData()
  const deps = makeDeps(dataDir)
  const bili = createBili({ ...deps, api: {} })
  appendReport(dateKey(), [{ bvid: 'BV1aaaaaaaaa', title: '值得看的视频', up: 'UP', play: 1, tier: 'worth', why: '好看', feeling: '喜欢' }], { dir: dataDir('reports') })
  await bili.tick()
  assert.ok(deps.sent.length, '日报摘要应该发出去了')
  assert.equal(deps.sent[0].to, `group:${GROUP}`, '日报走投放群')
  assert.match(deps.sent[0].text, /日报|今天刷了/)
})

test('日报摘要 maybeDigest：没配投放群回落主人私聊', async () => {
  const dataDir = freshData()
  const deps = makeDeps(dataDir, { feedChatId: '' })
  const bili = createBili({ ...deps, api: {} })
  appendReport(dateKey(), [{ bvid: 'BV1aaaaaaaaa', title: '值得看的视频', up: 'UP', play: 1, tier: 'worth', why: '好看', feeling: '喜欢' }], { dir: dataDir('reports') })
  await bili.tick()
  assert.ok(deps.sent.length)
  assert.equal(deps.sent[0].to, `private:${OWNER}`, '回落主人私聊')
})

function browsing(feedChatId = `group:${GROUP}`) {
  const dataDir = freshData()
  const deps = makeDeps(dataDir, { feedChatId })
  const info = { bvid: 'BV1aaaaaaaaa', cid: 1, aid: 1, title: '猫的视频', duration: 60, author: 'UP', play: 100000 }
  const bili = createBili({
    ...deps,
    api: {
      view: async () => info, subtitle: async () => '文本字幕', comments: async () => [], danmakuText: async () => [],
      recommend: async () => [{ ...info }], search: async () => [], popular: async () => [],
      likeVideo: async () => ({}), favVideo: async () => ({}),
    },
    vision: async () => ({ text: '猫在吃饭', frames: [{ sec: 10, buf: Buffer.from('frame') }] }),
    thinkFn: async (prompt) => prompt.includes('挑 3 个')
      ? '["猫"]'
      : '[{"i":1,"tier":"worth","why":"可爱","feeling":"好可爱","share":"这个你会喜欢"}]',
  })
  return { bili, sent: deps.sent }
}

test('刷视频：分享 + 顺手截图都走投放群', async () => {
  const { bili, sent } = browsing(`group:${GROUP}`)
  const r = await bili.run({ force: true })
  assert.equal(r.ok, true, r.message)
  assert.equal(r.shared, 1, '分享了一条')
  assert.equal(r.shots, 1, '顺手发了张截图')
  assert.ok(sent.every((s) => s.to === `group:${GROUP}`), '分享和截图都发到投放群')
  assert.ok(sent.some((s) => s.image), '有一张截图')
  assert.ok(sent.some((s) => s.text && /这个你会喜欢/.test(s.text)), '分享文案也发到群里')
})

test('刷视频：没配投放群时分享 + 截图回落主人私聊', async () => {
  const { bili, sent } = browsing('')
  const r = await bili.run({ force: true })
  assert.equal(r.ok, true, r.message)
  assert.ok(sent.every((s) => s.to === `private:${OWNER}`), '回落主人私聊')
})
