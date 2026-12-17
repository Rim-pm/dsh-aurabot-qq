// 协议底座单测：双模式鉴权、反代 X-Forwarded-For 限流、IPv4-mapped IPv6 归一、方法/JSON 校验与双宿主降级。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { canonIp, clientIp, createMobileKit, isTrustedProxyEnabled, parseTrustedProxies } from '../lib/kit.mjs'

function makeReq({ method = 'GET', headers = {}, remoteAddress = '203.0.113.5', url = '/test', body } = {}) {
  return { method, headers, socket: { remoteAddress }, url, body }
}

function makeRes() {
  return {
    statusCode: 0,
    headers: {},
    body: null,
    setHeader(k, v) { this.headers[k.toLowerCase()] = v },
    end(b) { this.body = b },
  }
}

test('canonIp 与 clientIp：IPv4-mapped IPv6 归一及 trustedProxy 控制 X-Forwarded-For', () => {
  assert.equal(canonIp('::ffff:192.0.2.68'), '192.0.2.68')
  assert.equal(canonIp('::ffff:c000:0244'), '192.0.2.68')
  assert.equal(canonIp('[::1]:5099'), '::1')
  assert.equal(canonIp('fe80::1%eth0'), 'fe80::1')

  const req = makeReq({
    remoteAddress: '::ffff:127.0.0.1',
    headers: { 'x-forwarded-for': '198.51.100.9, 10.0.0.1' },
  })
  assert.equal(clientIp(req, { security: { trustedProxy: false } }), '127.0.0.1')
  assert.equal(clientIp(req, { security: { trustedProxy: true } }), '198.51.100.9')
})

test('parseTrustedProxies、isTrustedProxyEnabled 与字符串列表模式下的 clientIp', () => {
  assert.deepEqual(parseTrustedProxies(''), [])
  assert.deepEqual(parseTrustedProxies(false), [])
  assert.deepEqual(parseTrustedProxies(true), [])
  assert.deepEqual(parseTrustedProxies('127.0.0.1, ::1, invalid'), ['127.0.0.1', '::1'])

  assert.equal(isTrustedProxyEnabled(''), false)
  assert.equal(isTrustedProxyEnabled(false), false)
  assert.equal(isTrustedProxyEnabled(true), true)
  assert.equal(isTrustedProxyEnabled('127.0.0.1, ::1'), true)

  // 单跳反代：::ffff:127.0.0.1 命中 '127.0.0.1'
  assert.equal(clientIp(makeReq({
    remoteAddress: '::ffff:127.0.0.1',
    headers: { 'x-forwarded-for': '198.51.100.9' },
  }), { security: { trustedProxy: '127.0.0.1' } }), '198.51.100.9')

  // 伪造左侧 XFF：单跳反代取最右非可信跳
  assert.equal(clientIp(makeReq({
    remoteAddress: '::ffff:127.0.0.1',
    headers: { 'x-forwarded-for': '1.2.3.4, 100.64.0.8' },
  }), { security: { trustedProxy: '127.0.0.1' } }), '100.64.0.8')

  // 多跳反代：跳过尾部已知反代 IP
  assert.equal(clientIp(makeReq({
    remoteAddress: '::ffff:127.0.0.1',
    headers: { 'x-forwarded-for': '198.51.100.9, 10.0.0.1' },
  }), { security: { trustedProxy: '127.0.0.1, 10.0.0.1' } }), '198.51.100.9')

  // 非可信 socket：忽略 XFF，直接返回 socket IP
  assert.equal(clientIp(makeReq({
    remoteAddress: '203.0.113.5',
    headers: { 'x-forwarded-for': '198.51.100.9' },
  }), { security: { trustedProxy: '127.0.0.1' } }), '203.0.113.5')

  // 命中可信反代但缺少 XFF：回落 socket IP
  assert.equal(clientIp(makeReq({
    remoteAddress: '::ffff:127.0.0.1',
    headers: {},
  }), { security: { trustedProxy: '127.0.0.1' } }), '127.0.0.1')
})

test('鉴权：复用 bridge.authorized 或独立 token，未鉴权 JSON 回 code:401、binary 回 HTTP 401', async () => {
  let bridgeOk = false
  let customToken = ''
  const routes = new Map()
  const api = {
    core: { bridge: { authorized: (req) => bridgeOk || req.headers?.authorization === 'Bearer bridge-secret' } },
    route: (path, handler, opts) => { routes.set(path, { handler, opts }); return () => routes.delete(path) },
  }
  const kit = createMobileKit({
    api,
    settings: () => ({ token: customToken }),
    getConfig: () => ({ bridge: { http: true }, security: { trustedProxy: false } }),
  })

  kit.open('/ping', async () => ({ ok: true }))
  kit.open('/bin', async (_req, res) => { res.statusCode = 200; res.end('BIN') }, { binary: true })

  // 1) 未带密钥
  const r1 = await routes.get('/ping').handler(makeReq({}), makeRes())
  assert.deepEqual(r1, { ok: false, code: 401, message: '密钥不对（请求头 Authorization: Bearer 密钥）' })

  const binRes = makeRes()
  await routes.get('/bin').handler(makeReq({}), binRes)
  assert.equal(binRes.statusCode, 401)
  assert.equal(binRes.body, '')

  // 2) 复用 bridge 密钥
  const r2 = await routes.get('/ping').handler(makeReq({ headers: { authorization: 'Bearer bridge-secret' } }), makeRes())
  assert.deepEqual(r2, { ok: true })

  // 3) 配置独立密钥后不再认旧 bridge 密钥；同时支持 x-aurabot-token 头
  customToken = 'custom-key-123'
  const r3 = await routes.get('/ping').handler(makeReq({ headers: { authorization: 'Bearer bridge-secret' } }), makeRes())
  assert.equal(r3.code, 401)
  const r4 = await routes.get('/ping').handler(makeReq({ headers: { authorization: 'Bearer custom-key-123' } }), makeRes())
  assert.deepEqual(r4, { ok: true })
  const r4x = await routes.get('/ping').handler(makeReq({ headers: { 'x-aurabot-token': 'custom-key-123' } }), makeRes())
  assert.deepEqual(r4x, { ok: true })

  // 4) binary 路由触发限流时返回真实 HTTP 429
  kit.open('/bin-limited', async (_req, res) => { res.statusCode = 200; res.end('OK') }, { binary: true, max: 1, bucket: 'bin-test', rateMessage: '下载太频繁' })
  const b1 = makeRes()
  await routes.get('/bin-limited').handler(makeReq({ headers: { authorization: 'Bearer custom-key-123' } }), b1)
  assert.equal(b1.statusCode, 200)
  const b2 = makeRes()
  await routes.get('/bin-limited').handler(makeReq({ headers: { authorization: 'Bearer custom-key-123' } }), b2)
  assert.equal(b2.statusCode, 429)
  assert.equal(JSON.parse(b2.body).code, 429)
  assert.equal(JSON.parse(b2.body).message, '下载太频繁')
})

test('写校验与反代限流：校验 POST / JSON Content-Type，trustedProxy 下按真实 IP 分桶', async () => {
  let trustedProxy = false
  const routes = new Map()
  const api = {
    core: { bridge: { authorized: () => true } },
    route: (path, handler) => { routes.set(path, handler); return () => {} },
  }
  const kit = createMobileKit({
    api,
    settings: () => ({ token: '' }),
    getConfig: () => ({ bridge: { http: true }, security: { trustedProxy } }),
  })

  kit.openWrite('/do', async () => ({ ok: true }), { max: 2, rateMessage: '太快了' })
  const h = routes.get('/do')

  assert.equal((await h(makeReq({ method: 'GET' }), makeRes())).code, 400)
  assert.equal((await h(makeReq({ method: 'POST', headers: { 'content-type': 'text/plain' } }), makeRes())).code, 400)

  const okReq = (xff) => makeReq({
    method: 'POST',
    remoteAddress: '127.0.0.1',
    headers: { 'content-type': 'application/json; charset=utf-8', 'x-forwarded-for': xff },
  })

  // 未开 trustedProxy：不同 xff 仍共用 127.0.0.1 限流桶
  assert.equal((await h(okReq('198.51.100.1'), makeRes())).ok, true)
  assert.equal((await h(okReq('198.51.100.2'), makeRes())).ok, true)
  const limited = await h(okReq('198.51.100.3'), makeRes())
  assert.equal(limited.code, 429)
  assert.equal(limited.message, '太快了')

  // 开启 trustedProxy：按 xff 最左 IP 独立分桶
  trustedProxy = true
  assert.equal((await h(okReq('198.51.100.10'), makeRes())).ok, true)
  assert.equal((await h(okReq('198.51.100.10'), makeRes())).ok, true)
  assert.equal((await h(okReq('198.51.100.10'), makeRes())).code, 429)
  assert.equal((await h(okReq('198.51.100.11'), makeRes())).ok, true)
})

test('双宿主兼容：原版 Aurabot 拒绝 access:open 时自动降级为普通 api.route', () => {
  const calls = []
  const api = {
    core: { bridge: { authorized: () => true } },
    route: (path, _handler, options) => {
      calls.push({ path, options })
      if (options && options.access === 'open') throw new Error('路由 access 只支持 panel')
      return () => {}
    },
  }
  const kit = createMobileKit({ api, settings: () => ({}), getConfig: () => ({}) })
  kit.open('/compat', async () => ({ ok: true }))
  assert.equal(calls.length, 2)
  assert.deepEqual(calls[0].options, { access: 'open' })
  assert.equal(calls[1].options, undefined)
})
