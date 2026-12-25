import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import vm from 'node:vm'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const tmpRoot = mkdtempSync(join(tmpdir(), 'muse-notify-int-'))
process.env.AURABOT_DATA_DIR = tmpRoot

const HERE = dirname(fileURLToPath(import.meta.url))
const mod = (await import('./index.mjs')).default

/** 创建本地 mock muse-notify 服务端，支持 SSE、pending、ack 与控制接口。 */
function createMockNotifyServer() {
  const sseClients = new Set()
  const sockets = new Set()
  const ackCalls = []
  const controlCalls = []
  const reminders = []
  const controls = []
  let seq = 0
  let healthOnline = true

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
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    const pathname = url.pathname

    if (!healthOnline) {
      return sendJson(res, 503, { ok: false, error: 'offline' })
    }

    if (pathname === '/health') {
      return sendJson(res, 200, {
        ok: true,
        service: 'muse-notify',
        cycleDate: '2026-12-16',
        pendingCount: reminders.filter((r) => r.state === 'pending').length,
        activeSnoozeCount: controls.filter((c) => c.status === 'snoozed').length,
      })
    }

    if (pathname === '/v1/events/stream') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      })
      res.write(`event: connected\ndata: ${JSON.stringify({ ok: true, seq, cycleDate: '2026-12-16' })}\n\n`)
      const afterRaw = req.headers['last-event-id']
      const afterSeq = afterRaw !== undefined ? Number(afterRaw) : null
      for (const r of reminders) {
        if (r.state !== 'pending') continue
        if (afterSeq === null || r.seq > afterSeq) {
          res.write(`id: ${r.seq}\nevent: reminder.due\ndata: ${JSON.stringify(r)}\n\n`)
        }
      }
      sseClients.add(res)
      req.on('close', () => sseClients.delete(res))
      return
    }

    if (pathname === '/v1/reminders/pending') {
      return sendJson(res, 200, {
        ok: true,
        cycleDate: '2026-12-16',
        reminders: reminders.filter((r) => r.state === 'pending'),
      })
    }

    if (pathname === '/v1/reminders') {
      return sendJson(res, 200, { ok: true, reminders: [...reminders].reverse() })
    }

    if (pathname === '/v1/controls') {
      return sendJson(res, 200, { ok: true, cycleDate: '2026-12-16', controls })
    }

    const ackMatch = /^\/v1\/reminders\/([^/]+)\/ack$/.exec(pathname)
    if (ackMatch && req.method === 'POST') {
      const id = decodeURIComponent(ackMatch[1])
      const body = await readJson(req)
      ackCalls.push({ id, body })
      const target = reminders.find((r) => r.reminderId === id)
      if (!target) return sendJson(res, 404, { ok: false, error: 'Reminder not found' })
      target.state = 'delivered'
      target.deliveredAt = body.deliveredAt || new Date().toISOString()
      return sendJson(res, 200, { ok: true, reminder: target })
    }

    const remCtrlMatch = /^\/v1\/reminders\/([^/]+)\/control$/.exec(pathname)
    if (remCtrlMatch && req.method === 'POST') {
      const id = decodeURIComponent(remCtrlMatch[1])
      const body = await readJson(req)
      const target = reminders.find((r) => r.reminderId === id)
      const scope = target?.scope || 'type:game_unchecked'
      const ctrl = {
        scope,
        cycleDate: '2026-12-16',
        status: body.action === 'snooze' ? 'snoozed' : body.action === 'mute_today' ? 'muted' : body.action === 'complete' ? 'completed' : 'idle',
        snoozeUntil: body.action === 'snooze' ? '2026-12-16T23:00:00+08:00' : null,
      }
      controlCalls.push({ path: pathname, id, body, ctrl })
      const idx = controls.findIndex((c) => c.scope === scope)
      if (idx >= 0) controls[idx] = ctrl
      else controls.push(ctrl)
      return sendJson(res, 200, { ok: true, control: ctrl, cancelledReminderIds: [] })
    }

    if (pathname === '/v1/control' && req.method === 'POST') {
      const body = await readJson(req)
      const scope = body.scope || 'type:game_unchecked'
      const ctrl = {
        scope,
        cycleDate: '2026-12-16',
        status: body.action === 'snooze' ? 'snoozed' : body.action === 'mute_today' ? 'muted' : body.action === 'complete' ? 'completed' : 'idle',
        snoozeUntil: body.action === 'snooze' ? '2026-12-16T23:15:00+08:00' : null,
      }
      controlCalls.push({ path: pathname, body, ctrl })
      const idx = controls.findIndex((c) => c.scope === scope)
      if (idx >= 0) controls[idx] = ctrl
      else controls.push(ctrl)
      return sendJson(res, 200, { ok: true, control: ctrl, cancelledReminderIds: [] })
    }

    return sendJson(res, 404, { ok: false, error: 'Not Found' })
  })

  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })

  return {
    server,
    ackCalls,
    controlCalls,
    reminders,
    controls,
    setOnline: (v) => { healthOnline = v },
    async start() {
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
      const addr = server.address()
      return `http://127.0.0.1:${addr.port}`
    },
    pushSseReminder(partial) {
      seq += 1
      const rem = {
        reminderId: partial.reminderId || `rem_${seq}`,
        seq,
        trigger: partial.trigger || 'muse_notify',
        state: 'pending',
        scope: partial.scope || 'type:game_unchecked',
        cycleDate: partial.cycleDate || '2026-12-16',
        type: partial.type || 'game_unchecked',
        title: partial.title || '游戏每日还没打卡',
        body: partial.body || '阴阳师、绝区零 今天还没打卡。',
        priority: 'normal',
        data: partial.data || { date: '2026-12-16', unchecked_games: ['阴阳师', '绝区零'] },
        url: partial.url || null,
        snoozeCount: partial.snoozeCount || 0,
        createdAt: new Date().toISOString(),
        expiresAt: partial.expiresAt || new Date(Date.now() + 3600_000).toISOString(),
        deliveredAt: null,
      }
      reminders.push(rem)
      for (const client of sseClients) {
        client.write(`id: ${rem.seq}\nevent: reminder.due\ndata: ${JSON.stringify(rem)}\n\n`)
      }
      return rem
    },
    addPending(partial) {
      seq += 1
      const rem = {
        reminderId: partial.reminderId || `rem_${seq}`,
        seq,
        trigger: partial.trigger || 'muse_notify',
        state: 'pending',
        scope: partial.scope || 'type:game_unchecked',
        cycleDate: partial.cycleDate || '2026-12-16',
        type: partial.type || 'game_unchecked',
        title: partial.title || '游戏每日还没打卡',
        body: partial.body || '绝区零 还没打卡。',
        priority: 'normal',
        data: partial.data || { date: '2026-12-16', unchecked_games: ['绝区零'] },
        url: null,
        snoozeCount: partial.snoozeCount || 0,
        createdAt: new Date().toISOString(),
        expiresAt: partial.expiresAt || new Date(Date.now() + 3600_000).toISOString(),
        deliveredAt: null,
      }
      reminders.push(rem)
      return rem
    },
    async close() {
      for (const client of sseClients) {
        try { client.end() } catch {}
      }
      for (const s of sockets) {
        try { s.destroy() } catch {}
      }
      await new Promise((resolve) => server.close(resolve))
    },
  }
}

/** 构造模拟 Aurabot 宿主 API，收集注册的事件、工具、命令、路由与外发调用。 */
function createMockApi({ dataDir, settingsOverride = {}, configOverride = {} } = {}) {
  const events = new Map()
  const contexts = []
  const rules = []
  const toolFactories = []
  const commands = new Map()
  const routes = new Map()
  const disposes = []
  const sentMessages = []
  let onebotState = 'connected'
  let sendBehavior = async (chatId, text, opts) => {
    sentMessages.push({ chatId, text, opts })
    return { message_id: `msg_${sentMessages.length}` }
  }
  let askBehavior = async ({ text }) => `主人别忘啦，${text.split('\n').find((l) => l.startsWith('内容：'))?.slice(3) || '去打卡哦~'}`
  let turnAllOwner = true

  const settings = {
    enabled: true,
    baseUrl: 'http://127.0.0.1:18447',
    target: '',
    style: 'persona',
    recordChatLog: true,
    pollSec: 60,
    contextTtlHours: 6,
    ...settingsOverride,
  }
  const config = {
    enabled: true,
    dryRun: false,
    ownerQQ: '10001',
    ...configOverride,
  }

  const api = {
    id: 'muse-notify',
    dataDir: () => dataDir,
    settings: () => settings,
    config: () => config,
    isOwner: (uid) => String(uid) === String(config.ownerQQ),
    log: { info() {}, warn() {}, error() {}, debug() {} },
    sendText: (chatId, text, opts) => sendBehavior(chatId, text, opts),
    ask: (opts) => askBehavior(opts),
    on(evt, fn) {
      if (!events.has(evt)) events.set(evt, [])
      events.get(evt).push(fn)
    },
    context(fn) { contexts.push(fn) },
    rule(fn) { rules.push(fn) },
    tool(fn) { toolFactories.push(fn) },
    defineTool(def) { return def },
    command(def) { commands.set(def.name, def) },
    route(path, fn) { routes.set(path, fn) },
    every() { return () => {} },
    later() { return () => {} },
    onDispose(fn) { disposes.push(fn) },
    core: {
      onebot: {
        get state() { return onebotState },
      },
      personas: {
        current: () => '你是琳，语气自然亲切。',
      },
      hub: {
        turnSendersAllOwner: () => turnAllOwner,
      },
      http: {
        body: async (req) => req?.body || {},
      },
    },
  }

  return {
    api,
    settings,
    config,
    sentMessages,
    contexts,
    rules,
    toolFactories,
    commands,
    routes,
    disposes,
    setOneBotState: (s) => { onebotState = s },
    setSendBehavior: (fn) => { sendBehavior = fn },
    setAskBehavior: (fn) => { askBehavior = fn },
    setTurnAllOwner: (v) => { turnAllOwner = v },
    emit: async (evt, ...args) => {
      for (const fn of events.get(evt) || []) {
        await fn(...args)
      }
    },
  }
}

async function waitFor(fn, timeoutMs = 2000) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (fn()) return
    await new Promise((r) => setTimeout(r, 20))
  }
  throw new Error('waitFor timeout')
}

describe('muse-notify 扩展集成测试', () => {
  let mockServer
  let baseUrl

  before(async () => {
    mockServer = createMockNotifyServer()
    baseUrl = await mockServer.start()
  })

  after(async () => {
    await mockServer.close()
    rmSync(tmpRoot, { recursive: true, force: true })
  })

  it('SSE 接收 reminder.due → 琳口吻转述 → 记流水发送 → Ack → 注入同步上下文', async () => {
    const dir = mkdtempSync(join(tmpRoot, 'case1-'))
    const host = createMockApi({ dataDir: dir, settingsOverride: { baseUrl } })
    const exported = mod.setup(host.api)
    try {
      exported.consumer.start()
      await waitFor(() => exported.getRuntimeStatus().sseConnected)

      const rem = mockServer.pushSseReminder({ reminderId: 'rem_sse_1' })
      await waitFor(() => mockServer.ackCalls.some((c) => c.id === rem.reminderId))

      assert.equal(host.sentMessages.length, 1)
      assert.equal(host.sentMessages[0].chatId, 'private:10001')
      assert.match(host.sentMessages[0].text, /主人别忘啦/)
      assert.deepEqual(host.sentMessages[0].opts, { proactive: true, proactiveCause: 'muse-notify', queue: false })

      const ack = mockServer.ackCalls.find((c) => c.id === rem.reminderId)
      assert.equal(ack.body.channel, 'qq')
      assert.equal(ack.body.meta.target, 'private:10001')

      // 同步上下文仅对主人私聊返回非空，对群聊或非主人返回空串
      const ownerCtx = host.contexts[0]({ chat: { kind: 'private', userId: '10001' } })
      assert.match(ownerCtx, /reminderId=rem_sse_1/)
      assert.equal(host.contexts[0]({ chat: { kind: 'group', userId: '10001' } }), '')
      assert.equal(host.contexts[0]({ chat: { kind: 'private', userId: '99999' } }), '')
    } finally {
      exported.dispose()
    }
  })

  it('api.ask 报错时自动回退直发原文；direct + recordChatLog:false 不调 ask 且不带 proactive', async () => {
    const dir = mkdtempSync(join(tmpRoot, 'case2-'))
    const host = createMockApi({ dataDir: dir, settingsOverride: { baseUrl } })
    host.setAskBehavior(async () => { throw new Error('llm boom') })
    const exported = mod.setup(host.api)
    try {
      const r1 = mockServer.addPending({ reminderId: 'rem_fallback_1', body: '阴阳师还没打卡。' })
      await exported.pollPending()
      assert.equal(host.sentMessages.length, 1)
      assert.match(host.sentMessages[0].text, /【Muse 提醒】/)
      assert.ok(mockServer.ackCalls.some((c) => c.id === r1.reminderId))

      host.settings.style = 'direct'
      host.settings.recordChatLog = false
      let askCalled = false
      host.setAskBehavior(async () => { askCalled = true; return 'x' })
      const r2 = mockServer.addPending({ reminderId: 'rem_direct_2', trigger: 'snooze_due', snoozeCount: 1, body: '推迟到期了。' })
      await exported.pollPending()
      assert.equal(askCalled, false)
      assert.equal(host.sentMessages.length, 2)
      assert.deepEqual(host.sentMessages[1].opts, { queue: false })
      assert.match(host.sentMessages[1].text, /【闹钟到了】/)
      assert.ok(mockServer.ackCalls.some((c) => c.id === r2.reminderId))
    } finally {
      exported.dispose()
    }
  })

  it('dryRun / bot disabled / onebot 离线 / sendText 返回 null 时绝不误 Ack，重连后补发', async () => {
    const dir = mkdtempSync(join(tmpRoot, 'case3-'))
    const host = createMockApi({ dataDir: dir, settingsOverride: { baseUrl, style: 'direct' } })
    const exported = mod.setup(host.api)
    try {
      const rem = mockServer.addPending({ reminderId: 'rem_gate_1' })

      host.config.dryRun = true
      await exported.pollPending()
      assert.equal(host.sentMessages.length, 0)
      assert.equal(mockServer.ackCalls.some((c) => c.id === rem.reminderId), false)

      host.config.dryRun = false
      host.setOneBotState('disconnected')
      await exported.pollPending()
      assert.equal(host.sentMessages.length, 0)
      assert.equal(mockServer.ackCalls.some((c) => c.id === rem.reminderId), false)

      host.setOneBotState('connected')
      host.setSendBehavior(async () => null)
      await exported.pollPending()
      assert.equal(mockServer.ackCalls.some((c) => c.id === rem.reminderId), false)

      host.setSendBehavior(async (chatId, text, opts) => {
        host.sentMessages.push({ chatId, text, opts })
        return { message_id: 'msg_ok' }
      })
      await host.emit('onebot/state', 'connected')
      await waitFor(() => mockServer.ackCalls.some((c) => c.id === rem.reminderId))
      assert.equal(host.sentMessages.length, 1)

      const queued = mockServer.addPending({ reminderId: 'rem_queued_2' })
      host.setSendBehavior(async (chatId, text, opts) => {
        host.sentMessages.push({ chatId, text, opts })
        return { queued: true, queuedId: 'q1' }
      })
      await exported.pollPending()
      assert.equal(mockServer.ackCalls.some((c) => c.id === queued.reminderId), false)
      assert.equal(exported.getRuntimeStatus().recentDelivered.some((r) => r.reminderId === queued.reminderId), false)
      // 清理本用例故意未 ack 的模拟提醒，避免串扰后续共用 mockServer 的用例
      queued.state = 'delivered'
    } finally {
      exported.dispose()
    }
  })

  it('并发消费同一 reminderId 时只发送一次', async () => {
    const dir = mkdtempSync(join(tmpRoot, 'case4-'))
    const host = createMockApi({ dataDir: dir, settingsOverride: { baseUrl, style: 'direct' } })
    host.setSendBehavior(async (chatId, text, opts) => {
      await new Promise((r) => setTimeout(r, 40))
      host.sentMessages.push({ chatId, text, opts })
      return { message_id: 'msg_once' }
    })
    const exported = mod.setup(host.api)
    try {
      const rem = mockServer.addPending({ reminderId: 'rem_concurrent_1' })
      await Promise.all([
        exported.handleReminder(rem),
        exported.handleReminder(rem),
        exported.pollPending(),
      ])
      assert.equal(host.sentMessages.length, 1)
    } finally {
      exported.dispose()
    }
  })

  it('控制工具：默认推迟走 reminderId；单游戏静音强制走 game:<游戏名>；权限校验有效', async () => {
    const dir = mkdtempSync(join(tmpRoot, 'case5-'))
    const host = createMockApi({ dataDir: dir, settingsOverride: { baseUrl, style: 'direct' } })
    const exported = mod.setup(host.api)
    try {
      const rem = mockServer.addPending({ reminderId: 'rem_ctrl_1' })
      await exported.pollPending()

      assert.deepEqual(host.toolFactories[0]({ chat: { kind: 'group', userId: '10001' }, sessionId: 's1' }), [])
      assert.deepEqual(host.toolFactories[0]({ chat: { kind: 'private', userId: '88888' }, sessionId: 's2' }), [])

      const tools = host.toolFactories[0]({ chat: { kind: 'private', userId: '10001' }, sessionId: 's3' })
      const ctrlTool = tools.find((t) => t.name === 'muse_notify_control')
      const statusTool = tools.find((t) => t.name === 'muse_notify_status')
      assert.ok(ctrlTool && statusTool)

      // 整条推迟：继承 lastReminder.reminderId
      const rSnooze = await ctrlTool.execute({ action: 'snooze', delayMinutes: 30 })
      assert.equal(rSnooze.ok, true)
      const call1 = mockServer.controlCalls.at(-1)
      assert.equal(call1.path, `/v1/reminders/${rem.reminderId}/control`)

      // 单游戏静音：必须走 /v1/control + game:阴阳师，绝不传 reminderId
      const rGameMute = await ctrlTool.execute({ action: 'mute_today', game: '阴阳师', reminderId: rem.reminderId })
      assert.equal(rGameMute.ok, true)
      const call2 = mockServer.controlCalls.at(-1)
      assert.equal(call2.path, '/v1/control')
      assert.equal(call2.body.scope, 'game:阴阳师')

      // complete 提醒不回写 Muse 空间
      const rComplete = await ctrlTool.execute({ action: 'complete' })
      assert.equal(rComplete.ok, true)
      assert.match(rComplete.message, /Muse 空间里的打卡记录需自行更新/)

      // 非主人轮次守卫拦截
      host.setTurnAllOwner(false)
      const denied = await ctrlTool.execute({ action: 'resume' })
      assert.equal(denied.ok, false)
      host.setTurnAllOwner(true)

      const st = await statusTool.execute()
      assert.equal(st.ok, true)
      assert.match(st.message, /Muse 提醒服务在线/)
    } finally {
      exported.dispose()
    }
  })

  it('/提醒 命令与 Web 面板路由及 panel.js 语法校验', async () => {
    const dir = mkdtempSync(join(tmpRoot, 'case6-'))
    const host = createMockApi({ dataDir: dir, settingsOverride: { baseUrl } })
    const exported = mod.setup(host.api)
    try {
      const cmd = host.commands.get('提醒')
      assert.ok(cmd)
      assert.match(await cmd.run('状态', { userId: '10001' }), /Muse 提醒服务在线/)
      assert.match(await cmd.run('推迟 23:15', { userId: '10001' }), /推迟到/)
      assert.match(await cmd.run('静音 阴阳师', { userId: '10001' }), /《阴阳师》/)
      assert.match(await cmd.run('完成', { userId: '10001' }), /Muse 空间/)
      assert.match(await cmd.run('恢复', { userId: '10001' }), /已恢复/)
      assert.match(await cmd.run('状态', { userId: '99999' }), /仅主人/)

      const statusRes = await host.routes.get('/status')()
      assert.equal(statusRes.ok, true)
      assert.equal(statusRes.online, true)

      const remRes = await host.routes.get('/reminders')()
      assert.equal(remRes.ok, true)

      const ctrlRes = await host.routes.get('/control')({ body: { action: 'mute_today', scope: 'type:game_unchecked' } })
      assert.equal(ctrlRes.ok, true)

      const previewRes = await host.routes.get('/preview')()
      assert.equal(previewRes.ok, true)
      assert.match(previewRes.direct, /【Muse 提醒】/)
      assert.ok(previewRes.persona.length > 0)

      // 服务离线时面板路由优雅降级，不抛异常
      mockServer.setOnline(false)
      const offlineStatus = await host.routes.get('/status')()
      assert.equal(offlineStatus.ok, true)
      assert.equal(offlineStatus.online, false)
      mockServer.setOnline(true)

      const panelSrc = readFileSync(join(HERE, 'panel.js'), 'utf8')
      assert.doesNotThrow(() => new vm.Script(`(function () {\n${panelSrc}\n})`, { filename: 'panel.js' }))
    } finally {
      exported.dispose()
    }
  })
})
