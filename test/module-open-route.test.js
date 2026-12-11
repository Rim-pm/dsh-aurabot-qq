import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createModules } from '../src/core/modules.js'
import { createOpenAppKit } from '../src/open-app/kit.js'

const base = '/aurabot/api/open/app'
const auth = { authorization: 'Bearer test-key' }
const bridge = { authorized: (req) => req.headers?.authorization === auth.authorization }
const send = (res, status, body) => { Object.assign(res, { status, body }) }
const ok = () => ({ ok: true })

function setup(t, builtins = [], extraCore = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'aurabot-module-open-route-'))
  const oldDir = process.env.AURABOT_DATA_DIR
  process.env.AURABOT_DATA_DIR = dir
  const core = { bridge: null, http: { send }, ...extraCore }
  let cfg = { bridge: { http: false } }
  const log = { child: () => log, info() {}, warn() {}, error() {} }
  const mods = createModules({
    ctx: {}, core, logger: log, version: 'test', builtins,
    getConfig: () => cfg, setConfig: (next) => { cfg = next },
  })
  t.after(() => {
    mods.dispose()
    if (oldDir === undefined) delete process.env.AURABOT_DATA_DIR
    else process.env.AURABOT_DATA_DIR = oldDir
    rmSync(dir, { recursive: true, force: true })
  })
  const userModule = (id, openNamespace) => {
    const folder = join(dir, 'modules', id)
    mkdirSync(folder, { recursive: true })
    writeFileSync(join(folder, 'index.mjs'), `export default {
      id: ${JSON.stringify(id)}, openNamespace: ${JSON.stringify(openNamespace)},
      setup(api) { return { add: api.openRoute } },
    }`)
  }
  const authorize = () => {
    core.bridge = bridge
    cfg.bridge.http = true
  }
  return { mods, userModule, authorize }
}

test('内置模块同步挂载根路由，鉴权读取后来赋值的 bridge', async (t) => {
  const { mods, authorize } = setup(t, [{ id: 'stickers', setup(api) {
    api.openRoute('  stickers///  ', ok)
    api.openRoute('/sticker/image', () => assert.fail('未鉴权不应调用 handler'), { binary: true })
  } }])
  const booted = mods.boot()
  assert.equal(mods.routeAccess(`${base}/stickers`), 'open')
  await booted
  assert.deepEqual(await mods.handle(`${base}/stickers`, { headers: auth }), {
    ok: false, code: 401, message: '开放接口没打开（面板「扩展」→ 联动）',
  })
  authorize()
  assert.deepEqual(await mods.handle(`${base}/stickers`, { headers: auth }), ok())
  assert.deepEqual(await mods.handle(`${base}/stickers`, {}), {
    ok: false, code: 401, message: '密钥不对（请求头 Authorization: Bearer 密钥）',
  })
  const res = {}
  assert.equal(await mods.handle(`${base}/sticker/image`, {}, res), undefined)
  assert.deepEqual(res, { status: 401, body: '' })
})

test('用户扩展注册到声明的命名空间或默认 id，拒绝冲突并在停止后撤销', async (t) => {
  const { mods, userModule, authorize } = setup(t)
  userModule('first', ' shared ')
  userModule('second', 'shared')
  userModule('default-ns')
  await mods.boot()
  authorize()
  const first = mods.use('first')
  const second = mods.use('second')
  const route = `${base}/shared/status`
  first.add('/status', ok)
  mods.use('default-ns').add('/status', ok)
  assert.throws(() => second.add('status/', ok), /已经被模块「first」占了/)
  assert.equal(mods.routeAccess(route), 'open')
  assert.deepEqual(await mods.handle(route, { headers: auth }), ok())
  assert.deepEqual(await mods.handle(`${base}/default-ns/status`, { headers: auth }), ok())
  assert.equal(mods.hasRoute(`${base}/status`), false)

  assert.equal(mods.stop('first'), true)
  assert.equal(mods.hasRoute(route), false)
  assert.equal((await mods.handle(route, { headers: auth })).moduleOff, true)
  assert.equal(typeof first.add('/status', ok), 'function')
  assert.equal(mods.hasRoute(route), false)
  second.add('/status', ok)
  assert.deepEqual(await mods.handle(route, { headers: auth }), ok())
})

test('拒绝保留或非法命名空间及非法子路径', async (t) => {
  const { mods, userModule } = setup(t)
  const reserved = ['overview', 'sticker', 'little-notes']
  const invalid = ['Upper', 'has space', 'has/slash']
  const namespaces = [...reserved, ...invalid]
  for (const [i, ns] of namespaces.entries()) userModule(`route-${i}`, ns)
  userModule('valid-ns')
  await mods.boot()

  for (const [i, ns] of namespaces.entries()) {
    assert.throws(() => mods.use(`route-${i}`).add('/status', ok), reserved.includes(ns) ? /命名空间已保留/ : /命名空间不合法/)
  }
  const { add } = mods.use('valid-ns')
  for (const path of [null, 12, '', ' / ', '/nested/../status', '/open/app/status', '/status?x', '/status#x', '/two words', '/./status', '/%2e%2e/status', '/bad\\path']) {
    assert.throws(() => add(path, ok), /开放接口子路径/)
  }
})

test('写接口共用注入的 kit，默认桶按模块隔离，且底座不下发到 api.core', async (t) => {
  const hostRoutes = new Map()
  const kit = createOpenAppKit({
    getConfig: () => ({ bridge: { http: true } }), getBridge: () => bridge, send,
    route: (path, handler) => hostRoutes.set(path, handler),
  })
  let scopedCore
  const { mods, userModule } = setup(t, [{ id: 'builtin', setup(api) {
    scopedCore = api.core
    api.openRoute('/write', ok, { write: true, json: false, max: 1 })
  } }], { openApp: kit, hub: { subagentFor: () => () => {} } })
  userModule('other')
  await mods.boot()
  mods.use('other').add('/write', ok, { write: true, json: false, max: 1 })
  assert.equal(scopedCore.openApp, undefined)
  assert.equal('openApp' in scopedCore, false)
  assert.equal(Reflect.ownKeys(scopedCore).includes('openApp'), false)
  assert.equal(Object.getOwnPropertyDescriptor(scopedCore, 'openApp'), undefined)
  assert.equal(Reflect.set(scopedCore, 'openApp', {}), false)

  kit.open('/probe', ok, { max: 1, bucket: 'builtin:/write' })
  const req = { method: 'POST', headers: auth, socket: { remoteAddress: '192.0.2.1' } }
  assert.deepEqual(await mods.handle(`${base}/write`, { ...req, method: 'GET' }), {
    ok: false, code: 400, message: '需要 POST 请求',
  })
  assert.deepEqual(await hostRoutes.get('/open/probe')(req), ok())
  const denied = await mods.handle(`${base}/write`, req)
  assert.deepEqual(denied, { ok: false, code: 429, message: '操作太频繁，请稍后再试', retryAfter: denied.retryAfter })
  assert.ok(denied.retryAfter >= 1 && denied.retryAfter <= 60)
  assert.deepEqual(await mods.handle(`${base}/other/write`, req), ok())
  assert.deepEqual(await mods.handle(`${base}/write`, { ...req, socket: { remoteAddress: '192.0.2.2' } }), ok())
})
