import assert from 'node:assert/strict'
import { mkdtempSync, rmdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { createOpenAppKit } from '../src/open-app/kit.js'
import { createOpenAppFallback } from '../src/open-app/fallback.js'

const dataDir = mkdtempSync(join(tmpdir(), 'aurabot-open-app-kit-'))
process.env.AURABOT_DATA_DIR = dataDir
after(() => rmdirSync(dataDir))

const ok = () => ({ ok: true })
const auth = { authorization: 'Bearer test-key' }
const bridge = { authorized: (req) => req.headers?.authorization === auth.authorization }

function setup({ getBridge = () => bridge, getConfig = () => ({ bridge: { http: true } }) } = {}) {
  const routes = new Map()
  const send = (res, status, body) => {
    res.status = status
    res.body = body
  }
  const kit = createOpenAppKit({
    getBridge,
    getConfig,
    send,
    route(path, handler, opts) { routes.set(path, { handler, opts }) },
  })
  const call = async (path, req) => {
    const { handler, opts } = routes.get(path)
    assert.deepEqual(opts, { skipHostCheck: true })
    const res = {}
    const body = await handler(req, res)
    // 与宿主 answer() 一样，由路由包装层将返回的对象写成 HTTP 200。
    if (body !== undefined) send(res, 200, body)
    return res
  }
  return { ...kit, call }
}

test('bridge 与联动开关在请求时读取', async () => {
  let currentBridge = null
  let http = false
  const kit = setup({ getBridge: () => currentBridge, getConfig: () => ({ bridge: { http } }) })
  const req = { headers: auth }
  kit.open('/info', ok)
  assert.equal(kit.authorized(req), false)
  assert.deepEqual(await kit.call('/open/info', req), {
    status: 200,
    body: { ok: false, code: 401, message: '开放接口没打开（面板「扩展」→ 联动）' },
  })
  currentBridge = bridge
  http = true
  assert.equal(kit.authorized(req), true)
  assert.deepEqual(await kit.call('/open/info', req), { status: 200, body: ok() })
  assert.deepEqual(await kit.call('/open/info', {}), {
    status: 200,
    body: { ok: false, code: 401, message: '密钥不对（请求头 Authorization: Bearer 密钥）' },
  })
})

test('二进制接口未鉴权时直接发送 HTTP 401 空响应', async () => {
  const kit = setup()
  kit.open('/app/image', () => assert.fail('未鉴权时不能调用 handler'), { binary: true })
  assert.deepEqual(await kit.call('/open/app/image', {}), { status: 401, body: '' })
})

test('openWrite 先鉴权，再校验 POST 和 JSON，最后占用限流配额', async () => {
  const kit = setup()
  kit.openWrite('/app/write', ok, { max: 1 })
  assert.equal((await kit.call('/open/app/write', { method: 'GET' })).body.code, 401)
  assert.deepEqual((await kit.call('/open/app/write', { method: 'GET', headers: auth })).body, {
    ok: false, code: 400, message: '需要 POST 请求',
  })
  assert.deepEqual((await kit.call('/open/app/write', {
    method: 'POST', headers: { ...auth, 'content-type': 'text/plain' },
  })).body, { ok: false, code: 400, message: '需要 POST JSON 请求' })
  assert.deepEqual((await kit.call('/open/app/write', {
    method: 'POST', headers: { ...auth, 'content-type': 'Application/JSON; charset=utf-8' },
  })).body, ok())

  kit.openWrite('/app/backup/create', ok, { json: false })
  assert.deepEqual((await kit.call('/open/app/backup/create', { method: 'POST', headers: auth })).body, ok())
})

test('限流按 IP 与桶隔离，窗口到期后释放配额', async (t) => {
  let now = 1_000
  t.mock.method(Date, 'now', () => now)
  const kit = setup()
  const first = { headers: auth, socket: { remoteAddress: '192.0.2.1' } }
  const second = { headers: auth, connection: { remoteAddress: '192.0.2.2' } }
  const limited = kit.guard(ok, { bucket: 'first', max: 2, rateMessage: '请稍等' })
  const other = kit.guard(ok, { bucket: 'second', max: 2 })

  assert.deepEqual(await limited(first), ok())
  now += 10_000
  assert.deepEqual(await limited(first), ok())
  assert.deepEqual(await limited(first), { ok: false, code: 429, message: '请稍等', retryAfter: 50 })
  assert.deepEqual(await limited(second), ok())
  assert.deepEqual(await other(first), ok())
  now += 50_000
  assert.deepEqual(await limited(first), ok())
})

test('open 默认不限流，openWrite 默认每分钟允许十次', async () => {
  const kit = setup()
  const req = { method: 'POST', headers: { ...auth, 'content-type': 'application/json' } }
  kit.open('/send', ok)
  kit.openWrite('/app/write', ok)
  for (let i = 0; i < 10; i++) {
    assert.deepEqual((await kit.call('/open/send', req)).body, ok())
    assert.deepEqual((await kit.call('/open/app/write', req)).body, ok())
  }
  assert.deepEqual((await kit.call('/open/send', req)).body, ok())
  const denied = (await kit.call('/open/app/write', req)).body
  assert.deepEqual(denied, { ok: false, code: 429, message: '操作太频繁，请稍后再试', retryAfter: denied.retryAfter })
  assert.ok(denied.retryAfter >= 1 && denied.retryAfter <= 60)
})

test('开放接口兜底先鉴权，再按扩展状态返回降级响应', (t) => {
  const now = 1_000
  t.mock.method(Date, 'now', () => now)
  const kit = setup()
  const status = t.mock.fn(() => [
    { id: 'disabled', name: '示例', enabled: false, running: null },
    { id: 'installed', name: '示例', enabled: true, running: null },
    { id: 'working', enabled: true, running: 'user', routes: ['/open/app/alias/status'] },
  ])
  const base = '/aurabot/api/open/app'
  const { handleFallback } = createOpenAppFallback({
    kit, getConfig: () => ({}), mods: {
      status, routeAccess: (path) => path === `${base}/alias/status` ? 'open' : null,
    },
  })
  const req = { headers: auth }
  assert.equal(handleFallback('/aurabot/api/ext/disabled/status', req), undefined)
  assert.equal(handleFallback(`${base}/alias/status`, req), undefined)
  assert.deepEqual(handleFallback(`${base}/disabled/overview`, {}), kit.unauthorizedBody())
  assert.equal(status.mock.callCount(), 0)
  assert.deepEqual(handleFallback(`${base}/disabled/overview`, req), {
    ok: true, moduleOff: true, reason: '示例 模块没加载', instances: [], counts: {},
    seq: { latest: 0, oldest: 0, lastAlertAt: 0 }, updatedAt: now,
  })
  assert.deepEqual(handleFallback(`${base}/installed/nested/status`, req), {
    ok: false, moduleOff: true, message: '示例 模块没在运行',
  })
  assert.deepEqual(handleFallback(`${base}/missing/status`, req), {
    ok: false, moduleOff: true, message: 'missing 模块没装',
  })
  assert.deepEqual(handleFallback(`${base}/alias/typo`, req), { ok: false, message: '开放接口不存在' })
})
