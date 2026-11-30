// 信息投放群保存：合法群号写入、非法群号整次拒绝、空串=不设投放群。
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createFakeDsh } from './helpers/fake-dsh.js'

let fake, app, dir
const GROUP = '1128591624'
const save = async body => (await fake.call('/save', body)).json()
const snapshot = () => structuredClone(app.getConfig())

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'aurabot-feed-save-'))
  process.env.AURABOT_DATA_DIR = dir
  process.env.AURABOT_WORKSPACE = join(dir, 'workspace')
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ enabled: false, dryRun: true, setupDone: true,
    ownerQQ: '10000001', botQQ: '20000002', voice: { enabled: false },
    snowluma: { autoStart: false, autoAttach: false, dir: join(dir, 'no-snowluma') } }))
  fake = createFakeDsh({ brain: async () => { throw new Error('配置保存不应触发对话') } })
  app = (await import('../src/host.js')).apply(fake.ctx)
  await app.ready
})
after(async () => { fake?.dispose(); await app?.dispose?.(); rmSync(dir, { recursive: true, force: true }) })

test('合法投放群号写入，非法群号整次拒绝', async () => {
  let r = await save({ feed: { enabled: true, groupId: GROUP } })
  assert.notEqual(r.ok, false)
  assert.equal(app.getConfig().feed.enabled, true)
  assert.equal(app.getConfig().feed.groupId, GROUP)

  const before = snapshot()
  r = await save({ feed: { enabled: true, groupId: '群1128591624' }, dryRun: !before.dryRun })
  assert.equal(r.code, 'invalid_feed_group')
  assert.deepEqual(app.getConfig(), before)
})

test('清空群号 = 不设投放群（回落主人私聊）', async () => {
  const r = await save({ feed: { enabled: false, groupId: '' } })
  assert.notEqual(r.ok, false)
  assert.equal(app.getConfig().feed.groupId, '')
  assert.equal(app.getConfig().feed.enabled, false)
})
