import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

let api
let root
let snapDir
const put = (rel, text) => {
  const file = join(root, rel)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text)
}
const read = (rel) => readFileSync(join(root, rel), 'utf8')
const reset = () => {
  rmSync(root, { recursive: true, force: true })
  mkdirSync(root, { recursive: true })
  rmSync(snapDir, { recursive: true, force: true })
  mkdirSync(snapDir, { recursive: true })
}

before(async () => {
  root = mkdtempSync(join(tmpdir(), 'aurabot-snapshot-'))
  snapDir = mkdtempSync(join(tmpdir(), 'aurabot-snapshot-out-'))
  process.env.AURABOT_DATA_DIR = root
  process.env.AURABOT_SNAPSHOT_DIR = snapDir
  api = await import('../src/core/backup.js')
})

test('快照写到数据目录之外，并写 latest.json', async () => {
  reset()
  put('config.json', '{"a":1}')
  put('personas/x.md', '人设')
  const r = await api.createSnapshot({ version: '1.2.3', now: new Date('2026-12-04T12:34:56.789Z') })
  assert.equal(r.file.startsWith(snapDir), true, '快照必须在数据目录之外')
  assert.equal(r.name, 'aurabot-snapshot-20261204-123456-789.zip')
  assert.equal(r.files, 2)
  assert.equal(existsSync(r.file), true)
  const latest = JSON.parse(readFileSync(join(snapDir, 'latest.json'), 'utf8'))
  assert.equal(latest.file, r.file)
  assert.equal(api.latestSnapshotPath(), r.file)
  assert.deepEqual(api.listSnapshots().map((x) => x.name), [r.name])
})

test('同一毫秒重复快照不覆盖', async () => {
  reset()
  put('config.json', '{}')
  const now = new Date('2026-12-04T12:34:56.789Z')
  const a = await api.createSnapshot({ now })
  const b = await api.createSnapshot({ now })
  assert.notEqual(a.file, b.file)
  assert.equal(existsSync(a.file), true)
  assert.equal(existsSync(b.file), true)
})

test('diff 报出删除、修改、新增', async () => {
  reset()
  put('config.json', '{"a":1}')
  put('personas/x.md', '人设')
  put('chatlog/2026-12-04.jsonl', 'hello')
  const snap = await api.createSnapshot({ version: '1.2.3' })
  writeFileSync(join(root, 'config.json'), '{"a":2}')
  rmSync(join(root, 'personas/x.md'))
  put('test-output.json', '{}')
  const r = await api.diffBackup(snap.file)
  assert.equal(r.counts.deleted, 1)
  assert.equal(r.counts.modified, 1)
  assert.equal(r.counts.added, 1)
  assert.deepEqual(r.deleted.map((x) => x.rel), ['personas/x.md'])
  assert.deepEqual(r.modified.map((x) => x.rel), ['config.json'])
  assert.deepEqual(r.added.map((x) => x.rel), ['test-output.json'])
})

test('数据目录整个被删时，diff 把快照文件全算缺失但不创建目录', async () => {
  reset()
  put('config.json', '{}')
  put('personas/x.md', '人设')
  const snap = await api.createSnapshot()
  rmSync(root, { recursive: true, force: true })
  const r = await api.diffBackup(snap.file)
  assert.equal(r.counts.deleted, 2)
  assert.equal(existsSync(root), false, '比对不应替用户创建空数据目录')
})

test('快照可直接走现有 stageRestore 恢复', async () => {
  reset()
  put('config.json', '{"a":1}')
  put('personas/x.md', '人设')
  const snap = await api.createSnapshot()
  writeFileSync(join(root, 'config.json'), '{"a":2}')
  writeFileSync(join(root, 'personas/x.md'), '改坏了')
  const staged = await api.stageRestore(snap.file)
  assert.equal(staged.ok, true)
  api.applyPendingRestore(999)
  assert.equal(read('config.json'), '{"a":1}')
  assert.equal(read('personas/x.md'), '人设')
})

test('extractBackup 只解指定文件', async () => {
  reset()
  put('config.json', '{"a":1}')
  put('personas/x.md', '人设')
  put('other.txt', 'x')
  const snap = await api.createSnapshot()
  const out = mkdtempSync(join(tmpdir(), 'aurabot-extract-'))
  try {
    const r = await api.extractBackup(snap.file, out, { rels: ['personas/x.md'] })
    assert.equal(r.files, 1)
    assert.equal(readFileSync(join(out, 'personas/x.md'), 'utf8'), '人设')
    assert.equal(existsSync(join(out, 'config.json')), false)
  } finally {
    rmSync(out, { recursive: true, force: true })
  }
})

test('pruneSnapshots 只删旧快照，并清掉指向已删快照的 latest.json', async () => {
  reset()
  put('config.json', '{}')
  const a = await api.createSnapshot({ now: new Date('2026-12-04T12:00:00.000Z') })
  const b = await api.createSnapshot({ now: new Date('2026-12-04T12:01:00.000Z') })
  const c = await api.createSnapshot({ now: new Date('2026-12-04T12:02:00.000Z') })
  utimesSync(a.file, new Date(2026, 11, 4, 12, 0, 0), new Date(2026, 11, 4, 12, 0, 0))
  utimesSync(b.file, new Date(2026, 11, 4, 12, 1, 0), new Date(2026, 11, 4, 12, 1, 0))
  utimesSync(c.file, new Date(2026, 11, 4, 12, 2, 0), new Date(2026, 11, 4, 12, 2, 0))
  writeFileSync(join(snapDir, 'latest.json'), JSON.stringify({ file: a.file }))
  const { pruneSnapshots } = await import('../scripts/snapshot-prune.js')
  const r = pruneSnapshots(2)
  assert.equal(r.kept, 2)
  assert.equal(existsSync(a.file), false)
  assert.equal(existsSync(b.file), true)
  assert.equal(existsSync(c.file), true)
  assert.equal(existsSync(join(snapDir, 'latest.json')), false, '指针指向被删快照时一并清掉')
  assert.equal(api.latestSnapshotPath(), c.file, '指针没了就退到最新 zip')
})
