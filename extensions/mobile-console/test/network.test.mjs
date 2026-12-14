// 组网拓扑透明代理单测：覆盖回环 SSRF 校验、未配置降级、缓震缓存、ping/alias 校验、超时与命名空间保留。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import mod from '../index.mjs'
import { parseLoopbackTopoUrl } from '../lib/network.mjs'

function makeEnv(t, { tsTopoUrl = '', fetchImpl, now } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'mc-network-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const extDir = join(dir, 'modules-data', 'mobile-console')
  mkdirSync(extDir, { recursive: true })

  let currentTopoUrl = tsTopoUrl
  let currentNow = 1_700_000_000_000
  const routes = new Map()
  const cfg = {
    enabled: true,
    bridge: { http: true, token: 'tok' },
    security: {},
  }

  const api = {
    id: 'mobile-console',
    version: '1.0.0',
    apiVersion: 1,
    dataDir: (...p) => join(extDir, ...p),
    config: () => cfg,
    settings: () => ({ token: '', tsTopoUrl: currentTopoUrl }),
    log: { info() {}, warn() {}, error() {}, debug() {} },
    use: () => null,
    has: () => false,
    on: () => () => {},
    onDispose: () => () => {},
    route: (path, handler, options) => {
      routes.set(path, { handler, options })
      return () => routes.delete(path)
    },
    core: {
      bridge: {
        authorized: (req) => req?.headers?.authorization === 'Bearer tok',
        ops: { info: async () => ({ ok: true }), send: async () => ({ ok: true }) },
      },
      hub: { stats: () => ({}), busy: () => false },
      personas: { read: () => null },
      modules: { status: () => [] },
      logger: { recent: () => [] },
      http: {
        body: async (req) => req.body || {},
        query: () => ({}),
        send: (res, status, body, type) => { res.statusCode = status; res.type = type; res.body = body },
      },
    },
  }

  const exports = mod.setup(api, {
    startedAt: 123456,
    dataRoot: dir,
    modulesDataRoot: join(dir, 'modules-data'),
    fetchImpl,
    now: now || (() => currentNow),
  })

  const call = (path, { method = 'GET', body, auth = 'Bearer tok', ip = '100.64.0.9' } = {}) => {
    const entry = routes.get(path)
    assert.ok(entry, `路由 ${path} 应存在`)
    return entry.handler({
      method,
      url: path,
      body,
      headers: {
        ...(auth ? { authorization: auth } : {}),
        ...(method === 'POST' ? { 'content-type': 'application/json' } : {}),
      },
      socket: { remoteAddress: ip },
    }, {})
  }

  return {
    exports,
    call,
    setTopoUrl: (u) => { currentTopoUrl = u },
    advanceTime: (ms) => { currentNow += ms },
  }
}

test('parseLoopbackTopoUrl 拒绝非回环与非 http(s) 地址', () => {
  assert.deepEqual(parseLoopbackTopoUrl(''), { configured: false, url: '' })
  assert.deepEqual(parseLoopbackTopoUrl('   '), { configured: false, url: '' })

  for (const bad of [
    'http://169.254.169.254/latest',
    'http://10.0.0.1:18445',
    'https://example.com:8445',
    'ftp://127.0.0.1:18445',
    'not-a-url',
  ]) {
    const res = parseLoopbackTopoUrl(bad)
    assert.equal(res.configured, false, `应拒绝 ${bad}`)
    assert.equal(res.invalid, true, `应标记 invalid: ${bad}`)
  }

  assert.deepEqual(parseLoopbackTopoUrl('http://127.0.0.1:18445/'), {
    configured: true,
    url: 'http://127.0.0.1:18445',
  })
  assert.deepEqual(parseLoopbackTopoUrl('http://localhost:18445'), {
    configured: true,
    url: 'http://localhost:18445',
  })
  assert.deepEqual(parseLoopbackTopoUrl('http://[::1]:18445'), {
    configured: true,
    url: 'http://[::1]:18445',
  })
})

test('未配置或非法 tsTopoUrl：先验 Bearer，已鉴权回 moduleOff 且不发起 fetch', async (t) => {
  let called = 0
  const env = makeEnv(t, {
    tsTopoUrl: '',
    fetchImpl: async () => {
      called++
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    },
  })

  const noAuth = await env.call('/network/topology', { auth: '' })
  assert.equal(noAuth.code, 401)

  const offRes = await env.call('/network/topology')
  assert.equal(offRes.ok, false)
  assert.equal(offRes.moduleOff, true)
  assert.equal(env.exports.status().modules.network, false)
  assert.equal(env.exports.status().networkState, 'off')

  for (const ssrf of ['http://169.254.169.254', 'http://10.0.0.1:18445', 'http://example.com']) {
    env.setTopoUrl(ssrf)
    assert.equal(env.exports.status().networkState, 'invalid')
    const r = await env.call('/network/ping', { method: 'POST', body: { mode: 'all' } })
    assert.equal(r.moduleOff, true)
  }
  assert.equal(called, 0)
})

test('正常回环透传 topology、带 x-viewer-ip 且 2 秒内命中缓震缓存', async (t) => {
  const seen = []
  let seq = 0
  const env = makeEnv(t, {
    tsTopoUrl: 'http://127.0.0.1:18445',
    fetchImpl: async (url, init) => {
      seq++
      seen.push({ url, headers: init.headers })
      return new Response(JSON.stringify({ ok: true, seq, viewerNodeId: 'n1', peers: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    },
  })

  assert.equal(env.exports.status().modules.network, true)
  assert.equal(env.exports.status().networkState, 'configured')

  const r1 = await env.call('/network/topology', { ip: '100.64.0.22' })
  assert.equal(r1.ok, true)
  assert.equal(r1.seq, 1)
  assert.equal(seen[0].url, 'http://127.0.0.1:18445/api/topology')
  assert.equal(seen[0].headers['x-viewer-ip'], '100.64.0.22')

  // 1 秒内同一 viewerIp 命中缓存
  env.advanceTime(1000)
  const r2 = await env.call('/network/topology', { ip: '100.64.0.22' })
  assert.equal(r2.seq, 1)
  assert.equal(seen.length, 1)

  // 不同 viewerIp 不串桶
  const r3 = await env.call('/network/topology', { ip: '100.64.0.33' })
  assert.equal(r3.seq, 2)
  assert.equal(seen.length, 2)

  // 超过 2 秒缓存过期
  env.advanceTime(2500)
  const r4 = await env.call('/network/topology', { ip: '100.64.0.22' })
  assert.equal(r4.seq, 3)
  assert.equal(seen.length, 3)
})

test('POST /network/ping 与 /network/alias 参数校验、透传及失效 topology 缓存', async (t) => {
  let topoCount = 0
  const posts = []
  const env = makeEnv(t, {
    tsTopoUrl: 'http://localhost:18445',
    fetchImpl: async (url, init) => {
      if (url.endsWith('/api/topology')) {
        topoCount++
        return new Response(JSON.stringify({ ok: true, topoCount }), { status: 200 })
      }
      posts.push({ url, body: JSON.parse(init.body) })
      if (url.endsWith('/api/ping')) {
        return new Response(JSON.stringify({ ok: true, results: [{ id: 'n1', rttMs: 14, ok: true }] }), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true, id: 'n1', alias: '主力手机', prevAlias: '旧名' }), { status: 200 })
    },
  })

  // 预热缓存
  const t1 = await env.call('/network/topology')
  assert.equal(t1.topoCount, 1)

  // ping 校验失败
  const badMode = await env.call('/network/ping', { method: 'POST', body: { mode: 'invalid' } })
  assert.equal(badMode.code, 400)
  const badTarget = await env.call('/network/ping', { method: 'POST', body: { mode: 'single', targetId: '  ' } })
  assert.equal(badTarget.code, 400)
  const badIdAlias = await env.call('/network/ping', { method: 'POST', body: { mode: 'single', id: '  ' } })
  assert.equal(badIdAlias.code, 400)

  // ping 合法 single 并失效缓存
  const p1 = await env.call('/network/ping', { method: 'POST', body: { targetId: 'n1' } })
  assert.equal(p1.ok, true)
  assert.deepEqual(posts[0], { url: 'http://localhost:18445/api/ping', body: { mode: 'single', targetId: 'n1' } })

  // 兼容 App 端传 id 别名
  const p1Alias = await env.call('/network/ping', { method: 'POST', body: { mode: 'single', id: 'n2' } })
  assert.equal(p1Alias.ok, true)
  assert.deepEqual(posts[1], { url: 'http://localhost:18445/api/ping', body: { mode: 'single', targetId: 'n2' } })

  const t2 = await env.call('/network/topology')
  assert.equal(t2.topoCount, 2)

  // ping all
  const p2 = await env.call('/network/ping', { method: 'POST', body: { mode: 'all' } })
  assert.equal(p2.ok, true)
  assert.deepEqual(posts[2], { url: 'http://localhost:18445/api/ping', body: { mode: 'all' } })

  // alias 校验失败
  const badId = await env.call('/network/alias', { method: 'POST', body: { id: '', alias: '新名' } })
  assert.equal(badId.code, 400)
  const badLen = await env.call('/network/alias', { method: 'POST', body: { id: 'n1', alias: 'a'.repeat(41) } })
  assert.equal(badLen.code, 400)

  // alias 合法并失效缓存
  const a1 = await env.call('/network/alias', { method: 'POST', body: { id: 'n1', alias: ' 主力手机 ' } })
  assert.equal(a1.ok, true)
  assert.equal(a1.prevAlias, '旧名')
  assert.deepEqual(posts[3], { url: 'http://localhost:18445/api/alias', body: { id: 'n1', alias: '主力手机' } })

  const t3 = await env.call('/network/topology')
  assert.equal(t3.topoCount, 3)
})

test('上游超时返回 504、连接失败或 500 返回 502、保留命名空间 network 拒绝挂载', async (t) => {
  let mode = 'abort'
  const env = makeEnv(t, {
    tsTopoUrl: 'http://[::1]:18445',
    fetchImpl: async () => {
      if (mode === 'abort') {
        const e = new Error('aborted')
        e.name = 'AbortError'
        throw e
      }
      if (mode === 'neterr') throw new Error('ECONNREFUSED')
      if (mode === 'http500') return new Response(JSON.stringify({ ok: false, message: 'boom' }), { status: 500 })
      return new Response('not json', { status: 200 })
    },
  })

  const rAbort = await env.call('/network/topology')
  assert.equal(rAbort.ok, false)
  assert.equal(rAbort.code, 504)

  mode = 'neterr'
  const rNet = await env.call('/network/topology')
  assert.equal(rNet.code, 502)

  mode = 'http500'
  const r500 = await env.call('/network/topology')
  assert.equal(r500.code, 502)
  assert.equal(r500.message, 'boom')

  mode = 'badjson'
  const rBad = await env.call('/network/topology')
  assert.equal(rBad.code, 502)

  assert.throws(
    () => env.exports.registerNamespace('network', []),
    /保留/,
  )
})

test('拒绝包含控制字符的 targetId / id / alias', async (t) => {
  let called = 0
  const env = makeEnv(t, {
    tsTopoUrl: 'http://127.0.0.1:18445',
    fetchImpl: async () => {
      called++
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    },
  })

  for (const bad of ['node\n1', 'node\r1', 'node\x001', 'node\t1', 'node\x7f1']) {
    const rPing = await env.call('/network/ping', { method: 'POST', body: { mode: 'single', targetId: bad } })
    assert.equal(rPing.code, 400)
    const rId = await env.call('/network/alias', { method: 'POST', body: { id: bad, alias: '正常名' } })
    assert.equal(rId.code, 400)
    const rAlias = await env.call('/network/alias', { method: 'POST', body: { id: 'n1', alias: bad } })
    assert.equal(rAlias.code, 400)
  }
  assert.equal(called, 0)
})

test('透传中枢外联探针 egress / egressResults 且支持 egress:* 单条测速并失效缓存', async (t) => {
  let topoCount = 0
  const pingBodies = []
  const egressFixtures = [
    {
      id: 'egress:gemini-cf',
      label: 'Gemini 中转',
      provider: 'Cloudflare Worker',
      status: 'ok',
      rttMs: 68,
      colo: 'HKG',
      httpStatus: 200,
      checkedAt: 1_700_000_000_000,
      error: null,
    },
    {
      id: 'egress:backup-idle',
      label: '备用出口',
      provider: 'Cloudflare Worker',
      status: 'idle',
      rttMs: null,
      colo: null,
      httpStatus: null,
      checkedAt: null,
      error: null,
    },
    {
      id: 'egress:edge-degraded',
      label: '网关降级',
      provider: 'Cloudflare Worker',
      status: 'degraded',
      rttMs: 312,
      colo: 'SIN',
      httpStatus: 502,
      checkedAt: 1_700_000_000_100,
      error: 'HTTP 502',
    },
    {
      id: 'egress:edge-down',
      label: '不可达通道',
      provider: 'Cloudflare Worker',
      status: 'unreachable',
      rttMs: null,
      colo: null,
      httpStatus: null,
      checkedAt: 1_700_000_000_200,
      error: '连接超时',
    },
  ]

  const env = makeEnv(t, {
    tsTopoUrl: 'http://127.0.0.1:18445',
    fetchImpl: async (url, init) => {
      if (url.endsWith('/api/topology')) {
        topoCount++
        return new Response(JSON.stringify({
          ok: true,
          ts: 1_700_000_000_000 + topoCount,
          viewerNodeId: 'n1',
          hub: { id: 'hub', hostName: 'srv', alias: '中枢', tailscaleIp: '100.64.0.1', online: true },
          summary: { total: 1, online: 1, direct: 1, relay: 0, offline: 0 },
          peers: [],
          egress: egressFixtures,
        }), { status: 200 })
      }
      const body = JSON.parse(init.body)
      pingBodies.push(body)
      if (body.mode === 'all') {
        return new Response(JSON.stringify({
          ok: true,
          ts: 1_700_000_001_000,
          results: [{ id: 'n1', linkTier: 'p2p', relayLabel: null, via: '1.2.3.4:41641', rttMs: 16, ok: true }],
          egressResults: [egressFixtures[0]],
        }), { status: 200 })
      }
      return new Response(JSON.stringify({
        ok: true,
        ts: 1_700_000_002_000,
        results: [],
        egressResults: [{ ...egressFixtures[0], rttMs: 54 }],
      }), { status: 200 })
    },
  })

  const topo1 = await env.call('/network/topology')
  assert.equal(topo1.ok, true)
  assert.equal(topoCount, 1)
  assert.deepEqual(topo1.egress, egressFixtures)

  // 命中 2 秒缓震缓存
  const topoCached = await env.call('/network/topology')
  assert.equal(topoCount, 1)
  assert.deepEqual(topoCached.egress, egressFixtures)

  // mode: all 透传 results 与 egressResults
  const pingAll = await env.call('/network/ping', { method: 'POST', body: { mode: 'all' } })
  assert.equal(pingAll.ok, true)
  assert.equal(pingAll.results.length, 1)
  assert.deepEqual(pingAll.egressResults, [egressFixtures[0]])

  // single 模式使用 targetId 与 id 别名均可测 egress:*
  const pingSingleTarget = await env.call('/network/ping', {
    method: 'POST',
    body: { mode: 'single', targetId: 'egress:gemini-cf' },
  })
  assert.equal(pingSingleTarget.ok, true)
  assert.deepEqual(pingSingleTarget.results, [])
  assert.equal(pingSingleTarget.egressResults[0].rttMs, 54)

  const pingSingleAlias = await env.call('/network/ping', {
    method: 'POST',
    body: { mode: 'single', id: 'egress:gemini-cf' },
  })
  assert.equal(pingSingleAlias.ok, true)
  assert.deepEqual(pingSingleAlias.results, [])
  assert.equal(pingSingleAlias.egressResults[0].id, 'egress:gemini-cf')

  assert.deepEqual(pingBodies, [
    { mode: 'all' },
    { mode: 'single', targetId: 'egress:gemini-cf' },
    { mode: 'single', targetId: 'egress:gemini-cf' },
  ])

  // ping 成功后已失效 topology 缓存
  const topoAfterPing = await env.call('/network/topology')
  assert.equal(topoCount, 2)
  assert.equal(topoAfterPing.egress.length, 4)
})
