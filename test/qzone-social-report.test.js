// 空间互动的「今日日报」计数：/open/app/platforms 的 qzone.report 靠它。
// 锁三件事：跑过一轮就有 runs、按 kind 分开计数、跨天给 null 而不是昨天的数。
import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { writeJson } from '../src/core/store.js'
import { createQzoneSocial } from '../src/features/qzone-social.js'

let dataDir

const dayKey = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`

before(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'aurabot-qzone-report-'))
  process.env.AURABOT_DATA_DIR = dataDir
})

function makeSocial(overrides = {}) {
  const cfg = {
    enabled: true,
    dryRun: true,
    ownerQQ: '10001',
    ownerName: '主人',
    qzoneSocial: {
      enabled: true, replyOwn: false, commentFriends: false, maxPerDay: 10,
      friendChance: 1, ownerChance: 1, like: true, intervalMin: 30, ...overrides,
    },
  }
  const calls = []
  const onebot = {
    call: async (action) => {
      calls.push(action)
      if (action === 'get_qzone_feeds') {
        return {
          feeds: [{
            appid: 311, uin: 10002, key: 'feed-1', time: Math.floor(Date.now() / 1000),
            nickname: '好友', html: '<div>今天天气不错</div>',
          }],
        }
      }
      if (action === 'get_qzone_msg_detail') return { content: '今天天气不错', comments: [] }
      return {}
    },
  }
  const hub = { selfId: '20002', logChat() {}, runSystemTurn: async () => '好' }
  const log = { info() {}, warn() {}, debug() {} }
  return { social: createQzoneSocial({ getConfig: () => cfg, onebot, hub, log }), calls }
}

test('跑过一轮：report.runs 记 1，评论好友说说记到 post', async () => {
  const { social, calls } = makeSocial({ commentFriends: true })
  const r = await social.run({ force: true })
  assert.equal(r.ok, true)
  assert.ok(calls.includes('get_qzone_feeds'), '前置条件：真的逛了空间')

  const s = social.state()
  assert.ok(s.report, '跑过之后要给 report')
  assert.equal(s.report.date, dayKey())
  assert.equal(s.report.runs, 1)
  assert.equal(s.report.post, 1, '评论好友说说记到 post')
  assert.equal(s.report.reply, 0)
  assert.equal(s.report.like, 0)
  assert.ok(s.report.lastAt > 0)
})

test('今天没跑过：report 是 null，不是全 0', () => {
  writeJson(join(dataDir, 'qzone-social.json'), { day: '', count: 0, lastRun: 0, replied: {}, seen: [], history: [], report: null })
  const { social } = makeSocial()
  assert.equal(social.state().report, null)
})

test('跨天：昨天的 report 不能带今天日期', () => {
  writeJson(join(dataDir, 'qzone-social.json'), {
    day: '2000-01-01', count: 0, lastRun: 0, replied: {}, seen: [], history: [],
    report: { date: '2000-01-01', reply: 3, like: 5, post: 1, runs: 4, lastAt: 1 },
  })
  const { social } = makeSocial()
  assert.equal(social.state().report, null, '跨天必须 null，不能返回旧日报')
})
