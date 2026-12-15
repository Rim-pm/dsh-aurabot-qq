// Magpie 额度趋势监控与模型级启停开关单测：覆盖鉴权、SSRF、注入拦截、脱敏、限流、409/幂等、离线降级与历史环形采样。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import mod from '../index.mjs'
import { maskAccountLabel, parseLoopbackMagpieUrl, validateMagpieBin } from '../lib/magpie.mjs'

function makeEnv(t, {
  magpieGatewayUrl = 'http://127.0.0.1:3425',
  magpieBin = '',
  magpieDir = '',
  cfgOverrides = {},
  fetchImpl,
  execFileImpl,
  now,
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'mc-magpie-test-'))
  const prevDataDir = process.env.AURABOT_DATA_DIR
  process.env.AURABOT_DATA_DIR = dir
  t.after(() => {
    if (prevDataDir === undefined) delete process.env.AURABOT_DATA_DIR
    else process.env.AURABOT_DATA_DIR = prevDataDir
    rmSync(dir, { recursive: true, force: true })
  })

  const extDir = join(dir, 'modules-data', 'mobile-console')
  mkdirSync(extDir, { recursive: true })

  let currentGatewayUrl = magpieGatewayUrl
  let currentBin = magpieBin
  let currentNow = Date.UTC(2026, 11, 15, 14, 30, 0)
  const routes = new Map()
  const cfg = {
    enabled: true,
    ownerQQ: '10000001',
    bridge: { http: true, token: 'tok' },
    security: {},
    ...cfgOverrides,
  }

  const api = {
    id: 'mobile-console',
    version: '1.0.0',
    apiVersion: 1,
    dataDir: (...p) => join(extDir, ...p),
    config: () => cfg,
    settings: () => ({ token: '', magpieGatewayUrl: currentGatewayUrl, magpieBin: currentBin }),
    log: { info() {}, warn() {}, error() {}, debug() {} },
    use: () => null,
    has: (id) => id === 'purpose' || id === 'stickers' || id === 'bili-gzr',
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
        query: (req) => {
          const u = new URL(String(req?.url || '/'), 'http://127.0.0.1')
          return Object.fromEntries(u.searchParams.entries())
        },
        send: (res, status, body, type) => { res.statusCode = status; res.type = type; res.body = body },
      },
    },
  }

  const exports = mod.setup(api, {
    startedAt: 123456,
    dataRoot: dir,
    modulesDataRoot: join(dir, 'modules-data'),
    fetchImpl,
    execFileImpl,
    magpieDir,
    now: now || (() => currentNow),
  })

  const call = (path, { method = 'GET', body, url, auth = 'Bearer tok', ip = '100.64.0.9' } = {}) => {
    const entry = routes.get(path)
    assert.ok(entry, `路由 ${path} 应存在`)
    return entry.handler({
      method,
      url: url || path,
      body,
      headers: {
        ...(auth ? { authorization: auth } : {}),
        ...(method === 'POST' ? { 'content-type': 'application/json' } : {}),
      },
      socket: { remoteAddress: ip },
    }, {})
  }

  return {
    dir,
    extDir,
    exports,
    call,
    setGatewayUrl: (u) => { currentGatewayUrl = u },
    setBin: (b) => { currentBin = b },
    advanceTime: (ms) => { currentNow += ms },
    nowMs: () => currentNow,
  }
}

function makeMockMagpieServer() {
  let exposed = ['Doubao-Seed-2.1-Turbo', 'deepseek-v4.1-flash']
  const allCatalog = [
    {
      id: 'Doubao-Seed-2.1-Turbo',
      display_name: 'Seed 2.1 Turbo',
      free: false,
      rate: 0.2,
      rateWas: 0.4,
      reasoning: true,
      reasoning_levels: ['low', 'high'],
      modalities: { input: ['text', 'image'], output: ['text'] },
      context_length: 256000,
      max_output_tokens: 32000,
    },
    {
      id: 'deepseek-v4.1-flash',
      display_name: 'DeepSeek V4.1 Flash',
      free: false,
      rate: 0.1,
      reasoning: true,
      reasoning_levels: ['low', 'high'],
      modalities: { input: ['text', 'image'], output: ['text'] },
      context_length: 1000000,
      max_output_tokens: 16000,
    },
    {
      id: 'minimax-m4',
      display_name: 'MiniMax-M4',
      free: false,
      rate: 1.0,
      reasoning: true,
      reasoning_levels: ['low', 'high', 'max'],
      modalities: { input: ['text', 'image'], output: ['text'] },
      context_length: 200000,
      max_output_tokens: 16000,
    },
    {
      id: 'core-model',
      display_name: 'Core Model',
      free: false,
      rate: 0.5,
      reasoning: false,
      reasoning_levels: [],
      modalities: { input: ['text'], output: ['text'] },
      context_length: 128000,
      max_output_tokens: 8192,
    },
  ]

  let remaining1 = 63.51
  let refreshCount = 0

  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url)
    if (u.pathname === '/v1/magpie/quotas') {
      return new Response(JSON.stringify({
        object: 'list',
        data: [
          {
            provider: 'trae-cn',
            name: 'Trae CN',
            kind: 'subscription',
            plan: 'Credits',
            user: 'alice.bob@example.com',
            pin: 'trae-cn/acc1',
            readAt: '2026-12-15T14:25:00Z',
            lastServedAt: '2026-12-15T14:00:00Z',
            last: true,
            windows: [
              {
                name: 'Credits',
                used: Math.round((100 - remaining1) * 100) / 100,
                remaining: remaining1,
                resetsAt: '2026-12-27T16:00:07Z',
                amount: 1249.01,
                limit: 3423,
                unit: 'credits',
                runsOutAt: '2026-12-27T16:00:07Z',
                runsOut: 73.99,
                free: true,
                holdsWhy: 'span',
                spendWhy: 'still',
              },
            ],
          },
          {
            provider: 'trae-cn',
            name: 'Trae CN',
            kind: 'subscription',
            plan: 'Credits',
            user: '用户8075851630',
            pin: 'trae-cn/acc2',
            readAt: '2026-12-15T14:25:00Z',
            windows: [
              {
                name: 'Credits',
                used: 85,
                remaining: 15,
                resetsAt: '2026-12-25T16:00:35Z',
                unit: 'credits',
                holdsWhy: 'span',
              },
            ],
          },
        ],
      }), { status: 200 })
    }
    if (u.pathname === '/v1/magpie/accounts') {
      return new Response(JSON.stringify({
        object: 'list',
        data: [
          { provider: 'trae-cn', providerName: 'Trae CN', id: 'acc1', pin: 'trae-cn/acc1', user: 'alice.bob@example.com', plan: 'Credits', kind: 'account', on: true },
          { provider: 'trae-cn', providerName: 'Trae CN', id: 'acc2', pin: 'trae-cn/acc2', user: '用户8075851630', plan: 'Credits', kind: 'account', on: true },
        ],
      }), { status: 200 })
    }
    if (u.pathname === '/v1/models') {
      const data = allCatalog
        .filter((m) => exposed.includes(m.id))
        .map((m) => ({ ...m, id: `trae-cn/${m.id}`, owned_by: 'trae-cn', object: 'model' }))
      return new Response(JSON.stringify({ data }), { status: 200 })
    }
    if (u.pathname === '/v1/magpie/usage') {
      const period = u.searchParams.get('period') || '7d'
      return new Response(JSON.stringify({
        period,
        bucket: period === 'today' ? 'hour' : 'day',
        calls: 194,
        errors: 0,
        input: 899327,
        output: 84746,
        cache_read: 2688896,
        cost: 0.1938,
        credits: 62.92,
        series: [
          { time: '2026-12-15T00:00:00+08:00', label: 'Dec 15', calls: 4, errors: 0, credits: 1.79, cost: 0.007 },
        ],
        models: [
          { provider: 'trae-cn', model: 'deepseek-v4.1-flash', calls: 190, errors: 0, credits: 61.13, cost: 0.1867 },
          { provider: 'trae-cn', model: 'deepseek-v4.1-flash', calls: 4, errors: 0, credits: 1.79, cost: 0.007 },
        ],
        accounts: [
          { provider: 'trae-cn', account: 'alice.bob@example.com', calls: 190, errors: 0, credits: 61.13, cost: 0.1867 },
        ],
      }), { status: 200 })
    }
    if (u.pathname === '/v1/magpie/quotas/history') {
      return new Response(JSON.stringify({
        data: [
          {
            provider: 'trae-cn',
            user: 'alice.bob@example.com',
            lines: [
              {
                name: 'Credits',
                points: [
                  { at: '2026-12-13T10:00:00Z', left: 70.5, resetsAt: '2026-12-26T16:00:40Z' },
                  { at: '2026-12-14T10:00:00Z', left: 66.2, resetsAt: '2026-12-26T16:00:40Z' },
                  { at: '2026-12-15T10:00:00Z', left: 63.51, resetsAt: '2026-12-27T16:00:07Z' },
                ],
              },
            ],
          },
        ],
      }), { status: 200 })
    }
    if (u.pathname === '/v1/magpie/quotas/refresh' && init.method === 'POST') {
      refreshCount++
      remaining1 = 62.8
      return new Response(JSON.stringify({
        object: 'list',
        data: [{ provider: 'trae-cn', user: 'alice.bob@example.com', windows: [{ name: 'Credits', used: 37.2 }] }],
      }), { status: 200 })
    }
    return new Response(JSON.stringify({ ok: false }), { status: 404 })
  }

  return {
    fetchImpl,
    getExposed: () => exposed.slice(),
    setExposed: (list) => { exposed = list.slice() },
    getRefreshCount: () => refreshCount,
  }
}

test('SSRF 与 CLI 路径校验拦截非法输入并保留 magpie 命名空间', (t) => {
  assert.deepEqual(parseLoopbackMagpieUrl(''), { configured: false, url: '' })
  for (const bad of [
    'http://169.254.169.254/latest',
    'http://10.0.0.1:3425',
    'https://example.com:3425',
    'ftp://127.0.0.1:3425',
    'http://user:pass@127.0.0.1:3425',
    'http://127.0.0.1:3425?foo=bar',
    'not-a-url',
  ]) {
    const r = parseLoopbackMagpieUrl(bad)
    assert.equal(r.configured, false, `应拒绝 ${bad}`)
    assert.equal(r.invalid, true, `应标记 invalid: ${bad}`)
  }
  assert.deepEqual(parseLoopbackMagpieUrl('http://127.0.0.1:3425/'), {
    configured: true,
    url: 'http://127.0.0.1:3425',
  })
  assert.deepEqual(parseLoopbackMagpieUrl('http://localhost:3425'), {
    configured: true,
    url: 'http://localhost:3425',
  })
  assert.deepEqual(parseLoopbackMagpieUrl('http://[::1]:3425'), {
    configured: true,
    url: 'http://[::1]:3425',
  })

  for (const badBin of ['magpie;rm -rf /', '/usr/bin/magpie && id', '../evil/magpie', 'magpie\nid', 'magpie $HOME']) {
    const r = validateMagpieBin(badBin)
    assert.equal(r.invalid, true, `应拒绝非法 bin: ${badBin}`)
  }
  assert.deepEqual(validateMagpieBin('/home/ubuntu/.local/bin/magpie'), {
    configured: true,
    bin: '/home/ubuntu/.local/bin/magpie',
  })

  assert.equal(maskAccountLabel('alice.bob@example.com'), 'al***@example.com')
  assert.equal(maskAccountLabel('用户0503909992'), '用户0503909992')

  const env = makeEnv(t)
  assert.throws(() => env.exports.registerNamespace('magpie', []), /保留/)
})

test('未鉴权返回 401；未配置或非法地址回 moduleOff 且零 fetch', async (t) => {
  let called = 0
  const env = makeEnv(t, {
    magpieGatewayUrl: '',
    fetchImpl: async () => {
      called++
      return new Response('{}', { status: 200 })
    },
  })

  for (const [p, method] of [
    ['/magpie/overview', 'GET'],
    ['/magpie/history', 'GET'],
    ['/magpie/quota/refresh', 'POST'],
    ['/magpie/model/toggle', 'POST'],
  ]) {
    const noAuth = await env.call(p, { method, auth: '' })
    assert.equal(noAuth.code, 401, `${p} 无 Bearer 应返回 401`)

    const off = await env.call(p, { method, body: method === 'POST' ? {} : undefined })
    assert.equal(off.ok, false)
    assert.equal(off.moduleOff, true)
  }

  env.setGatewayUrl('http://169.254.169.254:3425')
  assert.equal(env.exports.status().magpieState, 'invalid')
  const ssrf = await env.call('/magpie/overview')
  assert.equal(ssrf.moduleOff, true)
  assert.equal(called, 0)
})

test('严格脱敏：绝不泄漏凭据文件、API Key、Header、Gateway Key 或原始邮箱', async (t) => {
  const mDir = mkdtempSync(join(tmpdir(), 'mc-magpie-dir-'))
  t.after(() => rmSync(mDir, { recursive: true, force: true }))

  writeFileSync(join(mDir, 'gateway.json'), JSON.stringify({
    addr: '127.0.0.1:3425',
    pid: 99999,
    version: '0.1.6343',
    started: '2026-12-13T04:27:56Z',
  }))
  writeFileSync(join(mDir, 'providers.json'), JSON.stringify({
    providers: [{
      id: 'trae-cn',
      key: 'SECRET_PROVIDER_API_KEY',
      keys: ['SECRET_KEY_2'],
      headers: { Authorization: 'Bearer SECRET_HEADER_TOKEN' },
      balanceToken: 'SECRET_BALANCE_TOKEN',
      accessSecret: 'SECRET_AWS_KEY',
      models: ['Doubao-Seed-2.1-Turbo', 'deepseek-v4.1-flash'],
      pickedFrom: ['Doubao-Seed-2.1-Turbo', 'deepseek-v4.1-flash', 'minimax-m4', 'core-model'],
    }],
  }))
  writeFileSync(join(mDir, 'plugin-providers.json'), JSON.stringify([
    {
      id: 'trae-cn',
      name: 'Trae CN',
      signedIn: true,
      models: [
        { id: 'Doubao-Seed-2.1-Turbo', name: 'Seed 2.1 Turbo', rate: 0.2, rateWas: 0.4, free: false, reasoning: true, image: true, variants: ['low', 'high'], context: 256000, output: 32000 },
        { id: 'minimax-m4', name: 'MiniMax-M4', rate: 1.0, free: false, reasoning: true, image: true, variants: ['low', 'high', 'max'], context: 200000, output: 16000 },
        { id: 'core-model', name: 'Core Model', free: false, reasoning: false, image: false, context: 128000, output: 8192 },
      ],
      accounts: [{ email: 'SECRET_RAW_EMAIL@example.com', token: 'SECRET_ACCOUNT_TOKEN' }],
    },
    {
      id: 'trae-global',
      name: 'Trae Global',
      signedIn: false,
      models: [{ id: 'gpt-5.4', name: 'GPT-5.4' }],
      accounts: [],
    },
  ]))
  // 投毒敏感文件，确保代码绝对不读取
  writeFileSync(join(mDir, 'plugin-auth.json'), JSON.stringify({ secret: 'SECRET_PLUGIN_AUTH_FILE' }))
  writeFileSync(join(mDir, 'logins.json'), JSON.stringify({ secret: 'SECRET_LOGINS_FILE' }))
  writeFileSync(join(mDir, 'caller-keys.json'), JSON.stringify([{ id: '1', name: 'dsh', secret: 'SECRET_GATEWAY_KEY' }]))

  const mock = makeMockMagpieServer()
  const env = makeEnv(t, {
    magpieDir: mDir,
    fetchImpl: mock.fetchImpl,
    execFileImpl: async () => ({ stdout: '', stderr: '' }),
  })

  const ov = await env.call('/magpie/overview')
  assert.equal(ov.ok, true)
  assert.equal(ov.available, true)
  assert.equal(ov.version, '0.1.6343')
  assert.equal(ov.providers.length, 1, '未登录的 trae-global 不应出现')
  assert.equal(ov.models.length, 4)

  const acc1 = ov.accounts.find((a) => a.id === 'trae-cn/acc1')
  assert.equal(acc1.accountLabel, 'al***@example.com')
  assert.equal(acc1.windows[0].usedAmount, 1249.01)
  assert.equal(acc1.windows[0].limitAmount, 3423)
  assert.equal(acc1.windows[0].remainingAmount, 2173.99)

  const acc2 = ov.accounts.find((a) => a.id === 'trae-cn/acc2')
  assert.equal(acc2.status, 'low')
  assert.equal(acc2.windows[0].usedAmount, null, '缺失字段必须为 null 而非 0')
  assert.equal(acc2.windows[0].limitAmount, null)
  assert.equal(acc2.windows[0].remainingAmount, null)

  const hist = await env.call('/magpie/history', { url: '/magpie/history?range=7d' })
  assert.equal(hist.ok, true)

  const blob = JSON.stringify({ ov, hist })
  assert.doesNotMatch(blob, /SECRET_/)
  assert.doesNotMatch(blob, /alice\.bob@example\.com/)
  assert.doesNotMatch(blob, /3430/)
})

test('模型开关往返、槽位引用保护、参数注入拦截、409 乐观锁与 requestId 幂等', async (t) => {
  const mDir = mkdtempSync(join(tmpdir(), 'mc-magpie-toggle-'))
  t.after(() => rmSync(mDir, { recursive: true, force: true }))
  writeFileSync(join(mDir, 'providers.json'), JSON.stringify({
    providers: [{
      id: 'trae-cn',
      models: ['Doubao-Seed-2.1-Turbo', 'deepseek-v4.1-flash', 'core-model'],
      pickedFrom: ['Doubao-Seed-2.1-Turbo', 'deepseek-v4.1-flash', 'minimax-m4', 'core-model'],
    }],
  }))

  const mock = makeMockMagpieServer()
  mock.setExposed(['Doubao-Seed-2.1-Turbo', 'deepseek-v4.1-flash', 'core-model'])
  const cliCalls = []

  const env = makeEnv(t, {
    magpieDir: mDir,
    fetchImpl: mock.fetchImpl,
    cfgOverrides: {
      model: { provider: 'magpie', model: 'trae-cn/core-model', reasoningEffort: 'low' },
      ext: {
        purpose: { scoringModel: { provider: 'magpie', model: 'trae-cn/deepseek-v4.1-flash' } },
      },
    },
    execFileImpl: async (bin, args, opts) => {
      cliCalls.push({ bin, args, opts })
      assert.equal(args[0], 'provider')
      assert.equal(args[1], 'models')
      const prov = args[2]
      const op = args[3]
      assert.equal(prov, 'trae-cn')
      const cur = new Set(mock.getExposed())
      if (op.startsWith('+')) cur.add(op.slice(1))
      else if (op.startsWith('-')) cur.delete(op.slice(1))
      mock.setExposed([...cur])
      return { stdout: 'ok', stderr: '' }
    },
  })

  // 注入与非法参数拦截
  for (const badBody of [
    { modelId: 'trae-cn/-bad-flag', enabled: false },
    { modelId: 'trae-cn/foo;id', enabled: false },
    { modelId: 'trae-cn/../etc', enabled: false },
    { modelId: 'trae-cn/a\nb', enabled: false },
    { provider: 'trae-cn;id', model: 'minimax-m4', enabled: true },
    { modelId: 'trae-cn/minimax-m4', provider: 'other', enabled: true },
    { modelId: 'trae-cn/minimax-m4', enabled: 'yes' },
    { modelId: 'trae-cn/minimax-m4', enabled: true, requestId: 'bad req id!' },
  ]) {
    const r = await env.call('/magpie/model/toggle', { method: 'POST', body: badBody })
    assert.equal(r.ok, false)
    assert.equal(r.code, 400)
  }
  assert.equal(cliCalls.length, 0)

  const ov0 = await env.call('/magpie/overview')
  const coreModel = ov0.models.find((m) => m.modelId === 'trae-cn/core-model')
  const flashModel = ov0.models.find((m) => m.modelId === 'trae-cn/deepseek-v4.1-flash')
  const m4Model = ov0.models.find((m) => m.modelId === 'trae-cn/minimax-m4')
  assert.equal(coreModel.inUse, true)
  assert.equal(coreModel.canDisable, false)
  assert.equal(flashModel.inUse, true)
  assert.equal(m4Model.enabled, false)
  assert.equal(m4Model.canDisable, true)

  // 409 乐观锁校验
  const stale = await env.call('/magpie/model/toggle', {
    method: 'POST',
    body: { modelId: 'trae-cn/minimax-m4', enabled: true, rev: 'sha1:stale' },
  })
  assert.equal(stale.code, 409)
  assert.equal(stale.rev, ov0.rev)

  // 核心槽位禁止停用（即使传 force: true）
  const blockCore = await env.call('/magpie/model/toggle', {
    method: 'POST',
    body: { modelId: 'trae-cn/core-model', enabled: false, force: true },
  })
  assert.equal(blockCore.code, 400)
  assert.equal(blockCore.reason, 'core_slot_in_use')
  assert.equal(blockCore.canForce, false)

  // 功能模块槽位默认拒绝停用，传 force: true 才放行
  const blockFlash = await env.call('/magpie/model/toggle', {
    method: 'POST',
    body: { modelId: 'trae-cn/deepseek-v4.1-flash', enabled: false },
  })
  assert.equal(blockFlash.code, 400)
  assert.equal(blockFlash.reason, 'model_in_use')
  assert.equal(blockFlash.canForce, true)

  const forceOffFlash = await env.call('/magpie/model/toggle', {
    method: 'POST',
    body: { modelId: 'trae-cn/deepseek-v4.1-flash', enabled: false, force: true },
  })
  assert.equal(forceOffFlash.ok, true)
  assert.equal(forceOffFlash.enabled, false)
  assert.equal(forceOffFlash.prevEnabled, true)

  const restoreFlash = await env.call('/magpie/model/toggle', {
    method: 'POST',
    body: { modelId: 'trae-cn/deepseek-v4.1-flash', enabled: true },
  })
  assert.equal(restoreFlash.ok, true)
  assert.equal(restoreFlash.enabled, true)

  // 不存在的模型返回 404
  const notFound = await env.call('/magpie/model/toggle', {
    method: 'POST',
    body: { modelId: 'trae-cn/not-exists', enabled: true },
  })
  assert.equal(notFound.code, 404)

  // 启用未暴露模型（带 requestId 并发幂等）
  const [on1, on2] = await Promise.all([
    env.call('/magpie/model/toggle', {
      method: 'POST',
      body: { modelId: 'trae-cn/minimax-m4', enabled: true, rev: ov0.rev, requestId: 'req-1' },
    }),
    env.call('/magpie/model/toggle', {
      method: 'POST',
      body: { modelId: 'trae-cn/minimax-m4', enabled: true, rev: ov0.rev, requestId: 'req-1' },
    }),
  ])
  assert.equal(on1.ok, true)
  assert.equal(on1.enabled, true)
  assert.equal(on1.prevEnabled, false)
  assert.equal(on1.changed, true)
  assert.notEqual(on1.rev, ov0.rev)
  assert.equal(on2.ok, true)
  assert.equal(on2.idempotentReplay, true)
  assert.equal(cliCalls.length, 3)
  assert.deepEqual(cliCalls[2].args, ['provider', 'models', 'trae-cn', '+minimax-m4'])

  // 同一 requestId 不同参数拒绝
  const conflictReq = await env.call('/magpie/model/toggle', {
    method: 'POST',
    body: { modelId: 'trae-cn/minimax-m4', enabled: false, requestId: 'req-1' },
  })
  assert.equal(conflictReq.code, 400)

  // 往返关闭
  const off1 = await env.call('/magpie/model/toggle', {
    method: 'POST',
    body: { provider: 'trae-cn', model: 'minimax-m4', enabled: false, rev: on1.rev },
  })
  assert.equal(off1.ok, true)
  assert.equal(off1.enabled, false)
  assert.equal(off1.prevEnabled, true)
  assert.equal(off1.rev, ov0.rev)
  assert.deepEqual(cliCalls[cliCalls.length - 1].args, ['provider', 'models', 'trae-cn', '-minimax-m4'])

  // 限流 429（toggle 20/分/IP）
  let saw429 = false
  for (let i = 0; i < 20; i++) {
    const r = await env.call('/magpie/model/toggle', {
      method: 'POST',
      body: { modelId: 'trae-cn/minimax-m4', enabled: false },
    })
    if (r.code === 429) {
      saw429 = true
      assert.ok(r.retryAfter >= 1)
      break
    }
  }
  assert.equal(saw429, true, '超过 20 次/分应触发 429 限流')
})

test('限流 429、历史合并与环形快照、/overview 兼容摘要与离线降级', async (t) => {
  const mDir = mkdtempSync(join(tmpdir(), 'mc-magpie-hist-'))
  t.after(() => rmSync(mDir, { recursive: true, force: true }))
  writeFileSync(join(mDir, 'providers.json'), JSON.stringify({
    providers: [{ id: 'trae-cn', models: ['Doubao-Seed-2.1-Turbo'], pickedFrom: ['Doubao-Seed-2.1-Turbo'] }],
  }))
  writeFileSync(join(mDir, 'quotas.json'), JSON.stringify({
    'trae-cn/alice': {
      at: '2026-12-15T14:00:00Z',
      quota: {
        provider: 'trae-cn',
        name: 'Trae CN',
        user: 'alice@example.com',
        windows: [{ name: 'Credits', used: 40, resetsAt: '2026-12-27T16:00:07Z' }],
      },
    },
  }))

  const mock = makeMockMagpieServer()
  let offlineMode = false
  const env = makeEnv(t, {
    magpieDir: mDir,
    fetchImpl: async (url, init) => {
      if (offlineMode) throw new Error('ECONNREFUSED')
      return mock.fetchImpl(url, init)
    },
    execFileImpl: async () => ({ stdout: '', stderr: '' }),
  })

  // /overview 兼容附带 magpie 摘要
  const rootOv = await env.call('/overview')
  assert.equal(rootOv.ok, true)
  assert.equal(rootOv.magpie.available, true)
  assert.equal(rootOv.magpie.healthy, true)
  assert.equal(rootOv.magpie.lowQuotaCount, 1)
  assert.equal(rootOv.magpie.minRemainingPct, 15)

  // /magpie/overview 写入本地环形历史
  const magOv = await env.call('/magpie/overview')
  assert.equal(magOv.ok, true)
  const ringFile = join(env.extDir, 'magpie-history.json')
  const ring = JSON.parse(readFileSync(ringFile, 'utf8'))
  assert.ok(ring.series['trae-cn|al***@example.com|Credits'])
  assert.ok(ring.series['trae-cn|用户8075851630|Credits'])

  // 24h 与 7d 历史聚合
  const h24 = await env.call('/magpie/history', { url: '/magpie/history?range=24h&provider=trae-cn' })
  assert.equal(h24.ok, true)
  assert.equal(h24.consumption.period, 'today')
  assert.equal(h24.consumption.bucket, 'hour')
  const s1 = h24.series.find((s) => s.accountLabel === 'al***@example.com')
  assert.ok(s1.baseline, '24h 窗口应保留窗口前基线点')
  assert.ok(s1.points.length >= 2)
  assert.equal(s1.summary.resetCount, 1)

  const badRange = await env.call('/magpie/history', { url: '/magpie/history?range=90d' })
  assert.equal(badRange.code, 400)
  const badProv = await env.call('/magpie/history', { url: '/magpie/history?provider=trae;id' })
  assert.equal(badProv.code, 400)

  // /quota/refresh 限流（6/分/IP）
  for (let i = 0; i < 6; i++) {
    const r = await env.call('/magpie/quota/refresh', { method: 'POST', body: {} })
    assert.equal(r.ok, true)
    assert.equal(r.cooldownSec, 30)
  }
  const r429 = await env.call('/magpie/quota/refresh', { method: 'POST', body: {} })
  assert.equal(r429.code, 429)
  assert.ok(r429.retryAfter >= 1)

  // 离线降级：有本地缓存文件时返回 degraded: true
  offlineMode = true
  env.advanceTime(20_000)
  const degradedOv = await env.call('/magpie/overview')
  assert.equal(degradedOv.ok, true)
  assert.equal(degradedOv.available, false)
  assert.equal(degradedOv.gatewayOnline, false)
  assert.equal(degradedOv.degraded, true)
  assert.equal(degradedOv.reason, 'gateway_offline')
  assert.equal(degradedOv.accounts.length, 1)
  assert.equal(degradedOv.accounts[0].accountLabel, 'al***@example.com')

  const degradedToggle = await env.call('/magpie/model/toggle', {
    method: 'POST',
    body: { modelId: 'trae-cn/Doubao-Seed-2.1-Turbo', enabled: false },
  })
  assert.equal(degradedToggle.code, 502)

  // 无磁盘文件且离线时返回 available: false（not_installed）
  const emptyEnv = makeEnv(t, {
    magpieDir: '',
    fetchImpl: async () => { throw new Error('ECONNREFUSED') },
  })
  const emptyOv = await emptyEnv.call('/magpie/overview')
  assert.equal(emptyOv.ok, true)
  assert.equal(emptyOv.available, false)
  assert.equal(emptyOv.reason, 'not_installed')

  // 超时返回 504 与 gateway_timeout，且冷却账号将 overview.magpie.healthy 置为 false
  const timeoutEnv = makeEnv(t, {
    magpieDir: '',
    fetchImpl: async () => {
      const e = new Error('aborted')
      e.name = 'AbortError'
      throw e
    },
  })
  const timeoutRefresh = await timeoutEnv.call('/magpie/quota/refresh', { method: 'POST', body: {} })
  assert.equal(timeoutRefresh.code, 504)
  const timeoutOv = await timeoutEnv.call('/magpie/overview')
  assert.equal(timeoutOv.reason, 'gateway_timeout')

  const cooldownEnv = makeEnv(t, {
    magpieDir: '',
    fetchImpl: async (url) => {
      const u = new URL(url)
      if (u.pathname === '/v1/magpie/quotas') {
        return new Response(JSON.stringify({
          data: [{
            provider: 'trae-cn',
            name: 'Trae CN',
            user: 'u1',
            windows: [{ name: 'Credits', used: 100, remaining: 0, holdsWhy: 'cooldown' }],
          }],
        }), { status: 200 })
      }
      if (u.pathname === '/v1/models') return new Response(JSON.stringify({ data: [] }), { status: 200 })
      return new Response(JSON.stringify({ data: [] }), { status: 200 })
    },
  })
  const cdSummary = await cooldownEnv.call('/overview')
  assert.equal(cdSummary.magpie.available, true)
  assert.equal(cdSummary.magpie.healthy, false)
  assert.equal(cdSummary.magpie.cooldownAccountCount, 1)
})
