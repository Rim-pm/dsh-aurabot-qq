// 离线测试：不联网、不发 QQ、不启动定时器。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { EventEmitter } from 'node:events'
import mod, {
  CATALOG,
  normalizePayload,
  decideAlert,
  matchBlacklist,
  buildWatchAlert,
  isDoneIdle,
  buildDoneSummary,
  summarizeActions,
  parseControl,
  formatStatus,
  formatErrors,
  formatActions,
} from './index.mjs'

const DEFAULTS = {
  baseUrl: '', oasDir: '', target: '', mainMode: 'on', routeMode: 'qq',
  receiveEnabled: true, pushEnabled: true,
  chatEnabled: true, controlEnabled: true, mode: 'direct', instances: '',
  dedupeSec: 120, mergeSec: 0, escalateCount: 3, quietFrom: '', quietTo: '',
  watchSec: 60, watchRecover: true, doneNotify: true, memoryMode: 'daily', summaryAt: '23:50',
  confirmControl: false, oascScript: '', oascShell: '', oasScript: '', oasShell: '', controlTimeoutSec: 60,
}

function fakeSpawn(result = { code: 0, stdout: 'ok', stderr: '' }) {
  const calls = []
  const fn = (command, args) => {
    const child = new EventEmitter()
    child.stdout = new EventEmitter()
    child.stderr = new EventEmitter()
    child.kill = () => {}
    calls.push({ command, args })
    setImmediate(() => {
      if (result.stdout) child.stdout.emit('data', result.stdout)
      if (result.stderr) child.stderr.emit('data', result.stderr)
      child.emit('close', result.code)
    })
    return child
  }
  fn.calls = calls
  return fn
}

function makeHost({ settings = {}, config = { ownerQQ: '10001' }, spawn: spawnFn } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'oas-notify-test-'))
  const st = { ...DEFAULTS, ...settings }
  const reg = { commands: [], routes: new Map(), events: {}, later: [], every: [] }
  const sent = []
  const asks = []
  const memoryWrites = []
  const api = {
    id: 'oas-notify',
    settings: () => st,
    config: () => config,
    dataDir: (...parts) => {
      const file = join(dir, ...parts)
      mkdirSync(dirname(file), { recursive: true })
      return file
    },
    log: { info() {}, warn() {}, error() {}, debug() {} },
    command: (c) => reg.commands.push(c),
    route: (p, h) => reg.routes.set(p, h),
    on: (ev, fn) => { (reg.events[ev] ||= []).push(fn) },
    every: (ms, fn) => { reg.every.push({ ms, fn }); return () => {} },
    later: (ms, fn) => { reg.later.push({ ms, fn }); return () => {} },
    sendText: async (chatId, text) => { sent.push({ chatId, text }) },
    spawn: spawnFn,
    isOwner: (u) => String(u) === String(config.ownerQQ),
    ask: async (opts) => { asks.push(opts); return '人设转述' },
    use: () => ({ add: (x) => memoryWrites.push(x), addEvent: (x) => memoryWrites.push(x) }),
    core: { personas: { current: () => '你是琳。' }, http: { body: async (req) => req?.body || {} } },
  }
  const exp = mod.setup(api)
  return { api, exp, reg, sent, asks, memoryWrites, settings: st, dir }
}

// ---------- 载荷 ----------

test('normalizePayload：增强字段、text 兼容、kind 推断、签名稳定', () => {
  const a = normalizePayload({ title: '御魂1 Orochi', content: 'GameStuckError', instance: '御魂1', task: 'Orochi', kind: 'fatal', eventId: 'e1', at: 123 })
  assert.equal(a.instance, '御魂1')
  assert.equal(a.task, 'Orochi')
  assert.equal(a.kind, 'fatal')
  assert.equal(a.sig, 'e1')
  assert.equal(a.at, 123)

  const b = normalizePayload({ text: '脚本卡住了' })
  assert.equal(b.title, '脚本卡住了')
  assert.equal(b.content, '脚本卡住了')
  assert.equal(b.kind, 'fatal')
  assert.equal(b.sig, '||fatal|脚本卡住了')

  const c = normalizePayload({ title: '普通消息', content: '今天也很顺利' })
  assert.equal(c.kind, 'info')
  assert.equal(normalizePayload({ content: 'x', instance: 'A', task: 'T', kind: 'warning' }).sig, 'A|T|warning|x')
})

// ---------- 去重 / 升级 ----------

test('decideAlert：窗口内跳过、到阈值升级、窗口外重发', () => {
  const alert = { sig: 's' }
  let recent = {}
  let d = decideAlert(recent, alert, { now: 1000, dedupeSec: 60, escalateCount: 3 })
  assert.equal(d.action, 'send')
  recent.s = d.rec

  d = decideAlert(recent, alert, { now: 2000, dedupeSec: 60, escalateCount: 3 })
  assert.equal(d.action, 'skip')
  recent.s = d.rec

  d = decideAlert(recent, alert, { now: 3000, dedupeSec: 60, escalateCount: 3 })
  assert.equal(d.action, 'skip')
  recent.s = d.rec

  d = decideAlert(recent, alert, { now: 4000, dedupeSec: 60, escalateCount: 3 })
  assert.equal(d.action, 'escalate')
  recent.s = d.rec

  d = decideAlert(recent, alert, { now: 100000, dedupeSec: 60, escalateCount: 3 })
  assert.equal(d.action, 'send')
})

// ---------- 黑名单 ----------

test('matchBlacklist：exact 比签名，all 比同实例同类', () => {
  const alert = { sig: 's1', instance: '御魂1', kind: 'fatal' }
  assert.equal(matchBlacklist([{ scope: 'exact', sig: 's1' }], alert).scope, 'exact')
  assert.equal(matchBlacklist([{ scope: 'exact', sig: 'other' }], alert), null)
  assert.equal(matchBlacklist([{ scope: 'all', instance: '御魂1', kind: 'fatal' }], alert).scope, 'all')
  assert.equal(matchBlacklist([{ scope: 'all', instance: '御魂2', kind: 'fatal' }], alert), null)
})

// ---------- 格式化 ----------

test('formatStatus：状态、任务、时长、最近错误', () => {
  const text = formatStatus({
    ok: true,
    backend: { running: true, version: '1.0.0' },
    instances: [{
      name: '御魂1', state: 'running', runningTask: 'Orochi', elapsedSec: 125,
      nextRun: '2026-12-06 15:00:00', lastError: { kind: 'fatal', task: 'Orochi', message: 'stuck' },
    }],
  })
  assert.match(text, /OAS 后端：运行中 · v1\.0\.0/)
  assert.match(text, /御魂1 · 运行中 · 任务 Orochi · 已跑 2 分钟 · 下次 2026-12-06 15:00:00/)
  assert.match(text, /最近错误：致命 · Orochi · stuck/)
  assert.match(formatStatus({ ok: false, message: 'boom' }), /boom/)
})

test('formatErrors：默认只看 fatal/error，--all 才带 info', () => {
  const rows = [
    { id: 'a1', kind: 'fatal', instance: '御魂1', task: 'Orochi', content: '卡住', at: 1 },
    { id: 'a2', kind: 'info', instance: '御魂1', content: '普通', at: 2 },
  ]
  assert.match(formatErrors(rows), /#a1/)
  assert.doesNotMatch(formatErrors(rows), /#a2/)
  assert.match(formatErrors(rows, true), /#a2/)
})

// ---------- webhook ----------

test('webhook：直发主人私聊、去重、写告警记录，且不走 memory', async () => {
  const { exp, sent, memoryWrites, dir } = makeHost()
  const body = { title: '御魂1 Orochi', content: 'GameStuckError', instance: '御魂1', task: 'Orochi', kind: 'fatal', eventId: 'e1' }
  const r = await exp.handleNotify(body)
  assert.equal(r.ok, true)
  assert.equal(r.action, 'send')
  assert.equal(sent.length, 1)
  assert.equal(sent[0].chatId, 'private:10001')
  assert.match(sent[0].text, /【OAS·致命】御魂1 · Orochi/)
  assert.match(sent[0].text, /GameStuckError/)
  assert.deepEqual(memoryWrites, [])

  const again = await exp.handleNotify(body)
  assert.equal(again.deduped, true)
  assert.equal(sent.length, 1, '窗口内同 eventId 不重复发')

  const rows = readFileSync(join(dir, 'alerts.jsonl'), 'utf8').trim().split('\n').map((x) => JSON.parse(x))
  assert.equal(rows.length, 2)
  assert.equal(rows[0].status, 'queued')
  assert.equal(rows[1].status, 'deduped')
})

test('webhook：实例白名单、target 覆盖、人设转述', async () => {
  const only = makeHost({ settings: { instances: '御魂2' } })
  const skipped = await only.exp.handleNotify({ content: 'x', instance: '御魂1', kind: 'fatal', eventId: 'e1' })
  assert.equal(skipped.skipped, true)
  assert.equal(only.sent.length, 0)

  const toGroup = makeHost({ settings: { target: 'group:555' } })
  await toGroup.exp.handleNotify({ content: 'x', instance: '御魂1', kind: 'error', eventId: 'e2' })
  assert.equal(toGroup.sent[0].chatId, 'group:555')

  const persona = makeHost({ settings: { mode: 'persona' } })
  await persona.exp.handleNotify({ content: '卡住', instance: '御魂1', kind: 'fatal', eventId: 'e3' })
  assert.equal(persona.asks.length, 1)
  assert.equal(persona.sent[0].text, '人设转述')
})

// ---------- 命令 ----------

test('/oas mute / unmute / blacklist 与状态查询', async () => {
  const { exp, sent } = makeHost()
  await exp.handleNotify({ content: '卡住', instance: '御魂1', task: 'Orochi', kind: 'fatal', eventId: 'e1' })
  assert.match(await exp.handleCommand('mute last'), /已加入黑名单/)
  const muted = await exp.handleNotify({ content: '卡住', instance: '御魂1', task: 'Orochi', kind: 'fatal', eventId: 'e1' })
  assert.equal(muted.muted, true)
  assert.equal(sent.length, 1, '黑名单命中不再发送')
  assert.match(await exp.handleCommand('blacklist'), /bl1/)
  assert.match(await exp.handleCommand('unmute last'), /已从黑名单移除/)
  assert.match(await exp.handleCommand('help'), /\/oas status/)

  const realFetch = globalThis.fetch
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ ok: true, backend: { running: true }, instances: [{ name: '御魂1', state: 'inactive' }] }) })
  try {
    const text = await exp.handleCommand('status')
    assert.match(text, /御魂1 · 未运行/)
  } finally {
    globalThis.fetch = realFetch
  }
})

test('合并窗口：多条先排队，flush 后合成一条', async () => {
  const { exp, sent, reg } = makeHost({ settings: { mergeSec: 10 } })
  await exp.handleNotify({ content: '第一条', instance: '御魂1', kind: 'error', eventId: 'e1' })
  await exp.handleNotify({ content: '第二条', instance: '御魂1', kind: 'warning', eventId: 'e2' })
  assert.equal(sent.length, 0)
  assert.equal(reg.later.filter((x) => x.ms === 10_000).length, 1)
  await exp.flush()
  assert.equal(sent.length, 1)
  assert.match(sent[0].text, /御魂1 · 2 条/)
  assert.match(sent[0].text, /第一条/)
  assert.match(sent[0].text, /第二条/)
})

// ---------- 自然语言 / noMemory ----------

test('自然语言查询返回 noMemory；默认只认主人私聊，其他聊天不接管', async () => {
  const { exp, reg, sent } = makeHost()
  const handler = reg.events.message[0]
  const result = await handler({ kind: 'private', userId: '10001', chatId: 'private:10001', text: 'OAS 最近报错' })
  assert.deepEqual(result, { handled: true, noMemory: true })
  assert.equal(sent.length, 1)
  assert.match(sent[0].text, /没有 OAS 报错|OAS/)

  assert.equal(await handler({ kind: 'group', userId: '10001', chatId: 'group:555', text: 'OAS 状态' }), false)
  assert.equal(await handler({ kind: 'private', userId: '10002', chatId: 'private:10002', text: 'OAS 状态' }), false)
  assert.equal(await handler({ kind: 'private', userId: '10001', chatId: 'private:10001', text: '今天吃什么' }), false)
})

test('target 设为群时，自然语言和命令只在那个群生效', async () => {
  const { exp, reg, sent } = makeHost({ settings: { target: 'group:123456789' } })
  const handler = reg.events.message[0]
  const inGroup = { kind: 'group', userId: '10001', chatId: 'group:123456789', text: 'OAS 最近报错' }
  assert.deepEqual(await handler(inGroup), { handled: true, noMemory: true })
  assert.equal(sent[0].chatId, 'group:123456789')
  assert.equal(await handler({ ...inGroup, chatId: 'group:999' }), false)
  assert.equal(await handler({ ...inGroup, kind: 'private', chatId: 'private:10001' }), false)

  assert.match(await exp.handleCommand('help', { chatId: 'group:123456789', userId: '10001' }), /\/oas status/)
  assert.equal(await exp.handleCommand('help', { chatId: 'group:999', userId: '10001' }), '')
  assert.equal(await exp.handleCommand('help', { chatId: 'private:10001', userId: '10001' }), '')
})

test('开关：接收/推送/交互/控制可以分别关闭', async () => {
  // 接收关闭：webhook 不处理，也不写告警
  const noReceive = makeHost({ settings: { receiveEnabled: false } })
  const notifyRoute = noReceive.reg.routes.get('/notify')
  const r = await notifyRoute({ body: { content: 'x', instance: '御魂1', kind: 'fatal', eventId: 'e1' } })
  assert.equal(r.disabled, true)
  assert.equal(noReceive.sent.length, 0)
  assert.equal(noReceive.exp.alerts().length, 0)

  // 推送关闭：仍记录，但不发 QQ；测试通知也拦下
  const noPush = makeHost({ settings: { pushEnabled: false } })
  const rec = await noPush.exp.handleNotify({ content: 'x', instance: '御魂1', kind: 'fatal', eventId: 'e2' })
  assert.equal(rec.pushDisabled, true)
  assert.equal(noPush.sent.length, 0)
  assert.equal(noPush.exp.alerts().length, 1)
  assert.equal(noPush.exp.alerts()[0].status, 'push-off')
  const testRoute = noPush.reg.routes.get('/test')
  assert.match((await testRoute()).message, /推送已关闭/)

  // QQ 交互关闭：命令和自然语言都不响应
  const noChat = makeHost({ settings: { chatEnabled: false } })
  assert.equal(await noChat.exp.handleCommand('help', { chatId: 'private:10001', userId: '10001' }), '')
  const handler = noChat.reg.events.message[0]
  assert.equal(await handler({ kind: 'private', userId: '10001', chatId: 'private:10001', text: 'OAS 状态' }), false)

  // 控制关闭：查询仍可用，start/stop 被拦
  const spawnFn = fakeSpawn()
  const noControl = makeHost({ settings: { controlEnabled: false }, spawn: spawnFn })
  assert.match(await noControl.exp.handleCommand('help', { chatId: 'private:10001', userId: '10001' }), /\/oas status/)
  assert.match(await noControl.exp.handleCommand('start 御魂1', { chatId: 'private:10001', userId: '10001' }), /控制命令已关闭/)
  assert.equal(spawnFn.calls.length, 0)
})

// ---------- P2：主动观察 / 控制 / 行为记忆 ----------

test('buildWatchAlert：首次不报、运行中变异常/未运行要报、恢复可选', () => {
  assert.equal(buildWatchAlert('御魂1', null, { state: 'running' }, 1000), null)
  const down = buildWatchAlert('御魂1', { state: 'running' }, { state: 'warning', runningTask: 'Orochi' }, 1000)
  assert.equal(down.kind, 'error')
  assert.match(down.eventId, /oas-watch-御魂1-warning/)
  assert.match(down.content, /任务 Orochi/)
  const dead = buildWatchAlert('御魂1', { state: 'running' }, { state: 'inactive' }, 2000)
  assert.equal(dead.kind, 'fatal')
  const back = buildWatchAlert('御魂1', { state: 'inactive' }, { state: 'running', runningTask: 'Orochi' }, 3000)
  assert.equal(back.kind, 'info')
  assert.match(back.content, /恢复了/)
  assert.equal(buildWatchAlert('御魂1', { state: 'inactive' }, { state: 'running' }, 3000, { recover: false }), null)
})

test('applyWatch：第一次只建基线，第二次变化才发，恢复也发', async () => {
  const { exp, sent } = makeHost()
  await exp.applyWatch({ instances: [{ name: '御魂1', state: 'running', runningTask: 'Orochi' }] }, 1000)
  assert.equal(sent.length, 0)
  await exp.applyWatch({ instances: [{ name: '御魂1', state: 'warning', runningTask: 'Orochi' }] }, 2000)
  assert.equal(sent.length, 1)
  assert.match(sent[0].text, /从运行中变成异常/)
  await exp.applyWatch({ instances: [{ name: '御魂1', state: 'running', runningTask: 'Orochi' }] }, 3000)
  assert.equal(sent.length, 2)
  assert.match(sent[1].text, /恢复了/)
})

function fmtRun(ms) {
  const d = new Date(ms)
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:00`
}

test('isDoneIdle：跑完且下次在将来才算收工；buildDoneSummary 合成一条', () => {
  const now = new Date(2026, 11, 9, 20, 0, 0).getTime()
  const next = {
    state: 'running', runningTask: '', pending: 0,
    nextRun: fmtRun(now + 13 * 3600_000), waitingNext: '', lastErrorAt: 0, at: now,
  }
  assert.equal(isDoneIdle(next, now), true)
  assert.equal(isDoneIdle({ ...next, runningTask: 'RealmRaid' }, now), false)
  assert.equal(isDoneIdle({ ...next, pending: 1 }, now), false)
  assert.equal(isDoneIdle({ ...next, lastErrorAt: now - 60_000 }, now), false)
  assert.equal(isDoneIdle({ ...next, nextRun: fmtRun(now + 10 * 60_000) }, now), false)

  const summary = buildDoneSummary({
    御魂1: { nextRun: '2026-12-10 09:05:00' },
    大号早起: { nextRun: '2026-12-10 09:05:00' },
  }, now)
  assert.ok(summary)
  assert.equal(summary.done, true)
  assert.equal(summary.kind, 'info')
  assert.match(summary.content, /今天的任务都做完了/)
  assert.match(summary.content, /御魂1/)
  assert.match(summary.content, /大号早起/)
  assert.match(summary.content, /下次/)
  assert.equal(buildDoneSummary({}, now), null)
})

test('applyWatch：跑完任务后连续两次空闲才推完成，split 也推 QQ', async () => {
  const host = makeHost({ settings: { watchSec: 0, routeMode: 'split' } })
  const now = new Date(2026, 11, 9, 20, 0, 0).getTime()
  const tomorrow = fmtRun(now + 13 * 3600_000)
  const base = {
    name: '御魂1', state: 'running', runningTask: 'Exploration', nextRun: tomorrow,
    schedule: { pending: [], waiting: [{ name: 'Restart', next_run: tomorrow }] },
  }
  await host.exp.applyWatch({ instances: [base] }, now, { down: false })
  assert.equal(host.sent.length, 0)
  await host.exp.applyWatch({ instances: [{ ...base, runningTask: null }] }, now + 60_000, { down: false })
  assert.equal(host.sent.length, 0, '第一次空闲只记候选')
  await host.exp.applyWatch({ instances: [{ ...base, runningTask: null }] }, now + 120_000, { down: false })
  assert.equal(host.sent.length, 0, '确认收工后还要再等一个窗口')
  await host.exp.applyWatch({ instances: [{ ...base, runningTask: null }] }, now + 180_000, { down: false })
  assert.equal(host.sent.length, 1, '稳定空闲后推一条')
  assert.match(host.sent[0].text, /今天的任务都做完了/)
  assert.match(host.sent[0].text, /御魂1/)
  await host.exp.applyWatch({ instances: [{ ...base, runningTask: null }] }, now + 240_000, { down: false })
  assert.equal(host.sent.length, 1, '不重复推')
})

test('applyWatch：多个实例先后空闲，只在最后一个结束后推一条汇总', async () => {
  const host = makeHost({ settings: { watchSec: 0, routeMode: 'split' } })
  const now = new Date(2026, 11, 9, 20, 0, 0).getTime()
  const tomorrow = fmtRun(now + 13 * 3600_000)
  const a = {
    name: '大号早起', state: 'running', runningTask: 'Exploration', nextRun: tomorrow,
    schedule: { pending: [], waiting: [{ name: 'Restart', next_run: tomorrow }] },
  }
  const b = { ...a, name: '小号早起', runningTask: 'RealmRaid' }
  await host.exp.applyWatch({ instances: [a, b] }, now, { down: false })
  await host.exp.applyWatch({ instances: [{ ...a, runningTask: null }, b] }, now + 60_000, { down: false })
  assert.equal(host.sent.length, 0)
  await host.exp.applyWatch({ instances: [{ ...a, runningTask: null }, b] }, now + 120_000, { down: false })
  assert.equal(host.sent.length, 0, '还有一个在跑，不推')
  await host.exp.applyWatch({ instances: [{ ...a, runningTask: null }, { ...b, runningTask: null }] }, now + 180_000, { down: false })
  assert.equal(host.sent.length, 0, '最后一个也要等确认')
  await host.exp.applyWatch({ instances: [{ ...a, runningTask: null }, { ...b, runningTask: null }] }, now + 240_000, { down: false })
  assert.equal(host.sent.length, 0, '最后确认后还要再等一个窗口')
  await host.exp.applyWatch({ instances: [{ ...a, runningTask: null }, { ...b, runningTask: null }] }, now + 300_000, { down: false })
  assert.equal(host.sent.length, 1, '全部稳定空闲后只推一条')
  assert.match(host.sent[0].text, /大号早起/)
  assert.match(host.sent[0].text, /小号早起/)
  await host.exp.applyWatch({ instances: [{ ...a, runningTask: null }, { ...b, runningTask: null }] }, now + 360_000, { down: false })
  assert.equal(host.sent.length, 1, '不重复推')
})

test('applyWatch：今天晚些还有排期的实例会推迟汇总', async () => {
  const host = makeHost({ settings: { watchSec: 0, routeMode: 'split' } })
  const now = new Date(2026, 11, 9, 20, 0, 0).getTime()
  const todayLater = fmtRun(now + 2 * 3600_000)
  const tomorrow = fmtRun(now + 13 * 3600_000)
  const a = {
    name: '大号早起', state: 'running', runningTask: 'Exploration', nextRun: tomorrow,
    schedule: { pending: [], waiting: [{ name: 'Restart', next_run: tomorrow }] },
  }
  const b = {
    name: '小号早起', state: 'inactive', runningTask: '', nextRun: todayLater,
    schedule: { pending: [], waiting: [{ name: 'RealmRaid', next_run: todayLater }] },
  }
  await host.exp.applyWatch({ instances: [a, b] }, now, { down: false })
  await host.exp.applyWatch({ instances: [{ ...a, runningTask: null }, b] }, now + 60_000, { down: false })
  await host.exp.applyWatch({ instances: [{ ...a, runningTask: null }, b] }, now + 120_000, { down: false })
  await host.exp.applyWatch({ instances: [{ ...a, runningTask: null }, b] }, now + 180_000, { down: false })
  assert.equal(host.sent.length, 0, '小号今天还有排期，先不报全部完成')

  await host.exp.applyWatch({ instances: [{ ...a, runningTask: null }, { ...b, state: 'running', runningTask: 'RealmRaid' }] }, now + 240_000, { down: false })
  const bDone = {
    ...b, state: 'running', runningTask: null, nextRun: tomorrow,
    schedule: { pending: [], waiting: [{ name: 'Restart', next_run: tomorrow }] },
  }
  await host.exp.applyWatch({ instances: [{ ...a, runningTask: null }, bDone] }, now + 300_000, { down: false })
  await host.exp.applyWatch({ instances: [{ ...a, runningTask: null }, bDone] }, now + 360_000, { down: false })
  await host.exp.applyWatch({ instances: [{ ...a, runningTask: null }, bDone] }, now + 420_000, { down: false })
  assert.equal(host.sent.length, 1, '两个都跑完后只推一条')
  assert.match(host.sent[0].text, /大号早起/)
  assert.match(host.sent[0].text, /小号早起/)
})

test('applyWatch：排期过了还没跑就不无限等', async () => {
  const host = makeHost({ settings: { watchSec: 0, routeMode: 'split' } })
  const now = new Date(2026, 11, 9, 20, 0, 0).getTime()
  const todayLater = fmtRun(now + 30 * 60_000)
  const tomorrow = fmtRun(now + 13 * 3600_000)
  const a = {
    name: '大号早起', state: 'running', runningTask: 'Exploration', nextRun: tomorrow,
    schedule: { pending: [], waiting: [{ name: 'Restart', next_run: tomorrow }] },
  }
  const b = {
    name: '小号早起', state: 'inactive', runningTask: '', nextRun: todayLater,
    schedule: { pending: [], waiting: [{ name: 'RealmRaid', next_run: todayLater }] },
  }
  await host.exp.applyWatch({ instances: [a, b] }, now, { down: false })
  await host.exp.applyWatch({ instances: [{ ...a, runningTask: null }, b] }, now + 60_000, { down: false })
  await host.exp.applyWatch({ instances: [{ ...a, runningTask: null }, b] }, now + 120_000, { down: false })
  assert.equal(host.sent.length, 0)
  // 排期时间已过，小号仍没跑、也没有到期任务：放弃这条计划，别再无限等。
  const bMissed = { ...b, nextRun: '', schedule: { pending: [], waiting: [] } }
  await host.exp.applyWatch({ instances: [{ ...a, runningTask: null }, bMissed] }, now + 2 * 3600_000, { down: false })
  await host.exp.applyWatch({ instances: [{ ...a, runningTask: null }, bMissed] }, now + 2 * 3600_000 + 60_000, { down: false })
  assert.equal(host.sent.length, 1, '计划过时后不再无限等')
  assert.match(host.sent[0].text, /大号早起/)
})

test('applyWatch：有实例异常结束时不推全部完成汇总', async () => {
  const host = makeHost({ settings: { watchSec: 0, routeMode: 'split' } })
  const now = new Date(2026, 11, 9, 20, 0, 0).getTime()
  const tomorrow = fmtRun(now + 13 * 3600_000)
  const a = {
    name: '大号早起', state: 'running', runningTask: 'Exploration', nextRun: tomorrow,
    schedule: { pending: [], waiting: [] },
  }
  const b = { ...a, name: '小号早起', runningTask: 'RealmRaid' }
  await host.exp.applyWatch({ instances: [a, b] }, now, { down: false })
  await host.exp.applyWatch({ instances: [{ ...a, runningTask: null }, b] }, now + 60_000, { down: false })
  await host.exp.applyWatch({ instances: [{ ...a, runningTask: null }, b] }, now + 120_000, { down: false })
  await host.exp.applyWatch({ instances: [{ ...a, runningTask: null }, { ...b, runningTask: null, state: 'warning' }] }, now + 180_000, { down: false })
  assert.equal(host.sent.length, 0, '有异常时不报全部完成')
})

test('tickWatch：OAS 连不上时指数退避，不会每 30s 重试', async () => {
  const { exp } = makeHost({ settings: { watchSec: 60 } })
  const realFetch = globalThis.fetch
  let calls = 0
  globalThis.fetch = async () => { calls += 1; throw new Error('fetch failed') }
  try {
    assert.deepEqual(await exp.tickWatch(1_000), [])          // 首次尝试
    assert.equal(calls, 1)
    await exp.tickWatch(1_000 + 30_000)                        // 30s 后还在退避窗口内，不重试
    assert.equal(calls, 1)
    await exp.tickWatch(1_000 + 120_000)                       // 退避到 120s 才再试
    assert.equal(calls, 2)
    await exp.tickWatch(1_000 + 120_000 + 60_000)              // 下一次退避 240s，不重试
    assert.equal(calls, 2)
  } finally {
    globalThis.fetch = realFetch
  }
})

test('summarizeActions：只数成功动作，文本不出现实例名', () => {
  const text = summarizeActions([
    { action: 'start', ok: true, at: 1 },
    { action: 'stop', ok: true, at: 2 },
    { action: 'restart', ok: false, at: 3 },
  ])
  assert.match(text, /启动了 1 次/)
  assert.match(text, /停止了 1 次/)
  assert.doesNotMatch(text, /重启/)
  assert.doesNotMatch(text, /御魂/)
  assert.equal(summarizeActions([{ action: 'start', ok: false, at: 1 }]), '')
})

test('parseControl：只认 start/stop/restart，实例列表可空', () => {
  assert.deepEqual(parseControl(['start', '御魂1']), { action: 'start', instances: ['御魂1'] })
  assert.deepEqual(parseControl(['restart', '御魂1', '御魂2']).instances, ['御魂1', '御魂2'])
  assert.equal(parseControl(['start']).instances.length, 0)
  assert.equal(parseControl(['rm', '御魂1']), null)
})

test('控制：校验 /config_list、写审计、memory each', async () => {
  const spawnFn = fakeSpawn()
  const host = makeHost({ settings: { memoryMode: 'each' }, spawn: spawnFn })
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    if (String(url).endsWith('/config_list')) return { ok: true, json: async () => ['御魂1', '御魂2'] }
    throw new Error('unexpected ' + url)
  }
  try {
    const msg = { chatId: 'private:10001', userId: '10001' }
    const out = await host.exp.handleCommand('start 御魂1', msg)
    assert.match(out, /御魂1：启动完成/)
    assert.deepEqual(spawnFn.calls[0].args, ['start', '御魂1'])
    const actions = host.exp.actions()
    assert.equal(actions.length, 1)
    assert.equal(actions[0].action, 'start')
    assert.equal(actions[0].ok, true)
    assert.equal(host.memoryWrites.length, 1)
    assert.match(host.memoryWrites[0].text, /启动了一个游戏脚本/)

    const bad = await host.exp.handleCommand('stop 不存在', msg)
    assert.match(bad, /没有这些实例/)
    assert.equal(host.exp.actions().length, 1)
  } finally {
    globalThis.fetch = realFetch
  }
})

test('控制：二次确认默认关，打开后要 confirm', async () => {
  const spawnFn = fakeSpawn()
  const host = makeHost({ settings: { confirmControl: true }, spawn: spawnFn })
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    if (String(url).endsWith('/config_list')) return { ok: true, json: async () => ['御魂1'] }
    throw new Error('unexpected ' + url)
  }
  try {
    const msg = { chatId: 'private:10001', userId: '10001' }
    const ask = await host.exp.handleCommand('stop 御魂1', msg)
    assert.match(ask, /\/oas confirm \d+/)
    assert.equal(spawnFn.calls.length, 0)
    const token = host.exp.state.pendingConfirm.token
    const done = await host.exp.handleCommand(`confirm ${token}`, msg)
    assert.match(done, /御魂1：停止完成/)
    assert.equal(spawnFn.calls.length, 1)
  } finally {
    globalThis.fetch = realFetch
  }
})

test('每日汇总：到点写一条，同一天不重复', async () => {
  const spawnFn = fakeSpawn()
  const host = makeHost({ settings: { memoryMode: 'daily', summaryAt: '00:00' }, spawn: spawnFn })
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    if (String(url).endsWith('/config_list')) return { ok: true, json: async () => ['御魂1'] }
    throw new Error('unexpected ' + url)
  }
  try {
    await host.exp.handleCommand('start 御魂1', { chatId: 'private:10001', userId: '10001' })
    const text = await host.exp.tickSummary(Date.now())
    assert.match(text, /今天帮主人启动了 1 次游戏脚本/)
    assert.equal(host.memoryWrites.length, 1)
    assert.equal(await host.exp.tickSummary(Date.now()), '')
    assert.equal(host.memoryWrites.length, 1)
  } finally {
    globalThis.fetch = realFetch
  }
})

test('formatStatus：有 progress 就显示场次/胜负，没有就跳过', () => {
  const text = formatStatus({
    ok: true,
    instances: [{ name: '御魂1', state: 'running', progress: { battles: { started: 42, won: 40, lost: 2 } } }],
  })
  assert.match(text, /进度：场次 42 · 胜 40 · 负 2/)
  assert.doesNotMatch(formatStatus({ ok: true, instances: [{ name: '御魂1', state: 'running' }] }), /进度：/)
})

test('formatActions：最近控制记录', () => {
  const text = formatActions([{ id: 'c1', action: 'start', instance: '御魂1', ok: true, at: 1 }])
  assert.match(text, /#c1 start · 御魂1 · 成功/)
})

// ---------- App 接口：主开关 / 分流 / 控制目录 ----------

test('主开关：paused 仍记账但不推，off 完全不处理', async () => {
  const paused = makeHost({ settings: { mainMode: 'paused' } })
  const r = await paused.exp.handleNotify({ content: '卡住', instance: '御魂1', kind: 'fatal', eventId: 'e1' })
  assert.equal(r.paused, true)
  assert.equal(paused.sent.length, 0)
  const rows = paused.exp.alerts()
  assert.equal(rows.length, 1)
  assert.equal(rows[0].status, 'paused')
  assert.equal(rows[0].seq, 1)

  const off = makeHost({ settings: { mainMode: 'off' } })
  const d = await off.exp.handleNotify({ content: '卡住', instance: '御魂1', kind: 'fatal', eventId: 'e2' })
  assert.equal(d.disabled, true)
  assert.equal(d.reason, 'off')
  assert.equal(off.sent.length, 0)
  assert.equal(off.exp.alerts().length, 0, 'off 不写告警')
})

test('分流：app 不推 QQ，split 只推 fatal/error，记录带 route', async () => {
  const appOnly = makeHost({ settings: { routeMode: 'app' } })
  const a = await appOnly.exp.handleNotify({ content: 'x', instance: '御魂1', kind: 'fatal', eventId: 'e1' })
  assert.equal(a.appOnly, true)
  assert.equal(appOnly.sent.length, 0)
  assert.equal(appOnly.exp.alerts()[0].status, 'app')
  assert.equal(appOnly.exp.alerts()[0].route, 'app')

  const split = makeHost({ settings: { routeMode: 'split' } })
  await split.exp.handleNotify({ content: 'w', instance: '御魂1', kind: 'warning', eventId: 'e2' })
  assert.equal(split.sent.length, 0, 'warning 不推')
  await split.exp.handleNotify({ content: 'e', instance: '御魂1', kind: 'error', eventId: 'e3' })
  assert.equal(split.sent.length, 1, 'error 要推')
  assert.equal(split.exp.alerts()[1].route, 'split')
})

test('控制目录：21 项、六个分组、backend-start 也开放', () => {
  assert.equal(CATALOG.length, 21)
  const groups = new Set(CATALOG.map((x) => x.group))
  assert.deepEqual([...groups].sort(), ['backend', 'console', 'evo', 'instance', 'solo', 'task'])
  assert.equal(CATALOG.find((x) => x.id === 'backend-start').enabled, true)
  assert.equal(CATALOG.find((x) => x.id === 'backend-start').label, '启动环境')
  assert.equal(CATALOG.find((x) => x.id === 'backend-stop').label, '收尾')
  assert.match(CATALOG.find((x) => x.id === 'backend-stop').confirmText, /mumu 保留/)
  assert.equal(CATALOG.find((x) => x.id === 'backend-status').label, '环境状态')
  const host = makeHost()
  const copy = host.exp.catalog()
  assert.equal(copy.length, 21)
  copy[0].label = '改了'
  assert.notEqual(host.exp.catalog()[0].label, '改了', 'catalog 返回副本')
})

test('控制目录：controlEnabled 关掉时全部 enabled:false + hint（App 置灰不隐藏）', () => {
  const off = makeHost({ settings: { controlEnabled: false } })
  const list = off.exp.catalog()
  assert.equal(list.length, 21)
  assert.ok(list.every((x) => x.enabled === false), '21 项都要置灰')
  assert.ok(list.every((x) => typeof x.hint === 'string' && x.hint.length > 0), '每项都有置灰说明')
  assert.equal(list.find((x) => x.id === 'start').hint, '没在跑的实例', '原有 hint 不被覆盖')
  assert.equal(list.find((x) => x.id === 'stop').hint, '面板里控制命令关着', '没有 hint 的补上说明')
})

test('controlAction：实例校验、stopall 逐实例、oas-run 路径校验、审计带 source/requestId', async () => {
  const spawnFn = fakeSpawn()
  const host = makeHost({ spawn: spawnFn })
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    if (String(url).endsWith('/config_list')) return { ok: true, json: async () => ['御魂1', '御魂2'] }
    throw new Error('unexpected ' + url)
  }
  try {
    const bad = await host.exp.controlAction('stop', { instances: ['不存在'] }, { source: 'app', requestId: 'r1' })
    assert.equal(bad.ok, false)
    assert.equal(bad.code, 400)
    assert.deepEqual(bad.instances, ['御魂1', '御魂2'])

    const stopall = await host.exp.controlAction('stopall', {}, { source: 'app', requestId: 'r2' })
    assert.equal(stopall.ok, true)
    assert.deepEqual(stopall.results.map((x) => x.instance), ['御魂1', '御魂2'])
    assert.equal(spawnFn.calls[0].args[0], 'stopall')

    const task = await host.exp.controlAction('runtask', { task: 'Exploration', instances: ['御魂1'] }, { source: 'app', requestId: 'rt' })
    assert.equal(task.ok, true)
    assert.deepEqual(spawnFn.calls.at(-1).args, ['runtask', 'Exploration', '御魂1'], 'oasc.ps1 的子命令是 runtask，不是 run-task')

    const badScript = await host.exp.controlAction('oas-run', { script: '../evil.py' }, { source: 'app', requestId: 'r3' })
    assert.equal(badScript.ok, false)
    assert.equal(badScript.code, 400)
    assert.match(badScript.message, /\.py/)

    const run = await host.exp.controlAction('oas-run', { script: 'nakk/quick.py', args: ['--x'] }, { source: 'app', requestId: 'r4' })
    assert.equal(run.ok, true)
    assert.equal(run.stdout, 'ok')
    const last = host.exp.actions().at(-1)
    assert.equal(last.action, 'oas-run')
    assert.equal(last.source, 'app')
    assert.equal(last.requestId, 'r4')
    assert.equal(last.seq, host.exp.actions().length)
  } finally {
    globalThis.fetch = realFetch
  }
})

test('探索+突破连跑：id 映射到 explor-raid，源码不写死实例名', async () => {
  const item = CATALOG.find((x) => x.id === 'solo-explor-raid')
  assert.ok(item)
  assert.equal(item.label, '探索+突破连跑')
  assert.equal('instances' in item, false, '适用范围由 instance-policy.json 下发')
  assert.deepEqual(item.params, { instances: 'optional' })
  assert.equal(CATALOG.find((x) => x.id === 'solo-raid').label, '只跑突破')
  const spawnFn = fakeSpawn()
  const host = makeHost({ spawn: spawnFn })
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    if (String(url).endsWith('/config_list')) return { ok: true, json: async () => ['御魂1', '御魂2'] }
    throw new Error('unexpected ' + url)
  }
  try {
    const r = await host.exp.controlAction('solo-explor-raid', { instances: ['御魂1'] }, { source: 'app', requestId: 'rx' })
    assert.equal(r.ok, true)
    assert.deepEqual(spawnFn.calls.at(-1).args, ['explor-raid', '御魂1'], 'id 要映射成 OAS 的命令名')
  } finally {
    globalThis.fetch = realFetch
  }
})

test('实例策略：applyInstancePolicy 只加字段不改旧字段，越界动作整批拒绝', async () => {
  const host = makeHost({ spawn: fakeSpawn() })
  writeFileSync(join(host.dir, 'instance-policy.json'), JSON.stringify({
    instances: {
      '大号早起': { actions: ['start', 'stop', 'restart'] },
      '御魂3': { hidden: true },
      '只读号': { actions: [] },
    },
  }))
  const list = host.exp.applyInstancePolicy([
    { name: '大号早起', state: 'running' },
    { name: '御魂3', state: 'inactive' },
    { name: '只读号', state: 'inactive' },
    { name: '御魂1', state: 'inactive' },
  ])
  assert.deepEqual(list[0].actions, ['start', 'stop', 'restart'])
  assert.equal(list[0].state, 'running', '旧字段保留')
  assert.equal(list[1].hidden, true)
  assert.equal('actions' in list[1], false, '没配 actions 就不加')
  assert.deepEqual(list[2].actions, [], '空数组是只读，不能当缺省')
  assert.equal('actions' in list[3], false, '没配的实例原样返回')
  assert.equal('hidden' in list[3], false)

  const realFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    if (String(url).endsWith('/config_list')) return { ok: true, json: async () => ['大号早起', '御魂3', '只读号', '御魂1'] }
    throw new Error('unexpected ' + url)
  }
  try {
    const denied = await host.exp.controlAction('solo-raid', { instances: ['大号早起'] }, { source: 'app' })
    assert.equal(denied.ok, false)
    assert.equal(denied.code, 400)
    assert.equal(denied.error, 'instance-action-not-allowed')
    assert.equal(denied.instance, '大号早起')
    assert.match(denied.message, /只跑突破/)
    const emptyDenied = await host.exp.controlAction('start', { instances: ['只读号'] }, { source: 'app' })
    assert.equal(emptyDenied.error, 'instance-action-not-allowed')
    const ok = await host.exp.controlAction('start', { instances: ['御魂1'] }, { source: 'app' })
    assert.equal(ok.ok, true)
  } finally {
    globalThis.fetch = realFetch
  }
})

test('全局动作（backend-status）的 results / 审计行都不带 instance 键', async () => {
  const host = makeHost({ spawn: fakeSpawn() })
  const r = await host.exp.controlAction('backend-status', {}, { source: 'app', requestId: 'rb' })
  assert.equal(r.ok, true)
  assert.equal('instance' in r.results[0], false, '结果里不要空串实例')
  const last = host.exp.actions().at(-1)
  assert.equal(last.action, 'backend-status')
  assert.equal('instance' in last, false, '审计行也不带 instance 键')
})

test('muteAlert / unmuteAlert：按 seq 静音、按 id 撤销、失败给 code', async () => {
  const host = makeHost()
  await host.exp.handleNotify({ content: '卡住', instance: '御魂1', task: 'Orochi', kind: 'fatal', eventId: 'e1' })
  const m = host.exp.muteAlert({ seq: 1, scope: 'exact' })
  assert.equal(m.ok, true)
  assert.equal(m.item.id, 'bl1')
  assert.equal(host.exp.black.items.length, 1)

  const miss = host.exp.unmuteAlert({ id: 'nope' })
  assert.equal(miss.ok, false)
  assert.equal(miss.code, 404)

  const u = host.exp.unmuteAlert({ id: 'bl1' })
  assert.equal(u.ok, true)
  assert.equal(host.exp.black.items.length, 0)
})
