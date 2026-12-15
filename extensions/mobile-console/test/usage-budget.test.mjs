// 消耗统计与预算护栏单测：覆盖 /usage、/budget、/overview 增量摘要及 /budget/patch 校验、乐观锁与限流。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

async function makeEnv(t, overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'mc-usage-test-'))
  const prevDataDir = process.env.AURABOT_DATA_DIR
  process.env.AURABOT_DATA_DIR = dir
  const extDir = join(dir, 'modules-data', 'mobile-console')
  mkdirSync(extDir, { recursive: true })

  const usageMod = await import('../../../src/core/usage.js')
  const budgetMod = await import('../../../src/core/budget.js')
  const offpeakMod = await import('../../../src/core/offpeak.js')
  const mod = (await import('../index.mjs')).default

  usageMod.initUsage()
  t.after(() => {
    usageMod.closeUsage()
    if (prevDataDir === undefined) delete process.env.AURABOT_DATA_DIR
    else process.env.AURABOT_DATA_DIR = prevDataDir
    rmSync(dir, { recursive: true, force: true })
  })

  const nowMs = Date.UTC(2026, 11, 15, 3, 0, 0) // 北京时间 2026-12-15 11:00:00（工作日峰时）
  usageMod.recordUsage({
    id: 'u1',
    module: '聊天',
    chat: 'private:10000001',
    provider: 'openai',
    model: 'gpt-5',
    usage: { inputTokens: 100000, outputTokens: 20000, cacheReadTokens: 50000 },
    at: nowMs - 60_000,
  })
  usageMod.recordUsage({
    id: 'u2',
    module: '聊天',
    chat: 'group:88889999',
    provider: 'deepseek',
    model: 'deepseek-chat',
    usage: { inputTokens: 50000, outputTokens: 10000, cacheReadTokens: 0 },
    at: nowMs - 86_400_000,
  })
  usageMod.recordUsage({
    id: 'u3',
    module: '记忆',
    task: '提炼',
    chat: 'private:22229999',
    provider: 'deepseek',
    model: 'deepseek-chat',
    usage: { inputTokens: 20000, outputTokens: 5000, cacheReadTokens: 10000 },
    at: nowMs - 120_000,
  })

  let cfg = {
    enabled: true,
    ownerQQ: '10000001',
    bridge: { http: true, token: 'tok' },
    cost: { offPeak: true, offPeakHolidays: [] },
    budget: {
      enabled: true,
      monthlyUSD: 50,
      window: 'calendar',
      warnPct: 80,
      hardPct: 95,
      fallbackModel: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'low' },
      pauseBackgroundAtHard: true,
      blockChatAtHard: false,
      notifyOwner: true,
    },
    ...(overrides.cfg || {}),
  }

  const availableModels = overrides.availableModels || [
    { provider: 'openai', model: 'gpt-5', name: 'GPT-5' },
    { provider: 'deepseek', model: 'deepseek-chat', name: 'DeepSeek Chat' },
  ]

  const routes = new Map()
  const fxCalls = []
  const fakeFxLib = {
    createUsageFx: () => async (refresh) => {
      fxCalls.push(Boolean(refresh))
      return { date: '2026-12-15', rates: { EUR: 1, CNY: 7.2, USD: 1.1 } }
    },
  }

  const libs = {
    'core/usage.js': usageMod,
    'core/budget.js': budgetMod,
    'core/offpeak.js': offpeakMod,
    'core/usage-fx.js': fakeFxLib,
  }

  const api = {
    id: 'mobile-console',
    version: '1.0.0',
    apiVersion: 1,
    dataDir: (...p) => {
      mkdirSync(extDir, { recursive: true })
      return join(extDir, ...p)
    },
    config: () => cfg,
    setConfig: (patch) => {
      cfg = typeof patch === 'function' ? patch(cfg) : { ...cfg, ...patch }
      return cfg
    },
    settings: () => ({ token: '' }),
    log: { info() {}, warn() {}, error() {}, debug() {} },
    lib: (k) => libs[k],
    use: () => null,
    has: () => false,
    on: () => () => {},
    onDispose: () => () => {},
    route: (path, handler, options) => { routes.set(path, { handler, options }); return () => routes.delete(path) },
    core: {
      bridge: { authorized: (req) => req?.headers?.authorization === 'Bearer tok' },
      listModels: async () => availableModels,
      http: {
        body: async (req) => req.body || {},
        query: (req) => {
          const u = new URL(req.url || '/', 'http://127.0.0.1')
          return Object.fromEntries(u.searchParams.entries())
        },
        send: (res, status, body, type) => { res.statusCode = status; res.type = type; res.body = body },
      },
    },
  }

  mod.setup(api, {
    startedAt: 1000,
    dataRoot: dir,
    modulesDataRoot: join(dir, 'modules-data'),
    usageLib: usageMod,
    budgetLib: budgetMod,
    fxLib: fakeFxLib,
    offpeakLib: offpeakMod,
    now: () => nowMs,
  })

  const call = (path, { method = 'GET', body, url, auth = 'Bearer tok', contentType, ip = '198.51.100.10' } = {}) => {
    const routePath = path.split('?')[0]
    const headers = {}
    if (auth) headers.authorization = auth
    if (contentType !== undefined) headers['content-type'] = contentType
    else if (method === 'POST') headers['content-type'] = 'application/json'
    return routes.get(routePath).handler({
      method,
      url: url || path,
      headers,
      socket: { remoteAddress: ip },
      body,
    }, { setHeader() {}, end() {} })
  }

  return { call, getCfg: () => cfg, fxCalls }
}

test('GET /usage、/budget 与 /overview 摘要字段完整，byChat 脱敏且支持 range/fx', async (t) => {
  const { call, fxCalls } = await makeEnv(t)

  const u7 = await call('/usage?range=7')
  assert.equal(u7.ok, true)
  assert.equal(u7.range, '7')
  assert.equal(u7.budget.enabled, true)
  assert.equal(u7.budget.monthlyUSD, 50)
  assert.equal(u7.offPeak.enabled, true)
  assert.equal(u7.offPeak.isPeak, true)
  assert.equal(u7.offPeak.deferred, true)
  assert.ok(u7.offPeak.nextChange?.at > 0)
  assert.match(u7.rev, /^sha1:[0-9a-f]{16}$/)
  assert.equal(fxCalls.at(-1), false)

  const labels = u7.current.byChat.map((x) => x.label)
  assert.ok(labels.includes('主人私聊'))
  assert.ok(labels.includes('群 9999'))
  assert.ok(labels.includes('私聊 9999'))

  const uToday = await call('/usage?range=today&fx=refresh')
  assert.equal(uToday.range, 'today')
  assert.equal(fxCalls.at(-1), true)
  assert.equal(uToday.current.runs, 2)

  for (const r of ['yesterday', '30', 'month', 'all']) {
    const res = await call(`/usage?range=${r}`)
    assert.equal(res.ok, true)
    assert.equal(res.range, r)
  }

  const b = await call('/budget')
  assert.equal(b.ok, true)
  assert.equal(b.config.monthlyUSD, 50)
  assert.equal(b.config.fallbackModel.model, 'deepseek-chat')

  const ov = await call('/overview')
  assert.equal(ov.ok, true)
  assert.deepEqual(ov.outbox, { count: 0, oldestAt: 0, unavailable: true })
  assert.equal(ov.budget.enabled, true)
  assert.equal(ov.budget.level, 'ok')
})

test('POST /budget/patch：鉴权、参数校验、乐观锁 409、更新联动与 429 限流', async (t) => {
  const { call, getCfg } = await makeEnv(t)

  const unauth = await call('/budget/patch', { method: 'POST', auth: '', body: { monthlyUSD: 80 } })
  assert.equal(unauth.code, 401)

  const getBad = await call('/budget/patch', { method: 'GET' })
  assert.equal(getBad.code, 400)

  const nonJson = await call('/budget/patch', { method: 'POST', contentType: 'text/plain', body: { monthlyUSD: 80 } })
  assert.equal(nonJson.code, 400)

  const b0 = await call('/budget')
  const stale = await call('/budget/patch', { method: 'POST', body: { rev: 'sha1:0000000000000000', monthlyUSD: 80 } })
  assert.equal(stale.code, 409)

  const badThresh = await call('/budget/patch', { method: 'POST', body: { rev: b0.rev, warnPct: 90, hardPct: 80 } })
  assert.equal(badThresh.code, 400)

  const badModel = await call('/budget/patch', {
    method: 'POST',
    body: { rev: b0.rev, fallbackModel: { provider: 'nope', model: 'ghost' } },
  })
  assert.equal(badModel.code, 400)

  const okPatch = await call('/budget/patch', {
    method: 'POST',
    body: {
      rev: b0.rev,
      monthlyUSD: 120,
      window: 'rolling30',
      warnPct: 75,
      hardPct: 90,
      blockChatAtHard: true,
      offPeak: false,
      fallbackModel: { provider: 'openai', model: 'gpt-5', reasoningEffort: 'high' },
    },
  })
  assert.equal(okPatch.ok, true)
  assert.notEqual(okPatch.rev, b0.rev)
  assert.equal(okPatch.config.monthlyUSD, 120)
  assert.equal(okPatch.config.window, 'rolling30')
  assert.equal(okPatch.config.blockChatAtHard, true)
  assert.equal(okPatch.offPeak.enabled, false)
  assert.equal(getCfg().budget.fallbackModel.model, 'gpt-5')
  assert.equal(getCfg().cost.offPeak, false)

  // 清空兜底模型
  const cleared = await call('/budget/patch', {
    method: 'POST',
    body: { rev: okPatch.rev, fallbackModel: null },
  })
  assert.equal(cleared.ok, true)
  assert.equal(cleared.config.fallbackModel.provider, '')
  assert.equal(cleared.config.fallbackModel.model, '')

  // 限流（max: 15）
  let hit429 = false
  for (let i = 0; i < 20; i++) {
    const r = await call('/budget/patch', { method: 'POST', ip: '198.51.100.77', body: { monthlyUSD: 100 + i } })
    if (r.code === 429) { hit429 = true; break }
  }
  assert.equal(hit429, true)
})
