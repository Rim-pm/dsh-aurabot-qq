import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { installV2, selectedMirrors, updatePlan } from '../src/core/update.js'
import { preflightV2 } from '../src/core/v2-preflight.js'

const pkg = { name: 'dsh-aurabot-qq', version: '1.3.3' }
const plan = { ok: true, newer: true, ...updatePlan({ latest: '2.0.0-beta.33', mirror: selectedMirrors({ mirror: 'ghfast' })[0] }) }

function home(t) {
  const host = realpathSync(mkdtempSync(join(tmpdir(), 'aurabot-preflight-')))
  t.after(() => rmSync(host, { recursive: true, force: true }))
  const base = join(host, 'plugins-data', 'aurabot')
  mkdirSync(base, { recursive: true })
  writeFileSync(join(base, 'config.json'), '{"persona":{"current":"dafeiyu"}}')
  return { host, base, env: { DSH_HOME: host } }
}

test('普通 V1 数据和 V2 自己留下的目录可以升级', async (t) => {
  const { base, env } = home(t)
  assert.deepEqual(await preflightV2(env), { ok: true })
  mkdirSync(join(base, 'v2', 'config'), { recursive: true })
  writeFileSync(join(base, 'v2', 'config', '.layout-v2'), '2\n')
  writeFileSync(join(base, 'v2', 'notes.txt'), '')
  assert.deepEqual(await preflightV2(env), { ok: true })
  rmSync(join(base, 'v2'), { recursive: true })
  mkdirSync(join(base, 'v2', 'data'), { recursive: true })
  mkdirSync(join(base, 'v2', 'logs'))
  assert.deepEqual(await preflightV2(env), { ok: true })
})

test('v2 目录里有用户自己的文件时不升级，说出是哪些文件', async (t) => {
  const { base, env } = home(t)
  mkdirSync(join(base, 'v2'))
  writeFileSync(join(base, 'v2', 'my-notes.txt'), '')
  const result = await preflightV2(env)
  assert.equal(result.ok, false)
  assert.match(result.message, /暂不升级.*不是 AuraBot 创建的文件（my-notes\.txt）/)
})

test('旧版布局留下的 v2 目录非空时不升级', async (t) => {
  const { base, env } = home(t)
  mkdirSync(join(base, 'config'))
  writeFileSync(join(base, 'config', '.layout-v2'), '2\n')
  mkdirSync(join(base, 'v2', 'data'), { recursive: true })
  assert.match((await preflightV2(env)).message, /未初始化的 v2 目录/)
})

test('数据目录经过软链接时不升级，并给出改用真实路径的办法', async (t) => {
  const { host, base, env } = home(t)
  const real = join(host, 'other-disk')
  mkdirSync(real)
  rmSync(base, { recursive: true })
  symlinkSync(real, base, process.platform === 'win32' ? 'junction' : 'dir')
  const result = await preflightV2(env)
  assert.equal(result.ok, false)
  assert.match(result.message, /软链接/)
  assert.ok(result.message.includes('AURABOT_DATA_DIR 设为真实路径 ' + real))
  assert.deepEqual(await preflightV2({ ...env, AURABOT_DATA_DIR: real }), { ok: true })
})

test('另一个 V2 实例占着数据时不升级，进程退出后留下的锁文件不挡升级', async (t) => {
  const { base, env } = home(t)
  const db = new DatabaseSync(join(base, '.v2-runtime.sqlite'))
  db.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE')
  assert.match((await preflightV2(env)).message, /另一个 DSH 正在运行/)
  db.close()
  assert.deepEqual(await preflightV2(env), { ok: true })
})

test('检查不通过时不下载、不安装，V1 保持原样', async (t) => {
  const { base, env } = home(t)
  mkdirSync(join(base, 'v2'))
  writeFileSync(join(base, 'v2', 'stray.bin'), '')
  const phases = []
  const result = await installV2({
    pkg, plan, report: (p) => phases.push(p.phase),
    preflight: () => preflightV2(env),
    prepare: () => assert.fail('不应下载'),
    runCli: () => assert.fail('不应安装'),
  })
  assert.equal(result.ok, false)
  assert.match(result.message, /stray\.bin/)
  assert.deepEqual(phases, ['check'])
})

test('升级预检只检查目标版本的目录', async t => {
  const { base, env } = home(t)
  for (const phase of ['canvas', 'dive', 'echo']) {
    assert.ok((await preflightV2(env, '2.0.0-' + phase + '.1')).ok)
    mkdirSync(join(base, phase))
    writeFileSync(join(base, phase, 'notes.txt'), 'keep')
    assert.equal((await preflightV2(env, '2.0.0-' + phase + '.1')).ok, false)
  }
})
