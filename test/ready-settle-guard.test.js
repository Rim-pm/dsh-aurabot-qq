// 治理层：插件启动后的收尾（社区模块迁移 / 备份恢复）要联网，可能比测试本身活得久。
// 以前 ready 只等模块启动，不等这些收尾：测试一结束就把 AURABOT_DATA_DIR 还原，
// 还在跑的迁移随后落一条告警，写进还原后的目录——也就是真实的 ~/.dsh。
// 社区库连不上时，每跑一次全量测试真实日志就多几十条「group-admin 没装上」。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createFakeDsh } from './helpers/fake-dsh.js'

// 列出目录下所有文件（相对路径），空目录返回 []
const filesUnder = (dir) => {
  if (!existsSync(dir)) return []
  const out = []
  const walk = (rel) => {
    for (const e of readdirSync(join(dir, rel), { withFileTypes: true })) {
      const r = rel ? join(rel, e.name) : e.name
      if (e.isDirectory()) walk(r)
      else out.push(r)
    }
  }
  walk('')
  return out.sort()
}

test('ready 之后还原数据目录，不再有任何启动收尾往还原后的目录写东西', { timeout: 20000 }, async (t) => {
  const outer = process.env.AURABOT_DATA_DIR
  const outerWorkspace = process.env.AURABOT_WORKSPACE
  // 哨兵：测试结束后 AURABOT_DATA_DIR 会被还原到它。真实场景里还原到的是未设置（= ~/.dsh），
  // 这里用临时目录代替，既能抓到泄漏，又不碰真实数据。
  const sentinel = mkdtempSync(join(tmpdir(), 'aurabot-ready-sentinel-'))
  const data = mkdtempSync(join(tmpdir(), 'aurabot-ready-'))
  t.after(() => {
    if (outer === undefined) delete process.env.AURABOT_DATA_DIR
    else process.env.AURABOT_DATA_DIR = outer
    if (outerWorkspace === undefined) delete process.env.AURABOT_WORKSPACE
    else process.env.AURABOT_WORKSPACE = outerWorkspace
    rmSync(sentinel, { recursive: true, force: true })
    rmSync(data, { recursive: true, force: true })
  })
  process.env.AURABOT_DATA_DIR = sentinel

  // setupDone: true 且没有迁移记录 → 启动时会去装群管；社区库地址是连不上的本机端口，必然失败
  process.env.AURABOT_DATA_DIR = data
  process.env.AURABOT_WORKSPACE = join(data, 'workspace')
  mkdirSync(process.env.AURABOT_WORKSPACE, { recursive: true })
  writeFileSync(join(data, 'config.json'), JSON.stringify({
    enabled: true, dryRun: true, setupDone: true, ownerQQ: '10001', botQQ: '20002',
    voice: { enabled: false }, snowluma: { autoStart: false, autoAttach: false, dir: join(data, 'no-snowluma') },
  }))
  const fake = createFakeDsh({ brain: async () => '' })
  const app = (await import('../src/host.js')).apply(fake.ctx)
  await app.ready
  // 和其他测试的 t.after 一样：一断言完就卸载、还原、删临时目录
  fake.dispose()
  rmSync(data, { recursive: true, force: true })
  process.env.AURABOT_DATA_DIR = sentinel
  delete process.env.AURABOT_WORKSPACE
  // 收尾若还在跑：社区库连不上时它会先重试一次（间隔 1 秒）才放弃，这里给足时间让它暴露
  await new Promise((done) => setTimeout(done, 3000))

  assert.deepEqual(filesUnder(sentinel), [], 'ready 之后还有启动收尾在跑，并且写到了还原后的数据目录')
  // 迁移确实尝试过（否则这条用例是空转）：告警应该在 ready 之前就落进了测试自己的日志
  assert.ok(fake.logs.some((line) => String(line).includes('没装上')), '迁移没有发生，用例没有覆盖到目标路径')
})
