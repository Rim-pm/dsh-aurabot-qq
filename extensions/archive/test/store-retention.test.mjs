// 离线单测：内容寻址去重、自定义目录与自递归防护、GFS 留存淘汰、孤儿 GC、按日期导出（含真实 stageRestore 验证）与零耦合检查。

import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

let root, dataRoot, archiveDir, store, retention, backup

const put = (rel, text) => {
  const file = join(dataRoot, rel)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text)
}

const reset = () => {
  rmSync(dataRoot, { recursive: true, force: true })
  rmSync(archiveDir, { recursive: true, force: true })
  mkdirSync(dataRoot, { recursive: true })
}

before(async () => {
  root = mkdtempSync(join(tmpdir(), 'aurabot-archive-store-'))
  process.env.AURABOT_DATA_DIR = join(root, 'backup-sandbox')
  mkdirSync(process.env.AURABOT_DATA_DIR, { recursive: true })
  dataRoot = join(root, 'data')
  archiveDir = join(dataRoot, 'archive')
  store = await import('../lib/store.mjs')
  retention = await import('../lib/retention.mjs')
  backup = await import('../../../src/core/backup.js')
})

test('零耦合检查：extensions/archive/lib 与 scripts 不含 __lib / globalThis.aurabot / ../../src', () => {
  for (const sub of ['lib', 'scripts']) {
    const dir = join(import.meta.dirname, '..', sub)
    for (const name of readdirSync(dir)) {
      const src = readFileSync(join(dir, name), 'utf8')
      assert.equal(src.includes('__lib'), false, `${sub}/${name} 不得包含 __lib`)
      assert.equal(src.includes('globalThis.aurabot'), false, `${sub}/${name} 不得引用 globalThis.aurabot`)
      assert.equal(/\.\.\/\.\.\/src\//.test(src), false, `${sub}/${name} 不得引用 ../../src/`)
    }
  }
})

test('内容寻址去重、增量变更、市场模块只记名、excludeMedia 与自定义内部目录防自递归', async () => {
  reset()
  put('config.json', '{"v":1}')
  put('personas/rim.md', '人设内容')
  put('imagegen/big.png', '大图片')
  put('logs/app.log', '不进归档')
  put('memory.sqlite-shm', 'shm 不进')
  put('modules/pet/.aurabot-source.json', '{}')
  put('modules/pet/index.js', 'console.log(1)')

  const innerArchive = join(dataRoot, 'custom-archive-store')
  const r1 = await store.runArchive({
    dataRoot,
    archiveDir: innerArchive,
    version: '1.0.0',
    now: new Date('2026-11-01T03:45:00Z'),
  })
  assert.equal(r1.date, '2026-11-01')
  assert.equal(r1.files, 3, 'logs、shm、市场模块均被排除')
  assert.equal(r1.objects, 3)
  assert.equal(r1.reused, 0)
  assert.deepEqual(store.latestSnapshot(innerArchive).market, ['pet'])

  // 第二天内容没变，完全复用，且 innerArchive 自身不会自递归扫入
  const r2 = await store.runArchive({
    dataRoot,
    archiveDir: innerArchive,
    version: '1.0.0',
    now: new Date('2026-11-02T03:45:00Z'),
  })
  assert.equal(r2.files, 3)
  assert.equal(r2.objects, 0)
  assert.equal(r2.reused, 3)

  // 第三天开启 excludeMedia 并修改 config.json
  put('config.json', '{"v":2}')
  const r3 = await store.runArchive({
    dataRoot,
    archiveDir: innerArchive,
    excludeMedia: true,
    version: '1.0.0',
    now: new Date('2026-11-03T03:45:00Z'),
  })
  assert.equal(r3.files, 2, 'excludeMedia 跳过 imagegen')
  assert.equal(r3.objects, 1)
  assert.equal(r3.reused, 1)
})

test('按日期导出历史快照：既能导最新也能导指定老日期，且产出通过宿主 stageRestore 校验', async () => {
  reset()
  put('config.json', '{"version":"day1"}')
  put('notes.txt', '第一天')
  await store.runArchive({ dataRoot, archiveDir, version: '1.0.0', now: new Date('2026-11-01T03:45:00Z') })

  put('config.json', '{"version":"day2"}')
  put('notes.txt', '第二天')
  await store.runArchive({ dataRoot, archiveDir, version: '1.0.0', now: new Date('2026-11-02T03:45:00Z') })

  const outDir = join(root, 'exports')
  const expDay1 = await store.exportArchive({
    archiveDir,
    targetDir: outDir,
    dataRoot,
    date: '2026-11-01',
    version: '1.0.0',
    now: new Date('2026-11-05T00:00:00Z'),
  })
  assert.equal(expDay1.date, '2026-11-01')
  assert.equal(existsSync(expDay1.file), true)

  // 走真实宿主 stageRestore 验证 zip 结构与清单兼容性
  const staged = await backup.stageRestore(expDay1.file)
  assert.equal(staged.ok, true)
  assert.equal(staged.files, 2)
  assert.equal(readFileSync(join(process.env.AURABOT_DATA_DIR, '.restore', 'config.json'), 'utf8'), '{"version":"day1"}')
  assert.equal(readFileSync(join(process.env.AURABOT_DATA_DIR, '.restore', 'notes.txt'), 'utf8'), '第一天')
  backup.cancelRestore()

  // 找不到指定日期时给出明确错误
  await assert.rejects(() => store.exportArchive({ archiveDir, targetDir: outDir, date: '2026-01-01' }), /找不到/)
})

test('GFS 留存规划与 pruneSnapshots 自动淘汰旧快照并回收孤儿对象', async () => {
  // 构造跨月、跨周、连续日子的日期集合
  const dates = [
    '2026-01-05', '2026-01-12', '2026-01-20',
    '2026-02-02', '2026-02-15',
    '2026-03-01', '2026-03-02', '2026-03-03', '2026-03-04',
  ]
  const plan = retention.planRetention(dates, { keepDaily: 2, keepWeekly: 2, keepMonthly: 2 })
  assert.equal(plan.keep.includes('2026-03-04'), true, '最新日期必留')
  assert.equal(plan.keep.includes('2026-03-03'), true, '最近 2 天必留')
  assert.equal(plan.keep.includes('2026-02-15'), true, '最近 2 月中 2 月最新一天保留')
  assert.equal(plan.keep.includes('2026-01-20'), false, '超出 keepMonthly=2 的 1 月应被淘汰')
  assert.equal(plan.drop.includes('2026-01-20'), true)

  // 三个保留数全为 0 时全部保留
  const keepAll = retention.planRetention(dates, { keepDaily: 0, keepWeekly: 0, keepMonthly: 0 })
  assert.equal(keepAll.drop.length, 0)
  assert.equal(keepAll.keep.length, dates.length)

  // 实盘执行 pruneSnapshots：淘汰旧快照后，只有旧快照引用的对象被 GC，新快照引用的保留
  reset()
  put('config.json', '{"day":"old"}')
  await store.runArchive({ dataRoot, archiveDir, now: new Date('2026-01-10T03:00:00Z') })
  put('config.json', '{"day":"mid"}')
  await store.runArchive({ dataRoot, archiveDir, now: new Date('2026-02-10T03:00:00Z') })
  put('config.json', '{"day":"new"}')
  await store.runArchive({ dataRoot, archiveDir, now: new Date('2026-03-10T03:00:00Z') })

  const orphanHash = createHash('sha256').update('orphan-bytes').digest('hex')
  writeFileSync(join(archiveDir, 'objects', orphanHash), 'orphan-bytes')

  const pruned = await store.pruneSnapshots(archiveDir, { keepDaily: 1, keepWeekly: 1, keepMonthly: 1 })
  assert.deepEqual(pruned.droppedSnapshots, ['2026-01-10', '2026-02-10'])
  assert.equal(pruned.keptSnapshots, 1)
  assert.equal(pruned.removedObjects, 3, '2 个旧快照独享对象 + 1 个孤儿对象都被回收')
  assert.equal(pruned.keptObjects, 1, '最新快照的对象完好保留')
  assert.deepEqual(store.listSnapshots(archiveDir), ['2026-03-10'])
})
