import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const tmpRoot = mkdtempSync(join(tmpdir(), 'muse-notify-app-routes-'))
process.env.AURABOT_DATA_DIR = tmpRoot

const { createNotifyStore } = await import('../lib/store.mjs')
const { createMuseNotifyClient } = await import('../lib/client.mjs')
const { createNotifyConsumer } = await import('../lib/consumer.mjs')
const { shanghaiCycleDate } = await import('../lib/format.mjs')
const { createMuseAppController, mountMuseAppRoutes, buildSettingsSummary } = await import('../lib/app-routes.mjs')

function createMockServer() {
  const reminders = []
  const controls = []
  const controlCalls = []
  const hits = { health: 0, controls: 0, pending: 0, reminders: 0 }
  let mode = 'online' // online | offline | timeout | bad400 | notfound404
  let seq = 0

  function sendJson(res, status, body) {
    const raw = Buffer.from(JSON.stringify(body), 'utf8')
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': raw.length })
    res.end(raw)
  }

  function readJson(req) {
    return new Promise((resolve) => {
      const chunks = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')) } catch { resolve({}) }
      })
    })
  }

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1')
    const p = u.pathname

    if (mode === 'timeout') {
      return // 保持悬空等待客户端 AbortError 超时
    }
    if (mode === 'offline') {
      return sendJson(res, 503, { ok: false, error: 'offline' })
    }

    if (p === '/health') {
      hits.health += 1
      return sendJson(res, 200, {
        ok: true,
        cycleDate: '2026-12-16',
        pendingCount: reminders.filter((r) => r.state === 'pending').length,
        activeSnoozeCount: controls.filter((c) => c.status === 'snoozed').length,
        activeControlCount: controls.filter((c) => c.status && c.status !== 'idle').length,
        sseClients: 1,
        uptimeSec: 3600,
      })
    }

    if (p === '/v1/controls') {
      hits.controls += 1
      return sendJson(res, 200, { ok: true, cycleDate: '2026-12-16', controls })
    }

    if (p === '/v1/reminders/pending') {
      hits.pending += 1
      return sendJson(res, 200, {
        ok: true,
        cycleDate: '2026-12-16',
        reminders: reminders.filter((r) => r.state === 'pending'),
      })
    }

    if (p === '/v1/reminders') {
      hits.reminders += 1
      const state = u.searchParams.get('state') || ''
      const limit = Number(u.searchParams.get('limit')) || 30
      const list = [...reminders].reverse().filter((r) => !state || r.state === state).slice(0, limit)
      return sendJson(res, 200, { ok: true, reminders: list })
    }

    const remCtrlMatch = /^\/v1\/reminders\/([^/]+)\/control$/.exec(p)
    if (remCtrlMatch && req.method === 'POST') {
      if (mode === 'bad400') return sendJson(res, 400, { ok: false, error: '参数错误' })
      if (mode === 'notfound404') return sendJson(res, 404, { ok: false, error: 'not found' })
      const id = decodeURIComponent(remCtrlMatch[1])
      const body = await readJson(req)
      const target = reminders.find((r) => r.reminderId === id)
      if (!target) return sendJson(res, 404, { ok: false, error: 'not found' })
      const scope = target.scope || 'type:game_unchecked'
      const ctrl = {
        scope,
        cycleDate: '2026-12-16',
        status: body.action === 'snooze' ? 'snoozed' : body.action === 'mute_today' ? 'muted' : body.action === 'complete' ? 'completed' : 'idle',
        snoozeUntil: body.action === 'snooze' ? '2026-12-16T23:00:00+08:00' : null,
      }
      controlCalls.push({ path: p, id, body, ctrl })
      const idx = controls.findIndex((c) => c.scope === scope)
      if (idx >= 0) controls[idx] = ctrl
      else controls.push(ctrl)
      return sendJson(res, 200, { ok: true, control: ctrl, cancelledReminderIds: [] })
    }

    if (p === '/v1/control' && req.method === 'POST') {
      if (mode === 'bad400') return sendJson(res, 400, { ok: false, error: '上游拒绝参数' })
      if (mode === 'notfound404') return sendJson(res, 404, { ok: false, error: 'not found' })
      const body = await readJson(req)
      const scope = body.scope || 'type:game_unchecked'
      const ctrl = {
        scope,
        cycleDate: '2026-12-16',
        status: body.action === 'snooze' ? 'snoozed' : body.action === 'mute_today' ? 'muted' : body.action === 'complete' ? 'completed' : 'idle',
        snoozeUntil: body.action === 'snooze' ? '2026-12-16T23:15:00+08:00' : null,
      }
      controlCalls.push({ path: p, body, ctrl })
      const idx = controls.findIndex((c) => c.scope === scope)
      if (idx >= 0) controls[idx] = ctrl
      else controls.push(ctrl)
      return sendJson(res, 200, { ok: true, control: ctrl, cancelledReminderIds: [] })
    }

    return sendJson(res, 404, { ok: false, error: 'Not Found' })
  })

  return {
    reminders,
    controls,
    controlCalls,
    hits,
    setMode: (m) => { mode = m },
    resetData: () => {
      reminders.length = 0
      controls.length = 0
      controlCalls.length = 0
      hits.health = 0
      hits.controls = 0
      hits.pending = 0
      hits.reminders = 0
      mode = 'online'
    },
    addReminder: (partial = {}) => {
      seq += 1
      const rem = {
        reminderId: partial.reminderId || `rem_${seq}`,
        seq: partial.seq ?? seq,
        trigger: partial.trigger || 'muse_notify',
        state: partial.state || 'pending',
        scope: partial.scope || 'type:game_unchecked',
        cycleDate: partial.cycleDate || '2026-12-16',
        type: partial.type || 'game_unchecked',
        title: partial.title || '游戏每日还没打卡',
        body: partial.body || '阴阳师、绝区零 今天还没打卡。',
        data: partial.data || { date: '2026-12-16', unchecked_games: ['阴阳师', '绝区零'] },
        createdAt: partial.createdAt || new Date().toISOString(),
        expiresAt: partial.expiresAt || '2026-12-17T04:00:00+08:00',
        deliveredAt: partial.deliveredAt || null,
      }
      reminders.push(rem)
      return rem
    },
    async start() {
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
      return `http://127.0.0.1:${server.address().port}`
    },
    async close() {
      await new Promise((resolve) => server.close(resolve))
    },
  }
}

function makeTestEnv(t, baseUrl, { settingsOverride = {}, nowMs } = {}) {
  const dir = mkdtempSync(join(tmpRoot, 'env-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  let currentNow = nowMs ?? Date.parse('2026-12-16T20:00:00+08:00')
  const st = {
    enabled: true,
    baseUrl,
    target: '',
    style: 'persona',
    contextTtlHours: 6,
    ...settingsOverride,
  }
  const store = createNotifyStore({ dataDir: () => dir })
  const client = createMuseNotifyClient({ settings: () => st })
  const consumer = createNotifyConsumer({
    settings: () => st,
    config: () => ({ enabled: true, dryRun: false, ownerQQ: '10000001' }),
    store,
    client,
    targetChatId: () => 'private:10000001',
    now: () => currentNow,
  })
  const api = {
    core: {
      http: {
        body: async (req) => req?.body,
        query: (req) => {
          const u = new URL(String(req?.url || '/'), 'http://127.0.0.1')
          return Object.fromEntries(u.searchParams.entries())
        },
      },
    },
  }

  const ctrl = createMuseAppController({
    api,
    settings: () => st,
    store,
    client,
    consumer,
    now: () => currentNow,
  })
  const byPath = new Map(ctrl.defs.map((d) => [d.path, d]))
  const call = (path, { body, url } = {}) => {
    const def = byPath.get(path)
    assert.ok(def, `路由 ${path} 应存在`)
    return def.handler({ url: url || path, body })
  }

  return {
    st,
    store,
    client,
    consumer,
    ctrl,
    call,
    advanceTime: (ms) => { currentNow += ms },
    nowMs: () => currentNow,
  }
}

describe('muse-notify app-routes 开放接口单测', () => {
  let mockServer
  let baseUrl

  before(async () => {
    mockServer = createMockServer()
    baseUrl = await mockServer.start()
  })

  after(async () => {
    await mockServer.close()
    rmSync(tmpRoot, { recursive: true, force: true })
  })

  it('mountMuseAppRoutes 支持乱序启动、销毁注销，且绝不挂载 /poll /preview /ack', () => {
    const registered = []
    const unregistered = []
    const listeners = {}
    const disposes = []
    let mc = null

    const fakeApi = {
      use: (id) => (id === 'mobile-console' ? mc : null),
      on: (ev, fn) => { (listeners[ev] ||= []).push(fn) },
      onDispose: (fn) => disposes.push(fn),
    }

    const res = mountMuseAppRoutes(fakeApi, {
      settings: () => ({ enabled: true, baseUrl }),
      store: { getState: () => ({ activeControls: [], recentDelivered: [], lastReminder: null }) },
      client: {},
      consumer: { getRuntimeStatus: () => ({ sseConnected: false, lastError: '', activeControls: [], recentDelivered: [], lastReminder: null }) },
    })
    assert.equal(res.mounted, false)
    assert.equal(typeof res.getMobileSummary, 'function')

    mc = {
      registerNamespace: (ns, defs, meta) => registered.push({ ns, meta, defs }),
      unregisterNamespace: (ns) => unregistered.push(ns),
    }
    for (const fn of listeners['module/start'] || []) fn('mobile-console')

    assert.equal(registered.length, 1)
    assert.equal(registered[0].ns, 'muse-notify')
    assert.equal(registered[0].meta.moduleId, 'muse-notify')
    assert.deepEqual(registered[0].defs.map((d) => d.path), ['/overview', '/reminders', '/control'])
    assert.equal(registered[0].defs[0].opts.max, 60)
    assert.equal(registered[0].defs[1].opts.max, 60)
    assert.equal(registered[0].defs[2].opts.max, 30)
    assert.equal(registered[0].defs[2].opts.write, true)
    assert.equal(registered[0].defs[2].opts.json, true)

    for (const fn of disposes) fn()
    assert.deepEqual(unregistered, ['muse-notify'])
  })

  it('settingsSummary 脱敏口径与私有配置绝不泄露', () => {
    assert.deepEqual(buildSettingsSummary({ style: 'persona', target: '' }), {
      style: 'persona',
      targetKind: 'private',
      targetLabel: '主人私聊',
    })
    assert.deepEqual(buildSettingsSummary({ style: 'direct', target: 'private:88888888' }), {
      style: 'direct',
      targetKind: 'private',
      targetLabel: '私聊',
    })
    assert.deepEqual(buildSettingsSummary({ style: 'persona', target: 'group:123456789' }), {
      style: 'persona',
      targetKind: 'group',
      targetLabel: '群 6789',
    })
  })

  it('GET /overview 覆盖在线、2s 短缓存、离线降级、enabled:false 与脱敏', async (t) => {
    mockServer.resetData()
    const env = makeTestEnv(t, baseUrl, {
      settingsOverride: { target: 'group:9988776655', style: 'direct' },
    })
    const rem = mockServer.addReminder({ reminderId: 'rem_ov_1' })
    env.store.recordDelivered(rem, { sentText: '琳口吻文本', style: 'persona', deliveredAt: '2026-12-16T19:00:00+08:00' })

    const ov1 = await env.call('/overview')
    assert.equal(ov1.ok, true)
    assert.equal(ov1.moduleOff, false)
    assert.equal(ov1.online, true)
    assert.equal(ov1.degraded, false)
    assert.equal(ov1.cycleDate, '2026-12-16')
    assert.deepEqual(ov1.health, {
      pendingCount: 1,
      activeSnoozeCount: 0,
      activeControlCount: 0,
      sseClients: 1,
      uptimeSec: 3600,
    })
    assert.equal(ov1.pendingReminders.length, 1)
    assert.deepEqual(ov1.settingsSummary, { style: 'direct', targetKind: 'group', targetLabel: '群 6655' })
    assert.doesNotMatch(JSON.stringify(ov1), /127\.0\.0\.1|9988776655|10000001/)

    // 2 秒内命中短缓存
    env.advanceTime(1000)
    await env.call('/overview')
    assert.equal(mockServer.hits.health, 1)

    // 超过 2 秒重新拉取
    env.advanceTime(1500)
    await env.call('/overview')
    assert.equal(mockServer.hits.health, 2)

    // 离线降级返回 200
    mockServer.setMode('offline')
    env.advanceTime(3000)
    const ovOff = await env.call('/overview')
    assert.equal(ovOff.ok, true)
    assert.equal(ovOff.moduleOff, false)
    assert.equal(ovOff.online, false)
    assert.equal(ovOff.degraded, true)
    assert.equal(ovOff.health, null)
    assert.deepEqual(ovOff.pendingReminders, [])
    assert.equal(ovOff.lastReminder.reminderId, 'rem_ov_1')
    assert.ok(ovOff.message.length > 0)
    assert.doesNotMatch(ovOff.message, /127\.0\.0\.1/)

    // enabled: false 返回 moduleOff
    env.st.enabled = false
    const ovDisabled = await env.call('/overview')
    assert.equal(ovDisabled.ok, true)
    assert.equal(ovDisabled.moduleOff, true)
    assert.equal(ovDisabled.reason, 'Muse 提醒消费已关闭')
    assert.equal(ovDisabled.cycleDate, shanghaiCycleDate(env.nowMs()))
    assert.equal(ovDisabled.health, null)
    assert.deepEqual(ovDisabled.controls, [])
  })

  it('GET /reminders 覆盖参数校验、合并 sentText、离线回退补齐 state:delivered', async (t) => {
    mockServer.resetData()
    const env = makeTestEnv(t, baseUrl)

    const badState = await env.call('/reminders', { url: '/reminders?state=bogus' })
    assert.equal(badState.ok, false)
    assert.equal(badState.code, 400)

    const r1 = mockServer.addReminder({ reminderId: 'rem_d1', state: 'delivered', body: '原正文' })
    mockServer.addReminder({ reminderId: 'rem_p1', state: 'pending', body: '待发正文' })
    env.store.recordDelivered(r1, { sentText: '琳口吻实发内容', style: 'persona', deliveredAt: '2026-12-16T18:00:00+08:00' })

    const onlineAll = await env.call('/reminders', { url: '/reminders?limit=999' })
    assert.equal(onlineAll.ok, true)
    assert.equal(onlineAll.online, true)
    assert.equal(onlineAll.items.length, 2)
    const hit = onlineAll.items.find((x) => x.reminderId === 'rem_d1')
    assert.equal(hit.sentText, '琳口吻实发内容')
    assert.equal(hit.style, 'persona')

    const onlineDelivered = await env.call('/reminders', { url: '/reminders?state=delivered&limit=0' })
    assert.equal(onlineDelivered.items.length, 1)
    assert.equal(onlineDelivered.items[0].reminderId, 'rem_d1')

    // 离线回退：补齐 state: 'delivered' 并按 state/limit 过滤
    mockServer.setMode('offline')
    const offAll = await env.call('/reminders', { url: '/reminders?state=delivered&limit=10' })
    assert.equal(offAll.ok, true)
    assert.equal(offAll.online, false)
    assert.equal(offAll.degraded, true)
    assert.equal(offAll.items.length, 1)
    assert.equal(offAll.items[0].state, 'delivered')
    assert.equal(offAll.items[0].sentText, '琳口吻实发内容')

    const offPending = await env.call('/reminders', { url: '/reminders?state=pending' })
    assert.equal(offPending.ok, true)
    assert.equal(offPending.items.length, 0)

    env.st.enabled = false
    const dis = await env.call('/reminders')
    assert.equal(dis.ok, false)
    assert.equal(dis.moduleOff, true)
  })

  it('POST /control 覆盖白名单校验、单游戏隔离、complete 文案、60s 幂等与错误映射', async (t) => {
    mockServer.resetData()
    const env = makeTestEnv(t, baseUrl)
    const rem = mockServer.addReminder({ reminderId: 'rem_ctrl_1', state: 'delivered' })
    env.store.recordDelivered(rem, { sentText: '正文', style: 'direct', deliveredAt: '2026-12-16T19:00:00+08:00' })

    // 校验拦截
    assert.equal((await env.call('/control', { body: [] })).code, 400)
    assert.equal((await env.call('/control', { body: { action: 'snooze', extra: 1 } })).code, 400)
    assert.equal((await env.call('/control', { body: { action: 'hack' } })).code, 400)
    assert.equal((await env.call('/control', { body: { action: 'mute_today', game: 'bad\nname' } })).code, 400)
    assert.equal((await env.call('/control', { body: { action: 'mute_today', game: 'a'.repeat(81) } })).code, 400)
    assert.equal((await env.call('/control', { body: { action: 'mute_today', scope: 'bad:scope' } })).code, 400)
    assert.equal((await env.call('/control', { body: { action: 'mute_today', delayMinutes: 10 } })).code, 400)
    assert.equal((await env.call('/control', { body: { action: 'snooze', delayMinutes: 999 } })).code, 400)
    assert.equal((await env.call('/control', { body: { action: 'snooze', timeOfDay: '24:00' } })).code, 400)
    assert.equal((await env.call('/control', { body: { action: 'snooze', remindAt: '2026-12-16T23:00:00' } })).code, 400)
    assert.equal((await env.call('/control', { body: { action: 'snooze', requestId: 'bad id!' } })).code, 400)

    // 单游戏隔离：即使传了 reminderId，也必须走 /v1/control + game:阴阳师
    const gMute = await env.call('/control', {
      body: { action: 'mute_today', game: '阴阳师', reminderId: 'rem_ctrl_1', requestId: 'req-game-1' },
    })
    assert.equal(gMute.ok, true)
    assert.equal(gMute.idempotentReplay, false)
    assert.equal(mockServer.controlCalls.at(-1).path, '/v1/control')
    assert.equal(mockServer.controlCalls.at(-1).body.scope, 'game:阴阳师')
    assert.equal(mockServer.controlCalls.at(-1).body.reason, 'app_mute_today')

    // 同 requestId + 同参数 -> 幂等重放
    const replay = await env.call('/control', {
      body: { action: 'mute_today', game: '阴阳师', reminderId: 'rem_ctrl_1', requestId: 'req-game-1' },
    })
    assert.equal(replay.ok, true)
    assert.equal(replay.idempotentReplay, true)
    assert.equal(mockServer.controlCalls.length, 1)

    // 同 requestId + 改参数 -> 400
    const conflict = await env.call('/control', {
      body: { action: 'mute_today', game: '绝区零', reminderId: 'rem_ctrl_1', requestId: 'req-game-1' },
    })
    assert.equal(conflict.ok, false)
    assert.equal(conflict.code, 400)

    // 超过 60 秒后可重新执行
    env.advanceTime(61_000)
    const afterTtl = await env.call('/control', {
      body: { action: 'mute_today', game: '阴阳师', reminderId: 'rem_ctrl_1', requestId: 'req-game-1' },
    })
    assert.equal(afterTtl.ok, true)
    assert.equal(afterTtl.idempotentReplay, false)
    assert.equal(mockServer.controlCalls.length, 2)

    // complete 提示不回写 Muse 空间
    const comp = await env.call('/control', {
      body: { action: 'complete', scope: 'type:game_unchecked' },
    })
    assert.equal(comp.ok, true)
    assert.equal(comp.action, 'complete')
    assert.equal(comp.cycleDate, '2026-12-16')
    assert.match(comp.message, /Muse 空间里的打卡记录需自行更新/)

    // snooze HH:MM 与 ISO 8601
    const snz = await env.call('/control', {
      body: { action: 'snooze', timeOfDay: '23:15' },
    })
    assert.equal(snz.ok, true)
    assert.equal(snz.action, 'snooze')

    const snzIso = await env.call('/control', {
      body: { action: 'snooze', remindAt: '2026-12-16T23:30:00+08:00' },
    })
    assert.equal(snzIso.ok, true)

    // 错误映射：404 / 400 / 502 / 504
    const err404 = await env.call('/control', { body: { action: 'snooze', reminderId: 'rem_missing', delayMinutes: 15 } })
    assert.equal(err404.code, 404)
    assert.equal(err404.message, '未找到该条提醒或已过期')

    mockServer.setMode('bad400')
    const err400 = await env.call('/control', { body: { action: 'resume', scope: 'all' } })
    assert.equal(err400.code, 400)

    mockServer.setMode('offline')
    const err502 = await env.call('/control', { body: { action: 'resume', scope: 'all' } })
    assert.equal(err502.code, 502)

    // AbortError / 超时映射 504
    const timeoutEnv = makeTestEnv(t, baseUrl)
    timeoutEnv.consumer.applyControl = async () => {
      const e = new Error('请求 muse-notify 超时（2500ms）')
      e.isTimeout = true
      throw e
    }
    const err504 = await timeoutEnv.call('/control', { body: { action: 'resume', scope: 'all' } })
    assert.equal(err504.code, 504)

    env.st.enabled = false
    const dis = await env.call('/control', { body: { action: 'resume' } })
    assert.equal(dis.ok, false)
    assert.equal(dis.moduleOff, true)
  })

  it('getMobileSummary() 覆盖 uncheckedGames 过滤、activeAlert 五级优先级与 enabled:false', async (t) => {
    mockServer.resetData()
    const env = makeTestEnv(t, baseUrl)

    // 1. 昨天快照不计入今日 uncheckedGames，且无提醒无离线 -> activeAlert: null
    const yestRem = {
      reminderId: 'rem_yest',
      seq: 1,
      type: 'game_unchecked',
      cycleDate: '2026-12-15',
      title: '游戏每日还没打卡',
      body: '阴阳师 今天还没打卡。',
      data: { unchecked_games: ['阴阳师'] },
    }
    env.store.recordDelivered(yestRem, { deliveredAt: '2026-12-15T20:00:00+08:00' })
    const s0 = await env.ctrl.getMobileSummary()
    assert.equal(s0.available, true)
    assert.equal(s0.online, true)
    assert.deepEqual(s0.uncheckedGames, [])
    assert.equal(s0.activeAlert, null)

    // 2. 今日 lastReminder（非 pending）+ 静音 阴阳师 -> uncheckedGames=['绝区零'], activeAlert.kind='unchecked'
    env.advanceTime(5000)
    const todayRem = {
      reminderId: 'rem_today_1',
      seq: 2,
      trigger: 'muse_notify',
      type: 'game_unchecked',
      scope: 'type:game_unchecked',
      cycleDate: '2026-12-16',
      title: '游戏每日还没打卡',
      body: '阴阳师、绝区零 今天还没打卡。',
      data: { unchecked_games: ['阴阳师', '绝区零'] },
    }
    env.store.recordDelivered(todayRem, { deliveredAt: '2026-12-16T19:00:00+08:00' })
    mockServer.controls.push({ scope: 'game:阴阳师', cycleDate: '2026-12-16', status: 'muted', snoozeUntil: null })

    const s1 = await env.ctrl.getMobileSummary()
    assert.deepEqual(s1.uncheckedGames, ['绝区零'])
    assert.equal(s1.activeAlert.kind, 'unchecked')
    assert.equal(s1.activeAlert.body, '绝区零 今天还没打卡。')
    assert.equal(s1.activeControlCount, 1)
    assert.equal(s1.snoozedCount, 0)

    // 3. 当存在未过期 pending 提醒时，pending 优先于 unchecked
    env.advanceTime(5000)
    mockServer.addReminder({
      reminderId: 'rem_pending_subtask',
      seq: 3,
      type: 'timed_subtask_due',
      scope: 'timed_subtask:逢魔之时',
      title: '逢魔之时',
      body: '阴阳师 逢魔之时开始了。',
      data: { slot_time: '17:00' },
      expiresAt: '2026-12-16T21:00:00+08:00',
    })
    const s2 = await env.ctrl.getMobileSummary()
    assert.equal(s2.pendingCount, 1)
    assert.equal(s2.activeAlert.kind, 'pending')
    assert.equal(s2.activeAlert.reminderId, 'rem_pending_subtask')

    // 4. pending 过期 + type:game_unchecked 被推迟（未到期）-> snoozed 优先于 unchecked
    env.advanceTime(5000)
    mockServer.reminders[0].expiresAt = '2026-12-16T19:30:00+08:00'
    mockServer.controls.push({
      scope: 'type:game_unchecked',
      cycleDate: '2026-12-16',
      status: 'snoozed',
      snoozeUntil: '2026-12-16T23:00:00+08:00',
    })
    const s3 = await env.ctrl.getMobileSummary()
    assert.equal(s3.snoozedCount, 1)
    assert.equal(s3.nextSnoozeUntil, '2026-12-16T23:00:00+08:00')
    assert.deepEqual(s3.uncheckedGames, ['绝区零'])
    assert.equal(s3.activeAlert.kind, 'snoozed')

    // 5. type:game_unchecked 变为 completed，且无 pending/snooze，但服务离线 -> activeAlert.kind='offline'
    env.advanceTime(5000)
    mockServer.reminders.length = 0
    mockServer.controls.length = 0
    mockServer.controls.push({ scope: 'type:game_unchecked', cycleDate: '2026-12-16', status: 'completed', snoozeUntil: null })
    env.store.setControls(mockServer.controls)
    mockServer.setMode('offline')

    const s4 = await env.ctrl.getMobileSummary()
    assert.equal(s4.online, false)
    assert.deepEqual(s4.uncheckedGames, [])
    assert.equal(s4.activeAlert.kind, 'offline')

    // 6. enabled: false -> undefined
    env.st.enabled = false
    assert.equal(await env.ctrl.getMobileSummary(), undefined)
  })
})
