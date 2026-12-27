// 端到端集成测试：在真实 src/host.js 宿主下安装 mobile-console 与 oas-notify，
// 验证远端 Bearer 放行、恶意 Host 豁免、反向挂载、乱序重装及停用 403/moduleOff 安全边界。

import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = fileURLToPath(new URL('../../../', import.meta.url))
const OWNER = '10000001'
const BOT = '20000002'

let dataDir, fake, api, token

function installExt(id, destRoot) {
  const src = join(REPO, 'extensions', id)
  const dst = join(destRoot, 'modules', id)
  const copyDir = (s, d) => {
    if (!existsSync(s)) return
    mkdirSync(d, { recursive: true })
    for (const entry of readdirSync(s, { withFileTypes: true })) {
      const sf = join(s, entry.name)
      const df = join(d, entry.name)
      if (entry.isDirectory()) {
        if (entry.name === 'test' || entry.name === 'scripts' || entry.name === 'node_modules') continue
        copyDir(sf, df)
      } else if (entry.isFile() && !/\.test\.m?js$/.test(entry.name)) {
        copyFileSync(sf, df)
      }
    }
  }
  copyDir(src, dst)
}

const PNG = (() => {
  const b = Buffer.alloc(80)
  b[0] = 0x89; b[1] = 0x50; b[2] = 0x4e; b[3] = 0x47
  b.writeUInt32BE(240, 16)
  b.writeUInt32BE(240, 20)
  return b
})()

const auth = () => ({ authorization: 'Bearer ' + token })
const BASE = '/ext/mobile-console'

before(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'aurabot-mc-e2e-'))
  process.env.AURABOT_DATA_DIR = dataDir
  process.env.AURABOT_WORKSPACE = join(dataDir, 'ws')
  mkdirSync(join(dataDir, 'ws'), { recursive: true })
  writeFileSync(join(dataDir, 'config.json'), JSON.stringify({
    enabled: true, dryRun: true, setupDone: true,
    botQQ: BOT, ownerQQ: OWNER,
    allow: { private: [OWNER], groups: [] },
    snowluma: { autoStart: false, autoAttach: false, dir: join(dataDir, 'no-snowluma') },
    voice: { engine: 'windows', autoChance: 0 },
    stickers: { autoChance: 0 },
  }))
  installExt('mobile-console', dataDir)
  installExt('oas-notify', dataDir)
  installExt('muse-notify', dataDir)
  installExt('douyin-save', dataDir)
  installExt('agy-console', dataDir)

  const { createFakeDsh } = await import('../../../test/helpers/fake-dsh.js')
  const { savePainting } = await import('../../../src/features/paintings.js')
  fake = createFakeDsh({ brain: async () => '嗯' })
  fake.ctx.webServer.port = 5099
  const host = await import('../../../src/host.js')
  api = host.apply(fake.ctx)
  await api.ready.catch(() => {})

  api.setConfig({ ...api.getConfig(), bridge: { ...api.getConfig().bridge, http: true } })
  token = (await fake.call('/bridge/token', null, { host: '127.0.0.1:5099' })).json().token

  await api.stickers.addFromBuffer(PNG, { name: '测试表情', tags: ['开心'], from: 'test', toQQ: false })
  basename(savePainting(PNG, '测试画作'))
  api.memory.add({ text: '手机控制台集成测试记忆', aboutName: '测试人', about: '123', importance: 0.5, source: 'panel' })
})

after(async () => {
  try { fake?.dispose() } catch {}
  if (dataDir) rmSync(dataDir, { recursive: true, force: true })
})

test('远端 + Bearer 访问 /ext/mobile-console/* 全通，无 Bearer 返回 code:401，恶意 Host 豁免', async () => {
  const paths = [
    '/info', '/overview', '/self', '/memory', '/expression', '/platforms', '/system', '/logs',
    '/stickers', '/gallery', '/memories', '/memory/graph-state', '/persona/overview',
    '/usage', '/budget', '/models/overview',
  ]
  for (const p of paths) {
    const okRes = await fake.call(BASE + p, null, { host: 'evil.example', ...auth() }, '203.0.113.7')
    assert.equal(okRes.status, 200, `${p} 应返回 HTTP 200`)
    assert.equal(okRes.json().ok, true, `${p} 业务应返回 ok:true`)

    const noAuth = await fake.call(BASE + p, null, {}, '203.0.113.7')
    assert.equal(noAuth.status, 200)
    assert.equal(noAuth.json().code, 401, `${p} 未鉴权应返回 code:401`)
  }

  const infoRes = (await fake.call(BASE + '/info', null, auth(), '203.0.113.7')).json()
  assert.equal(typeof infoRes.startedAt, 'number')
  assert.ok(infoRes.startedAt > 0)

  const sendRes = (await fake.call(BASE + '/send', { text: '手机控制台测试发送' }, { ...auth(), 'content-type': 'application/json' }, '203.0.113.7')).json()
  assert.equal(sendRes.ok, true, sendRes.message)
  assert.equal(sendRes.status, 'dryrun')
})

test('组网透明代理端到端：未配置回 moduleOff，配置真实回环 HTTP 服务后全通', async (t) => {
  const noAuth = await fake.call(BASE + '/network/topology', null, {}, '203.0.113.7')
  assert.equal(noAuth.json().code, 401)

  const offRes = await fake.call(BASE + '/network/topology', null, { host: 'evil.example', ...auth() }, '203.0.113.7')
  assert.equal(offRes.status, 200)
  assert.equal(offRes.json().ok, false)
  assert.equal(offRes.json().moduleOff, true)

  const calls = []
  const srv = createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      const body = raw ? JSON.parse(raw) : null
      calls.push({ method: req.method, url: req.url, viewerIp: req.headers['x-viewer-ip'], body })
      res.setHeader('content-type', 'application/json; charset=utf-8')
      if (req.url === '/api/topology') {
        res.end(JSON.stringify({ ok: true, viewerNodeId: 'n1', peers: [{ id: 'n1', linkTier: 'p2p', rttMs: 12 }] }))
        return
      }
      if (req.url === '/api/ping') {
        res.end(JSON.stringify({ ok: true, mode: body?.mode, results: [{ id: body?.targetId || 'n1', rttMs: 11, ok: true }] }))
        return
      }
      if (req.url === '/api/alias') {
        res.end(JSON.stringify({ ok: true, id: body?.id, alias: body?.alias, prevAlias: '旧别名' }))
        return
      }
      res.statusCode = 404
      res.end(JSON.stringify({ ok: false }))
    })
  })
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => srv.close(resolve)))
  const { port } = srv.address()

  api.setConfig({
    ...api.getConfig(),
    ext: {
      ...(api.getConfig().ext || {}),
      'mobile-console': {
        ...(api.getConfig().ext?.['mobile-console'] || {}),
        tsTopoUrl: `http://127.0.0.1:${port}`,
      },
    },
  })

  const topoRes = await fake.call(BASE + '/network/topology', null, { host: 'evil.example', ...auth() }, '100.64.0.88')
  assert.equal(topoRes.status, 200)
  assert.equal(topoRes.json().ok, true)
  assert.equal(topoRes.json().viewerNodeId, 'n1')

  const pingSingle = await fake.call(BASE + '/network/ping', { mode: 'single', targetId: 'n1' }, { ...auth(), 'content-type': 'application/json' }, '100.64.0.88')
  assert.equal(pingSingle.json().ok, true)
  assert.equal(pingSingle.json().mode, 'single')

  const pingAll = await fake.call(BASE + '/network/ping', { mode: 'all' }, { ...auth(), 'content-type': 'application/json' }, '100.64.0.88')
  assert.equal(pingAll.json().ok, true)
  assert.equal(pingAll.json().mode, 'all')

  const aliasRes = await fake.call(BASE + '/network/alias', { id: 'n1', alias: '主力手机' }, { ...auth(), 'content-type': 'application/json' }, '100.64.0.88')
  assert.equal(aliasRes.json().ok, true)
  assert.equal(aliasRes.json().alias, '主力手机')
  assert.equal(aliasRes.json().prevAlias, '旧别名')

  assert.equal(calls.length, 4)
  assert.equal(calls[0].viewerIp, '100.64.0.88')
  assert.deepEqual(calls[3].body, { id: 'n1', alias: '主力手机' })
})

test('Magpie 额度与模型状态端到端：鉴权、真实回环服务聚合、/overview 摘要与停用 403', async (t) => {
  const noAuth = await fake.call(BASE + '/magpie/overview', null, {}, '203.0.113.7')
  assert.equal(noAuth.json().code, 401)

  const srv = createServer((req, res) => {
    res.setHeader('content-type', 'application/json; charset=utf-8')
    const u = new URL(req.url || '/', 'http://127.0.0.1')
    if (u.pathname === '/v1/magpie/quotas') {
      res.end(JSON.stringify({
        object: 'list',
        data: [{
          provider: 'trae-cn',
          name: 'Trae CN',
          kind: 'subscription',
          plan: 'Credits',
          user: 'e2e@example.com',
          pin: 'trae-cn/e2e1',
          windows: [{ name: 'Credits', used: 25, remaining: 75, resetsAt: '2026-12-27T16:00:07Z', amount: 250, limit: 1000, unit: 'credits' }],
        }],
      }))
      return
    }
    if (u.pathname === '/v1/magpie/accounts') {
      res.end(JSON.stringify({ object: 'list', data: [{ provider: 'trae-cn', pin: 'trae-cn/e2e1', user: 'e2e@example.com', on: true }] }))
      return
    }
    if (u.pathname === '/v1/models') {
      res.end(JSON.stringify({ data: [{ id: 'trae-cn/deepseek-v4.1-flash', owned_by: 'trae-cn', display_name: 'DeepSeek V4.1 Flash' }] }))
      return
    }
    if (u.pathname === '/v1/magpie/usage') {
      res.end(JSON.stringify({ period: u.searchParams.get('period') || '7d', bucket: 'day', calls: 3, errors: 0, credits: 1.5, cost: 0.01, series: [], models: [], accounts: [] }))
      return
    }
    if (u.pathname === '/v1/magpie/quotas/history') {
      res.end(JSON.stringify({ data: [{ provider: 'trae-cn', user: 'e2e@example.com', lines: [{ name: 'Credits', points: [{ at: '2026-12-15T10:00:00Z', left: 75 }] }] }] }))
      return
    }
    if (u.pathname === '/v1/magpie/quotas/refresh' && req.method === 'POST') {
      res.end(JSON.stringify({ object: 'list', data: [] }))
      return
    }
    res.statusCode = 404
    res.end(JSON.stringify({ ok: false }))
  })
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => srv.close(resolve)))
  const { port } = srv.address()

  api.setConfig({
    ...api.getConfig(),
    ext: {
      ...(api.getConfig().ext || {}),
      'mobile-console': {
        ...(api.getConfig().ext?.['mobile-console'] || {}),
        magpieGatewayUrl: `http://127.0.0.1:${port}`,
      },
    },
  })

  const magOv = (await fake.call(BASE + '/magpie/overview', null, { host: 'evil.example', ...auth() }, '203.0.113.7')).json()
  assert.equal(magOv.ok, true)
  assert.equal(magOv.available, true)
  assert.equal(magOv.accounts[0].accountLabel, 'e2***@example.com')
  assert.equal(magOv.models[0].modelId, 'trae-cn/deepseek-v4.1-flash')

  const magHist = (await fake.call(BASE + '/magpie/history?range=7d', null, auth(), '203.0.113.7')).json()
  assert.equal(magHist.ok, true)
  assert.equal(magHist.series.length, 1)

  const magRef = (await fake.call(BASE + '/magpie/quota/refresh', {}, { ...auth(), 'content-type': 'application/json' }, '203.0.113.7')).json()
  assert.equal(magRef.ok, true)
  assert.equal(magRef.cooldownSec, 30)

  const rootOv = (await fake.call(BASE + '/overview', null, auth(), '203.0.113.7')).json()
  assert.equal(rootOv.magpie.available, true)
  assert.equal(rootOv.magpie.minRemainingPct, 75)
})

test('消耗预算与模型方案端到端：真宿主配置落盘、热更新与撤销，停用扩展回 403', async () => {
  const jsonHeaders = { ...auth(), 'content-type': 'application/json' }
  const b0 = (await fake.call(BASE + '/budget', null, auth(), '203.0.113.7')).json()
  assert.equal(b0.ok, true)

  const patched = (await fake.call(BASE + '/budget/patch', {
    rev: b0.rev,
    enabled: true,
    monthlyUSD: 88,
    warnPct: 70,
    hardPct: 90,
    fallbackModel: { provider: 'fake', model: 'fake-1', reasoningEffort: 'low' },
  }, jsonHeaders, '203.0.113.7')).json()
  assert.equal(patched.ok, true)
  assert.equal(api.getConfig().budget.enabled, true)
  assert.equal(api.getConfig().budget.monthlyUSD, 88)

  const ovWithBudget = (await fake.call(BASE + '/overview', null, auth(), '203.0.113.7')).json()
  assert.equal(ovWithBudget.budget.enabled, true)
  assert.equal(ovWithBudget.budget.monthlyUSD, 88)

  const m0 = (await fake.call(BASE + '/models/overview', null, auth(), '203.0.113.7')).json()
  assert.equal(m0.ok, true)
  assert.ok(m0.availableModels.some((m) => m.provider === 'fake' && m.model === 'fake-1'))

  const slotRes = (await fake.call(BASE + '/models/slot', {
    slotId: 'chat.global',
    value: { provider: 'fake', model: 'm-pdef', reasoningEffort: 'low', vision: 'auto' },
    rev: m0.rev,
  }, jsonHeaders, '203.0.113.7')).json()
  assert.equal(slotRes.ok, true)
  assert.equal(api.getConfig().model.model, 'm-pdef')

  const saveP1 = (await fake.call(BASE + '/models/presets/save', {
    id: 'e2e-p1',
    name: 'E2E 方案一',
    fromCurrent: true,
  }, jsonHeaders, '203.0.113.7')).json()
  assert.equal(saveP1.ok, true)

  const saveP2 = (await fake.call(BASE + '/models/presets/save', {
    id: 'e2e-p2',
    name: 'E2E 方案二',
    slots: { 'chat.global': { provider: 'fake', model: 'm-gdef', reasoningEffort: 'low', vision: 'auto' } },
  }, jsonHeaders, '203.0.113.7')).json()
  assert.equal(saveP2.ok, true)

  const applied = (await fake.call(BASE + '/models/presets/apply', {
    id: 'e2e-p2',
    rev: saveP2.rev,
  }, jsonHeaders, '203.0.113.7')).json()
  assert.equal(applied.ok, true)
  assert.equal(api.getConfig().model.model, 'm-gdef')

  const restored = (await fake.call(BASE + '/models/presets/restore', {
    snapshot: applied.previousSnapshot,
    rev: applied.rev,
  }, jsonHeaders, '203.0.113.7')).json()
  assert.equal(restored.ok, true)
  assert.equal(api.getConfig().model.model, 'm-pdef')
})

test('备份管理与受控下载端到端：仅配置打包、默认禁下载 403、开开关后拉取真实 ZIP', async () => {
  const list0 = (await fake.call(BASE + '/backups', null, auth(), '203.0.113.7')).json()
  assert.equal(list0.ok, true)
  assert.equal(list0.downloadEnabled, false)

  const created = (await fake.call(
    BASE + '/backup/create',
    { configOnly: true },
    { ...auth(), 'content-type': 'application/json' },
    '203.0.113.7',
    'POST',
  )).json()
  assert.equal(created.ok, true)
  assert.equal(created.configOnly, true)

  let list1 = null
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 50))
    list1 = (await fake.call(BASE + '/backups', null, auth(), '203.0.113.7')).json()
    if (list1.items.length > 0 && !list1.job?.running) break
  }
  assert.equal(list1.items.length > 0, true)
  const cfgZip = list1.items[0]
  assert.equal(cfgZip.kind, 'config')
  assert.equal(cfgZip.downloadable, false)

  // 默认关闭下载开关时返回 HTTP 403
  const denied = await fake.call(BASE + '/backup/download?name=' + encodeURIComponent(cfgZip.name), null, auth(), '203.0.113.7')
  assert.equal(denied.status, 403)

  // 开启 allowBackupDownload 后可正常下载且前 4 字节为 ZIP 魔数 PK\x03\x04
  api.setConfig({
    ...api.getConfig(),
    ext: {
      ...(api.getConfig().ext || {}),
      'mobile-console': {
        ...(api.getConfig().ext?.['mobile-console'] || {}),
        allowBackupDownload: true,
      },
    },
  })
  const dl = await fake.call(BASE + '/backup/download?name=' + encodeURIComponent(cfgZip.name), null, auth(), '203.0.113.7')
  assert.equal(dl.status, 200)
  const rawBuf = Buffer.isBuffer(dl.raw()) ? dl.raw() : Buffer.from(dl.raw())
  assert.equal(rawBuf.subarray(0, 4).toString('hex'), '504b0304')
})

test('Muse 提醒反向挂载、/overview 摘要、控制幂等、热重装与停用降级', async (t) => {
  const { shanghaiCycleDate } = await import('../../muse-notify/lib/format.mjs')
  const todayCycle = shanghaiCycleDate()

  for (const p of ['/muse-notify/overview', '/muse-notify/reminders']) {
    const noAuth = await fake.call(BASE + p, null, {}, '203.0.113.7')
    assert.equal(noAuth.json().code, 401)
  }
  const noAuthCtrl = await fake.call(BASE + '/muse-notify/control', { action: 'resume' }, { 'content-type': 'application/json' }, '203.0.113.7', 'POST')
  assert.equal(noAuthCtrl.json().code, 401)

  const controls = []
  const controlCalls = []
  const reminders = [{
    reminderId: 'rem_mc_e2e_1',
    seq: 1,
    trigger: 'muse_notify',
    state: 'pending',
    scope: 'type:game_unchecked',
    cycleDate: todayCycle,
    type: 'game_unchecked',
    title: '游戏每日还没打卡',
    body: '阴阳师、绝区零 今天还没打卡。',
    data: { date: todayCycle, unchecked_games: ['阴阳师', '绝区零'] },
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    deliveredAt: null,
  }]

  const srv = createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1')
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      const body = raw ? JSON.parse(raw) : {}
      res.setHeader('content-type', 'application/json; charset=utf-8')
      if (u.pathname === '/health') {
        res.end(JSON.stringify({
          ok: true,
          cycleDate: todayCycle,
          pendingCount: reminders.filter((r) => r.state === 'pending').length,
          activeSnoozeCount: controls.filter((c) => c.status === 'snoozed').length,
          activeControlCount: controls.length,
          sseClients: 1,
          uptimeSec: 120,
        }))
        return
      }
      if (u.pathname === '/v1/controls') {
        res.end(JSON.stringify({ ok: true, cycleDate: todayCycle, controls }))
        return
      }
      if (u.pathname === '/v1/reminders/pending') {
        res.end(JSON.stringify({ ok: true, cycleDate: todayCycle, reminders: reminders.filter((r) => r.state === 'pending') }))
        return
      }
      if (u.pathname === '/v1/reminders') {
        res.end(JSON.stringify({ ok: true, reminders }))
        return
      }
      if (u.pathname === '/v1/control' && req.method === 'POST') {
        const scope = body.scope || 'type:game_unchecked'
        const ctrl = {
          scope,
          cycleDate: todayCycle,
          status: body.action === 'mute_today' ? 'muted' : body.action === 'complete' ? 'completed' : body.action === 'snooze' ? 'snoozed' : 'idle',
          snoozeUntil: body.action === 'snooze' ? new Date(Date.now() + 1800_000).toISOString() : null,
        }
        controlCalls.push({ path: u.pathname, body, ctrl })
        const idx = controls.findIndex((c) => c.scope === scope)
        if (idx >= 0) controls[idx] = ctrl
        else controls.push(ctrl)
        res.end(JSON.stringify({ ok: true, control: ctrl, cancelledReminderIds: [] }))
        return
      }
      if (u.pathname === '/v1/events/stream') {
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
        res.write(`event: connected\ndata: ${JSON.stringify({ ok: true, seq: 1, cycleDate: todayCycle })}\n\n`)
        return
      }
      res.statusCode = 404
      res.end(JSON.stringify({ ok: false }))
    })
  })
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => srv.close(resolve)))
  const { port } = srv.address()

  api.setConfig({
    ...api.getConfig(),
    ext: {
      ...(api.getConfig().ext || {}),
      'muse-notify': {
        ...(api.getConfig().ext?.['muse-notify'] || {}),
        baseUrl: `http://127.0.0.1:${port}`,
      },
    },
  })

  const ov1 = (await fake.call(BASE + '/muse-notify/overview', null, { host: 'evil.example', ...auth() }, '203.0.113.7')).json()
  assert.equal(ov1.ok, true)
  assert.equal(ov1.moduleOff, false)
  assert.equal(ov1.online, true)
  assert.equal(ov1.cycleDate, todayCycle)
  assert.equal(ov1.pendingReminders.length, 1)
  assert.equal(ov1.settingsSummary.targetLabel, '主人私聊')
  assert.doesNotMatch(JSON.stringify(ov1), new RegExp(`${OWNER}|:${port}`))

  const rems = (await fake.call(BASE + '/muse-notify/reminders?state=pending&limit=10', null, auth(), '203.0.113.7')).json()
  assert.equal(rems.ok, true)
  assert.equal(rems.items.length, 1)

  const rootOv1 = (await fake.call(BASE + '/overview', null, auth(), '203.0.113.7')).json()
  assert.equal(rootOv1.museNotify.available, true)
  assert.equal(rootOv1.museNotify.online, true)
  assert.deepEqual(rootOv1.museNotify.uncheckedGames, ['阴阳师', '绝区零'])
  assert.equal(rootOv1.museNotify.activeAlert.kind, 'pending')

  const jsonHeaders = { ...auth(), 'content-type': 'application/json' }
  const ctrl1 = (await fake.call(BASE + '/muse-notify/control', {
    action: 'mute_today',
    game: '阴阳师',
    reminderId: 'rem_mc_e2e_1',
    requestId: 'mc-e2e-1',
  }, jsonHeaders, '203.0.113.7', 'POST')).json()
  assert.equal(ctrl1.ok, true)
  assert.equal(ctrl1.idempotentReplay, false)
  assert.equal(controlCalls.at(-1).body.scope, 'game:阴阳师')

  const ctrlReplay = (await fake.call(BASE + '/muse-notify/control', {
    action: 'mute_today',
    game: '阴阳师',
    reminderId: 'rem_mc_e2e_1',
    requestId: 'mc-e2e-1',
  }, jsonHeaders, '203.0.113.7', 'POST')).json()
  assert.equal(ctrlReplay.ok, true)
  assert.equal(ctrlReplay.idempotentReplay, true)
  assert.equal(controlCalls.length, 1)

  const ctrlDiff = (await fake.call(BASE + '/muse-notify/control', {
    action: 'mute_today',
    game: '绝区零',
    reminderId: 'rem_mc_e2e_1',
    requestId: 'mc-e2e-1',
  }, jsonHeaders, '203.0.113.7', 'POST')).json()
  assert.equal(ctrlDiff.code, 400)

  const rootOv2 = (await fake.call(BASE + '/overview', null, auth(), '203.0.113.7')).json()
  assert.deepEqual(rootOv2.museNotify.uncheckedGames, ['绝区零'])
  assert.equal(rootOv2.museNotify.activeControlCount, 1)

  // 停用 muse-notify：先验 Bearer，再回 moduleOff:true（绝非 403），且 /overview 省略 museNotify
  api.setConfig({
    ...api.getConfig(),
    modules: { ...(api.getConfig().modules || {}), 'muse-notify': { enabled: false } },
  })
  await api.modules.sync()

  const noAuthOff = await fake.call(BASE + '/muse-notify/overview', null, {}, '203.0.113.7')
  assert.equal(noAuthOff.json().code, 401)

  const offOv = await fake.call(BASE + '/muse-notify/overview', null, auth(), '203.0.113.7')
  assert.equal(offOv.status, 200)
  assert.equal(offOv.json().ok, true)
  assert.equal(offOv.json().moduleOff, true)

  const offRems = await fake.call(BASE + '/muse-notify/reminders', null, auth(), '203.0.113.7')
  assert.equal(offRems.status, 200)
  assert.equal(offRems.json().ok, false)
  assert.equal(offRems.json().moduleOff, true)

  const offCtrl = await fake.call(BASE + '/muse-notify/control', { action: 'resume' }, jsonHeaders, '203.0.113.7', 'POST')
  assert.equal(offCtrl.status, 200)
  assert.equal(offCtrl.json().ok, false)
  assert.equal(offCtrl.json().moduleOff, true)

  const rootOvOff = (await fake.call(BASE + '/overview', null, auth(), '203.0.113.7')).json()
  assert.equal('museNotify' in rootOvOff, false)

  // 重新启用 muse-notify（热重装补挂）
  api.setConfig({
    ...api.getConfig(),
    modules: { ...(api.getConfig().modules || {}), 'muse-notify': { enabled: true } },
  })
  await api.modules.sync()

  const ovRe = (await fake.call(BASE + '/muse-notify/overview', null, auth(), '203.0.113.7')).json()
  assert.equal(ovRe.ok, true)
  assert.equal(ovRe.moduleOff, false)
  assert.equal(ovRe.online, true)
})

test('douyin-save 反向挂载、/overview douyinBox 摘要、/drafts/file 错误码与停用降级', async () => {
  // 未鉴权：JSON 路由返回 code:401，binary /drafts/file 返回真 HTTP 401
  const noAuthOv = await fake.call(BASE + '/douyin/overview', null, {}, '203.0.113.7')
  assert.equal(noAuthOv.json().code, 401)
  const noAuthFile = await fake.call(BASE + '/douyin/drafts/file?id=abcdef&asset=video', null, {}, '203.0.113.7')
  assert.equal(noAuthFile.status, 401)

  // 启用时：/douyin/overview 与主 /overview douyinBox 正常，/drafts/file 非法参数回真实 400（支持 x-aurabot-token）
  const dyOv = (await fake.call(BASE + '/douyin/overview', null, { host: 'evil.example', ...auth() }, '203.0.113.7')).json()
  assert.equal(dyOv.ok, true)
  assert.equal(dyOv.moduleOff, false)
  assert.equal(typeof dyOv.storage.maxBytes, 'number')

  const rootOv = (await fake.call(BASE + '/overview', null, auth(), '203.0.113.7')).json()
  assert.equal(rootOv.douyinBox.enabled, true)
  assert.equal(rootOv.douyinBox.readyCount, 0)

  const badFile = await fake.call(BASE + '/douyin/drafts/file?id=../bad&asset=video', null, { 'x-aurabot-token': token }, '203.0.113.7')
  assert.equal(badFile.status, 400)
  assert.equal(badFile.json().code, 400)

  // 停用 douyin-save：/douyin/overview 回 moduleOff:true，/douyin/drafts 回 ok:false+moduleOff，/drafts/file 回真实 HTTP 503，/overview 省略 douyinBox
  api.setConfig({
    ...api.getConfig(),
    modules: { ...(api.getConfig().modules || {}), 'douyin-save': { enabled: false } },
  })
  await api.modules.sync()

  const offOv = await fake.call(BASE + '/douyin/overview', null, auth(), '203.0.113.7')
  assert.equal(offOv.status, 200)
  assert.equal(offOv.json().ok, true)
  assert.equal(offOv.json().moduleOff, true)
  assert.equal(offOv.json().capabilities, null)

  const offList = await fake.call(BASE + '/douyin/drafts', null, auth(), '203.0.113.7')
  assert.equal(offList.status, 200)
  assert.equal(offList.json().ok, false)
  assert.equal(offList.json().moduleOff, true)

  const offFile = await fake.call(BASE + '/douyin/drafts/file?id=abcdef&asset=video', null, auth(), '203.0.113.7')
  assert.equal(offFile.status, 503)
  assert.equal(offFile.json().ok, false)
  assert.equal(offFile.json().moduleOff, true)

  const rootOvOff = (await fake.call(BASE + '/overview', null, auth(), '203.0.113.7')).json()
  assert.equal('douyinBox' in rootOvOff, false)

  // 重新启用 douyin-save：通过 module/start 自动补挂
  api.setConfig({
    ...api.getConfig(),
    modules: { ...(api.getConfig().modules || {}), 'douyin-save': { enabled: true } },
  })
  await api.modules.sync()

  const ovRe = (await fake.call(BASE + '/douyin/overview', null, auth(), '203.0.113.7')).json()
  assert.equal(ovRe.ok, true)
  assert.equal(ovRe.moduleOff, false)
})

test('agy-console 反向挂载、/overview agyConsole 摘要与停用降级', async () => {
  const noAuth = await fake.call(BASE + '/agy/overview', null, {}, '203.0.113.7')
  assert.equal(noAuth.json().code, 401)

  const agyOv = (await fake.call(BASE + '/agy/overview', null, { host: 'evil.example', ...auth() }, '203.0.113.7')).json()
  assert.equal(agyOv.ok, true)
  assert.equal(agyOv.workstationOnline, false)

  const rootOv = (await fake.call(BASE + '/overview', null, auth(), '203.0.113.7')).json()
  assert.equal(rootOv.agyConsole.workstationOnline, false)

  // 停用 agy-console：回 moduleOff:true，/overview 省略 agyConsole
  api.setConfig({
    ...api.getConfig(),
    modules: { ...(api.getConfig().modules || {}), 'agy-console': { enabled: false } },
  })
  await api.modules.sync()

  const offOv = (await fake.call(BASE + '/agy/overview', null, auth(), '203.0.113.7')).json()
  assert.equal(offOv.ok, true)
  assert.equal(offOv.moduleOff, true)

  const offSessions = (await fake.call(BASE + '/agy/sessions', null, auth(), '203.0.113.7')).json()
  assert.equal(offSessions.ok, false)
  assert.equal(offSessions.moduleOff, true)

  const rootOvOff = (await fake.call(BASE + '/overview', null, auth(), '203.0.113.7')).json()
  assert.equal('agyConsole' in rootOvOff, false)

  // 恢复启用：通过 module/start 自动补挂
  api.setConfig({
    ...api.getConfig(),
    modules: { ...(api.getConfig().modules || {}), 'agy-console': { enabled: true } },
  })
  await api.modules.sync()

  const reOv = (await fake.call(BASE + '/agy/overview', null, auth(), '203.0.113.7')).json()
  assert.equal(reOv.ok, true)
  assert.equal(reOv.moduleOff, undefined)
})

test('OAS 联动反向挂载与停用降级：启用正常、停用 oas-notify 回休眠态、停用 mobile-console 回 403', async () => {
  const ov1 = await fake.call(BASE + '/oas/overview', null, auth(), '203.0.113.7')
  assert.equal(ov1.status, 200)
  assert.equal(ov1.json().ok, true)
  assert.equal(ov1.json().moduleOff, false)

  const cat = await fake.call(BASE + '/oas/control/catalog', null, auth(), '203.0.113.7')
  assert.equal(cat.json().ok, true)
  assert.ok(Array.isArray(cat.json().actions) && cat.json().actions.length > 0)

  // 停用 oas-notify：先验 Bearer，再回 moduleOff:true + 休眠默认态
  api.setConfig({
    ...api.getConfig(),
    modules: { ...(api.getConfig().modules || {}), 'oas-notify': { enabled: false } },
  })
  await api.modules.sync()

  const noAuthOff = await fake.call(BASE + '/oas/overview', null, {}, '203.0.113.7')
  assert.equal(noAuthOff.json().code, 401)

  const offOv = await fake.call(BASE + '/oas/overview', null, auth(), '203.0.113.7')
  assert.equal(offOv.json().ok, true)
  assert.equal(offOv.json().moduleOff, true)

  const offStatus = await fake.call(BASE + '/oas/status', null, auth(), '203.0.113.7')
  assert.equal(offStatus.json().ok, false)
  assert.equal(offStatus.json().moduleOff, true)

  // 重新启用 oas-notify：通过 module/start 自动补挂
  api.setConfig({
    ...api.getConfig(),
    modules: { ...(api.getConfig().modules || {}), 'oas-notify': { enabled: true } },
  })
  await api.modules.sync()

  const ov2 = await fake.call(BASE + '/oas/overview', null, auth(), '203.0.113.7')
  assert.equal(ov2.json().ok, true)
  assert.equal(ov2.json().moduleOff, false)

  // 停用 mobile-console 本身：宿主管理面闸拦截远端请求（HTTP 403）
  api.setConfig({
    ...api.getConfig(),
    modules: { ...(api.getConfig().modules || {}), 'mobile-console': { enabled: false } },
  })
  await api.modules.sync()

  const blocked = await fake.call(BASE + '/overview', null, auth(), '203.0.113.7')
  assert.equal(blocked.status, 403)
  const blockedNet = await fake.call(BASE + '/network/topology', null, auth(), '203.0.113.7')
  assert.equal(blockedNet.status, 403)
  const blockedUsage = await fake.call(BASE + '/usage', null, auth(), '203.0.113.7')
  assert.equal(blockedUsage.status, 403)
  const blockedModels = await fake.call(BASE + '/models/overview', null, auth(), '203.0.113.7')
  assert.equal(blockedModels.status, 403)
  const blockedMagpie = await fake.call(BASE + '/magpie/overview', null, auth(), '203.0.113.7')
  assert.equal(blockedMagpie.status, 403)
  const blockedBackups = await fake.call(BASE + '/backups', null, auth(), '203.0.113.7')
  assert.equal(blockedBackups.status, 403)
  const blockedDownload = await fake.call(BASE + '/backup/download?name=aurabot-config-20261215-0000.zip', null, auth(), '203.0.113.7')
  assert.equal(blockedDownload.status, 403)
  const blockedMuseOv = await fake.call(BASE + '/muse-notify/overview', null, auth(), '203.0.113.7')
  assert.equal(blockedMuseOv.status, 403)
  const blockedMuseRems = await fake.call(BASE + '/muse-notify/reminders', null, auth(), '203.0.113.7')
  assert.equal(blockedMuseRems.status, 403)
  const blockedMuseCtrl = await fake.call(BASE + '/muse-notify/control', { action: 'resume' }, { ...auth(), 'content-type': 'application/json' }, '203.0.113.7', 'POST')
  assert.equal(blockedMuseCtrl.status, 403)
  const blockedDouyinOv = await fake.call(BASE + '/douyin/overview', null, auth(), '203.0.113.7')
  assert.equal(blockedDouyinOv.status, 403)
  const blockedDouyinFile = await fake.call(BASE + '/douyin/drafts/file?id=abcdef&asset=video', null, auth(), '203.0.113.7')
  assert.equal(blockedDouyinFile.status, 403)
  const blockedAgyOv = await fake.call(BASE + '/agy/overview', null, auth(), '203.0.113.7')
  assert.equal(blockedAgyOv.status, 403)
  const blockedAgyWatch = await fake.call(BASE + '/agy/watch', { conversationId: 's1', watched: true }, { ...auth(), 'content-type': 'application/json' }, '203.0.113.7', 'POST')
  assert.equal(blockedAgyWatch.status, 403)
})
