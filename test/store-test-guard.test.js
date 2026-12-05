// 治理层：测试结束后被还原的数据目录，不能再被迟到的异步任务写进真实数据。
//
// 背景：很多测试在 t.after 里「还原 AURABOT_DATA_DIR + 删临时目录」，但插件里还有定时器 / 启动收尾
// 在跑（收尾状态落盘、人格种子、启动迁移……）。它们随后调 dataDir()，环境变量已经没了，
// 解析出来就是真实的 ~/.dsh/plugins-data/aurabot —— 每跑一次全量测试，真实数据目录就多几个文件。
// 守卫：node --test 下，数据目录离开过「本进程最初的默认目录」又落回来时，改指一个丢弃目录。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { dataDir, writeJson } from '../src/core/store.js'

const STORE_URL = new URL('../src/core/store.js', import.meta.url).href
const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'))
const restore = (t) => {
  const outer = { data: process.env.AURABOT_DATA_DIR, home: process.env.DSH_HOME }
  t.after(() => {
    for (const [key, value] of [['AURABOT_DATA_DIR', outer.data], ['DSH_HOME', outer.home]]) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  return outer
}

// 守卫状态是进程级且不可逆（离开过最初目录就一直记着），所以下面的用例有顺序：
// 先验证「未触发」，再验证「触发」；DSH_HOME 那条会离开最初目录，必须排在后面。
test('守卫只在 node --test 下生效，本文件正是被它跑的', () => {
  assert.equal(Boolean(process.env.NODE_TEST_CONTEXT), true)
})

test('从头到尾没改过环境变量：照常解析到默认目录', () => {
  // 本用例排在最前，前面的用例都没动过数据目录，所以此刻还没「离开过」
  assert.equal(dataDir('probe.json'), join(process.env.DSH_HOME || join(process.env.USERPROFILE || '', '.dsh'), 'plugins-data', 'aurabot', 'probe.json'))
})

test('离开过最初目录再落回来：改指丢弃目录', (t) => {
  restore(t)
  delete process.env.DSH_HOME
  delete process.env.AURABOT_DATA_DIR
  // 最初目录 = 本进程启动时的默认目录。这里只比对路径，绝不往里写
  const initial = dataDir('late.json')
  assert.ok(initial.endsWith(join('plugins-data', 'aurabot', 'late.json')), initial)
  assert.doesNotMatch(initial, /aurabot-test-discarded/, '还没离开过，不该改指')

  // 测试把数据目录指到自己的临时目录：照常读写
  const own = mkdtempSync(join(tmpdir(), 'aurabot-store-own-'))
  process.env.AURABOT_DATA_DIR = own
  assert.equal(dataDir('state.json'), join(own, 'state.json'))
  writeJson(dataDir('state.json'), { ok: 1 })
  assert.deepEqual(readJson(join(own, 'state.json')), { ok: 1 })

  // 测试结束还原：解析结果落回最初目录，守卫必须换成丢弃目录
  delete process.env.AURABOT_DATA_DIR
  const late = dataDir('late.json')
  assert.match(late, /aurabot-test-discarded/, `还原后应指到丢弃目录：${late}`)
  assert.notEqual(late, initial)
  // 丢弃目录里能正常落盘、不抛错
  writeJson(late, { late: true })
  assert.deepEqual(readJson(late), { late: true })
  // 最初目录里没有这个文件（只读检查）
  assert.equal(existsSync(initial), false)

  // 再把数据目录指回自己的：照常，不残留
  process.env.AURABOT_DATA_DIR = own
  assert.equal(dataDir('state.json'), join(own, 'state.json'))
  rmSync(own, { recursive: true, force: true })
})

test('用 DSH_HOME 另指隔离目录：不算「落回真实数据」，照常读写', (t) => {
  restore(t)
  delete process.env.AURABOT_DATA_DIR
  const home = mkdtempSync(join(tmpdir(), 'aurabot-store-home-'))
  process.env.DSH_HOME = home
  const file = dataDir('config.json')
  assert.equal(file, join(home, 'plugins-data', 'aurabot', 'config.json'))
  writeJson(file, { via: 'dsh-home' })
  assert.deepEqual(readJson(file), { via: 'dsh-home' })
  rmSync(home, { recursive: true, force: true })
})

test('线上（非 node --test）：环境变量怎么切都按实际值解析', () => {
  const home = mkdtempSync(join(tmpdir(), 'aurabot-store-live-home-'))
  const other = mkdtempSync(join(tmpdir(), 'aurabot-store-live-data-'))
  const script = `
    const { existsSync, rmSync } = await import('node:fs')
    const { dataDir, writeJson } = await import(${JSON.stringify(STORE_URL)})
    const home = ${JSON.stringify(home)}, other = ${JSON.stringify(other)}
    process.env.DSH_HOME = home
    delete process.env.AURABOT_DATA_DIR
    const first = dataDir('a.json')
    process.env.AURABOT_DATA_DIR = other
    dataDir('a.json')
    delete process.env.AURABOT_DATA_DIR
    const third = dataDir('a.json')
    writeJson(third, { real: true })
    console.log(JSON.stringify({ third, sameAsFirst: third === first, discarded: /aurabot-test-discarded/.test(third), written: existsSync(third) }))
    rmSync(home, { recursive: true, force: true }); rmSync(other, { recursive: true, force: true })
  `
  const env = { ...process.env, NODE_TEST_CONTEXT: '', AURABOT_DATA_DIR: '' }
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', env })
  assert.equal(r.status, 0, r.stderr)
  const out = JSON.parse(r.stdout.trim().split('\n').at(-1))
  assert.equal(out.discarded, false, '线上绝不能被导到丢弃目录')
  assert.equal(out.sameAsFirst, true, '线上还原环境变量后回到真实默认目录')
  assert.equal(out.written, true, '线上写入必须真的落盘')
  rmSync(home, { recursive: true, force: true })
  rmSync(other, { recursive: true, force: true })
})
