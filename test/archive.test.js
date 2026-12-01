import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

let archive
let backup
let root
const put = (rel, text) => {
  const file = join(root, rel)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text)
}

const reset = () => {
  rmSync(root, { recursive: true, force: true })
  mkdirSync(root, { recursive: true })
}

before(async () => {
  root = mkdtempSync(join(tmpdir(), 'aurabot-archive-'))
  process.env.AURABOT_DATA_DIR = root
  archive = await import('../src/core/archive.js')
  backup = await import('../src/core/backup.js')
})

test('首次归档：对象入库、写快照、head 指向它', async () => {
  reset()
  put('config.json', '{"a":1}')
  put('personas/x.md', '人设')
  put('logs/a.log', '不进')
  const r = await archive.runArchive({ version: '1.0.0', now: new Date('2026-11-01T03:30:00Z') })
  assert.equal(r.date, '2026-11-01')
  assert.equal(r.files, 2, 'logs 不进归档')
  assert.equal(r.objects, 2)
  assert.equal(r.reused, 0)
  assert.equal(archive.latestSnapshot().date, '2026-11-01')
  assert.deepEqual(archive.listSnapshots(), ['2026-11-01'])
  assert.equal(archive.archiveStatus().headDate, '2026-11-01')
})

test('内容寻址去重：未变更的文件第二天直接复用，不新增对象', async () => {
  const r = await archive.runArchive({ version: '1.0.0', now: new Date('2026-11-02T03:30:00Z') })
  assert.equal(r.date, '2026-11-02')
  assert.equal(r.files, 2)
  assert.equal(r.objects, 0, '内容没变，不应新增对象')
  assert.equal(r.reused, 2)
  assert.equal(archive.archiveStatus().objects, 2)
})

test('增量：改动一个文件只新增一个新对象', async () => {
  put('config.json', '{"a":2}')
  const r = await archive.runArchive({ version: '1.0.0', now: new Date('2026-11-03T03:30:00Z') })
  assert.equal(r.date, '2026-11-03')
  assert.equal(r.files, 2)
  assert.equal(r.objects, 1, '只 config 变了，新增 1 个对象')
  assert.equal(r.reused, 1)
  assert.equal(archive.archiveStatus().objects, 3)
})

test('新增文件：新增对应对象', async () => {
  put('diaries/2026-11-03.md', '日记')
  const r = await archive.runArchive({ version: '1.0.0', now: new Date('2026-11-04T03:30:00Z') })
  assert.equal(r.files, 3)
  assert.equal(r.objects, 1)
  assert.equal(r.reused, 2)
})

test('合并：清掉无快照引用的孤儿对象，不丢有引用的', async () => {
  const before = archive.archiveStatus().objects
  const orphan = createHash('sha256').update('孤儿').digest('hex')
  writeFileSync(join(root, 'archive', 'objects', orphan), '孤儿内容')
  const c = await archive.compactArchive()
  assert.equal(c.removed, 1, '清掉孤儿')
  assert.equal(c.kept, before, '有引用的全部保留')
  assert.equal(archive.archiveStatus().objects, before)
  assert.equal(existsSync(join(root, 'archive', 'objects', orphan)), false)
})

test('整体导出：合成无冗余 zip，可直接 stageRestore 恢复', async () => {
  const exported = await archive.exportArchive({ version: '1.0.0', now: new Date('2026-11-05T03:30:00Z') })
  assert.ok(existsSync(exported.file))
  assert.equal(exported.name.startsWith('aurabot-archive-'), true)
  const staged = await backup.stageRestore(exported.file)
  assert.equal(staged.ok, true)
  assert.ok(staged.files >= 3)
  backup.applyPendingRestore(999)
})

test('记忆库按加锁快照归档，SHM 不进包', async () => {
  reset()
  put('memories.json', '记忆内容')
  put('memory.sqlite-shm', 'shm 不进')
  const r = await archive.runArchive({ now: new Date('2026-11-10T03:30:00Z') })
  assert.equal(r.files, 1, '只有 memories.json 进归档，shm 被排除')
  assert.deepEqual(archive.latestSnapshot().files.map((f) => f.rel), ['memories.json'])
})

test('市场模块只记名字不打包', async () => {
  reset()
  put('config.json', '{}')
  put('modules/pet/.aurabot-source.json', '{}')
  put('modules/pet/module.json', '{}')
  const r = await archive.runArchive({ now: new Date('2026-11-11T03:30:00Z') })
  assert.equal(r.files, 1, '市场模块代码不进归档')
  assert.deepEqual(archive.latestSnapshot().market, ['pet'])
})
