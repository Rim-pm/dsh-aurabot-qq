// 存储层独立单测：原子写入、坏文件兜底、24h 窗口清理、JSONL 滚动截断与热读策略。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createOasStore } from '../lib/store.mjs'

function makeDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'oas-store-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return (...parts) => join(dir, ...parts)
}

test('store：原子写 state / black，不留 .tmp 残留', (t) => {
  const dataDir = makeDir(t)
  const store = createOasStore({ dataDir })
  store.state.seq = 5
  store.black.items.push({ id: 'bl1', scope: 'exact', sig: 's1' })
  assert.equal(store.saveState(), true)
  assert.equal(store.saveBlack(), true)

  const files = readdirSync(dataDir())
  assert.equal(files.some((name) => name.endsWith('.tmp')), false)
  assert.equal(JSON.parse(readFileSync(dataDir('state.json'), 'utf8')).seq, 5)
  assert.equal(JSON.parse(readFileSync(dataDir('blacklist.json'), 'utf8')).items[0].id, 'bl1')
})

test('store：坏 JSON 自动回退默认值，不抛异常', (t) => {
  const dataDir = makeDir(t)
  mkdirSync(dataDir(), { recursive: true })
  writeFileSync(dataDir('state.json'), '{not-json')
  writeFileSync(dataDir('blacklist.json'), '[]')

  const store = createOasStore({ dataDir })
  assert.equal(store.state.seq, 0)
  assert.deepEqual(store.state.doneSession, { active: {}, finished: {}, failed: {} })
  assert.deepEqual(store.black.items, [])
})

test('store：saveState 自动清理超过 24 小时的 recent 记录', (t) => {
  const dataDir = makeDir(t)
  const store = createOasStore({ dataDir })
  const now = 1_700_000_000_000
  store.state.recent.old = { lastAt: now - 25 * 3600_000 }
  store.state.recent.fresh = { lastAt: now - 1000 }
  store.saveState(now)

  assert.equal('old' in store.state.recent, false)
  assert.equal('fresh' in store.state.recent, true)
})

test('store：alerts / actions 超过上限时滚动保留最新条目', (t) => {
  const dataDir = makeDir(t)
  mkdirSync(dataDir(), { recursive: true })
  const store = createOasStore({ dataDir, maxAlerts: 3, maxActions: 2 })

  for (let i = 1; i <= 5; i++) store.appendAlert({ id: 'a' + i, seq: i })
  for (let i = 1; i <= 4; i++) store.appendAction({ id: 'c' + i, seq: i })

  assert.deepEqual(store.readAlerts().map((r) => r.seq), [3, 4, 5])
  assert.deepEqual(store.readActions().map((r) => r.seq), [3, 4])
  assert.equal(existsSync(dataDir('alerts.jsonl.tmp')), false)
})

test('store：readPolicyMap 每次热读磁盘，新增或改写立即可见', (t) => {
  const dataDir = makeDir(t)
  mkdirSync(dataDir(), { recursive: true })
  const store = createOasStore({ dataDir })
  assert.deepEqual(store.readPolicyMap(), {})

  writeFileSync(dataDir('instance-policy.json'), JSON.stringify({
    instances: { 御魂1: { actions: ['start'] } },
  }))
  assert.deepEqual(store.readPolicyMap(), { 御魂1: { actions: ['start'] } })
})
