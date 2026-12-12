// B 站观察者扩展集成测试：把 extensions/bili-gzr 装进临时 dataDir，用 fake-dsh 起真实 host 验证：
// 1. 模块作为用户扩展启动（id=bili-gzr, version=2.0.0, 6 个工具, panel=true）
// 2. 首次启动自动无损迁移老 cfg.bili 到 ext['bili-gzr']，不删老配置
// 3. 密码字段 sessdata/biliJct 经宿主原生脱敏，走原生 /save 保存
// 4. 路由与规则/工具开关联动、panel.js 可编译
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, cpSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startMockOneBot } from './helpers/mock-onebot.js'
import { createFakeDsh } from './helpers/fake-dsh.js'

const OWNER = '10000001'
const BOT = '20000002'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const until = async (fn, ms = 10000) => {
  const t = Date.now()
  while (Date.now() - t < ms) {
    const v = await fn()
    if (v) return v
    await sleep(50)
  }
  throw new Error('等不到条件成立')
}

let mock, fake, api, dataDir
const ext = join(import.meta.dirname, '..', 'extensions', 'bili-gzr')
const call = async (path, body) => (await fake.call(path, body)).json()

before(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'aurabot-bili-gzr-ext-'))
  process.env.AURABOT_DATA_DIR = dataDir
  process.env.AURABOT_WORKSPACE = join(dataDir, 'ws')
  mock = await startMockOneBot({ selfId: BOT })
  writeFileSync(join(dataDir, 'config.json'), JSON.stringify({
    enabled: true, dryRun: true, setupDone: true, botQQ: BOT, ownerQQ: OWNER,
    allow: { private: [OWNER], groups: [] },
    group: { interjectChance: 0 },
    snowluma: { autoStart: false, autoAttach: false, httpUrl: mock.httpUrl, wsUrl: mock.wsUrl, httpToken: mock.token, wsToken: mock.token, dir: join(dataDir, 'no-snowluma') },
    voice: { engine: 'windows', autoChance: 0 }, stickers: { autoChance: 0 },
    bili: { enabled: true, cookie: 'SESSDATA=secret1234; bili_jct=csrf5678', perRun: 4 },
  }))
  const target = join(dataDir, 'modules', 'bili-gzr')
  const { execFileSync } = await import('node:child_process')
  execFileSync(process.execPath, [join(ext, 'scripts', 'install.mjs'), target], { stdio: 'pipe' })
  fake = createFakeDsh({ brain: async () => '好' })
  const host = await import('../src/host.js')
  api = host.apply(fake.ctx)
  await api.ready
  await fake.call('/onebot/reconnect')
  await until(() => mock.connected() > 0)
})

after(async () => {
  fake?.dispose()
  await mock?.close()
  rmSync(dataDir, { recursive: true, force: true })
  setTimeout(() => process.exit(0), 200).unref()
})

test('扩展作为用户模块跑起来：bili-gzr v2.0.0、6 个工具、有面板、无内置 bili', async () => {
  const list = (await call('/modules')).list
  const me = list.find((m) => m.id === 'bili-gzr')
  assert.ok(me, 'bili-gzr 出现在模块列表里')
  assert.equal(me.version, '2.0.0')
  assert.equal(me.running, 'user')
  assert.equal(me.error, '')
  assert.equal(me.builtin, false)
  assert.deepEqual(me.tools, ['bili_watch', 'bili_subscribe', 'bili_unsubscribe', 'bili_subs', 'qq_send_shot', 'qq_list_shots'])
  assert.equal(me.panel, true)
  assert.equal(list.some((m) => m.id === 'bili'), false, '内置 bili 不在模块列表里')
})

test('首次启动无损迁移老 cfg.bili 到 ext.bili-gzr 且密码字段经宿主脱敏', async () => {
  const cur = api.getConfig()
  assert.equal(cur.ext['bili-gzr'].enabled, true)
  assert.equal(cur.ext['bili-gzr'].perRun, 4)
  assert.equal(cur.ext['bili-gzr'].sessdata, 'secret1234')
  assert.equal(cur.ext['bili-gzr'].biliJct, 'csrf5678')
  assert.match(cur.bili.cookie, /SESSDATA=secret1234/, '老 cfg.bili 完好无损')

  const { publicConfig } = await import('../src/core/config.js')
  const pub = publicConfig(cur)
  assert.equal(pub.ext['bili-gzr'].sessdata, '')
  assert.equal(pub.ext['bili-gzr'].biliJct, '')
  assert.equal(pub.ext['bili-gzr'].sessdataSet, true)
  assert.equal(pub.ext['bili-gzr'].biliJctSet, true)
})

test('观察者的只读接口都通，无 posture 与 /config 路由', async () => {
  const st = await call('/ext/bili-gzr/bili/state')
  assert.equal(st.ok, true)
  assert.equal('posture' in st, false)
  assert.equal(st.account.isLogin, false)
  for (const path of ['/bili/subs', '/bili/seen', '/bili/report', '/bili/shots', '/models']) {
    assert.equal((await call('/ext/bili-gzr' + path)).ok, true, path)
  }
  assert.equal((await call('/ext/bili-gzr/bili/fav/folders')).ok, false)
  const noCfg = await call('/ext/bili-gzr/config')
  assert.equal(noCfg.ok, false)
  assert.match(noCfg.message, /没开/)
})

test('规则和工具跟着 ext.bili-gzr.enabled 与 subsOnly 联动', async () => {
  const on = fake.variables.get('aurabot_rules_private')()
  assert.match(on, /你会刷 B 站/)
  const tools = () => call('/modules/tools?as=owner&kind=private').then((r) => r.list.map((t) => t.name))
  assert.ok((await tools()).includes('bili_watch'))
  assert.ok((await tools()).includes('qq_send_shot'))

  await call('/save', { ext: { 'bili-gzr': { enabled: false } } })
  await until(() => !/你会刷 B 站/.test(fake.variables.get('aurabot_rules_private')()))
  assert.equal((await tools()).includes('bili_watch'), false)

  await call('/save', { ext: { 'bili-gzr': { enabled: true, subsOnly: true } } })
  const rules = await until(() => { const r = fake.variables.get('aurabot_rules_private')(); return /盯着几个 B 站 UP 主/.test(r) ? r : null })
  assert.doesNotMatch(rules, /bili_watch/)
  const names = await tools()
  assert.ok(names.includes('bili_subscribe'))
  assert.equal(names.includes('bili_watch'), false)
  assert.equal(names.includes('qq_send_shot'), false)
  await call('/save', { ext: { 'bili-gzr': { subsOnly: false } } })
})

test('panel.js 能拿到且能被 new Function 编译', async () => {
  const r = await fake.call('/modules/panel?id=bili-gzr')
  assert.equal(r.status, 200)
  const src = r.raw()
  assert.ok(src.length > 1000)
  const C = new Function('React', 'h', 'ui', 'call', src)({}, () => null, {}, () => Promise.resolve({}))
  assert.equal(typeof C, 'function', 'panel.js 要 return 一个组件')
})
