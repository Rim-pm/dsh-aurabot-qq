// /open/events 环形缓冲与单调 seq 持久化：防抖写盘、优雅退出刷盘、重启续接、损坏降级与脱敏裁剪。
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const rootDir = mkdtempSync(join(tmpdir(), 'aurabot-bridge-events-'))
const prevDataDir = process.env.AURABOT_DATA_DIR
process.env.AURABOT_DATA_DIR = rootDir

const { createBridge } = await import('../src/core/bridge.js')
const { registerSecret } = await import('../src/core/redact.js')
const { createFakeDsh } = await import('./helpers/fake-dsh.js')
const { startMockOneBot } = await import('./helpers/mock-onebot.js')
const { apply: applyHost } = await import('../src/host.js')

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function until(fn, ms = 8000) {
  const start = Date.now()
  while (Date.now() - start < ms) {
    const v = await fn()
    if (v) return v
    await sleep(30)
  }
  throw new Error('等不到条件成立')
}

function makeMods() {
  const listeners = new Map()
  return {
    dshTools: () => [],
    listen(event, fn) {
      if (!listeners.has(event)) listeners.set(event, new Set())
      listeners.get(event).add(fn)
      return () => listeners.get(event)?.delete(fn)
    },
    emit(event, ...args) {
      for (const fn of listeners.get(event) || []) fn(...args)
    },
  }
}

function makeBridge(file, persistMs = 300) {
  const mods = makeMods()
  const bridge = createBridge({
    ctx: { provide() {}, get: () => null },
    getConfig: () => ({ ownerQQ: '10001', allow: { private: ['10001'], groups: [] }, bridge: { allowTargets: 'whitelist', dshTools: false, http: true, token: '' } }),
    setConfig: () => {},
    hub: {},
    mods,
    log: { info() {}, warn() {}, debug() {} },
    version: '1.3.4',
    apiVersion: 1,
    overview: async () => ({ onebot: { state: 'connected', login: null }, config: { enabled: true, dryRun: false }, mood: { label: '' } }),
    file,
    persistMs,
  })
  return { bridge, mods }
}

after(() => {
  if (prevDataDir === undefined) delete process.env.AURABOT_DATA_DIR
  else process.env.AURABOT_DATA_DIR = prevDataDir
  rmSync(rootDir, { recursive: true, force: true })
})

test('写入事件 -> 重启重新加载后保留 list 且 seq 延续递增，游标无缝续接', () => {
  const dir = mkdtempSync(join(rootDir, 'case-basic-'))
  const file = join(dir, 'bridge-events.json')

  const first = makeBridge(file, 60_000)
  first.mods.emit('activity', { kind: 'in', chatId: 'private:10001', userId: '10001', nickname: '主人', text: '重启前消息' })
  first.mods.emit('activity', { kind: 'out', chatId: 'private:10001', reply: '重启前回复' })
  first.mods.emit('open/event', 'custom', { note: '标记' })

  const before = first.bridge.ops.events()
  assert.equal(before.ok, true)
  assert.equal(before.seq, 3)
  assert.equal(before.list.length, 3)
  assert.deepEqual(Object.keys(before).sort(), ['list', 'ok', 'seq'])
  const cursor = before.seq

  // 不等防抖定时器到期直接 dispose，应立即同步刷盘
  assert.equal(existsSync(file), false)
  first.bridge.dispose()
  assert.equal(existsSync(file), true)

  const second = makeBridge(file, 60_000)
  const afterRestartEmpty = second.bridge.ops.events({ after: cursor })
  assert.deepEqual(afterRestartEmpty, { ok: true, seq: 3, list: [] })

  const restoredAll = second.bridge.ops.events({ after: 0 })
  assert.equal(restoredAll.seq, 3)
  assert.equal(restoredAll.list.length, 3)
  assert.equal(restoredAll.list[0].type, 'message')
  assert.equal(restoredAll.list[0].nickname, '主人')
  assert.equal(restoredAll.list[0].text, '重启前消息')
  assert.equal(restoredAll.list[1].type, 'reply')
  assert.equal(restoredAll.list[1].text, '重启前回复')
  assert.equal(restoredAll.list[2].type, 'custom')
  assert.deepEqual(restoredAll.list[2].data, { note: '标记' })

  second.mods.emit('activity', { kind: 'in', chatId: 'private:10001', userId: '10001', nickname: '主人', text: '重启后消息' })
  const incremental = second.bridge.ops.events({ after: cursor })
  assert.equal(incremental.ok, true)
  assert.equal(incremental.seq, 4)
  assert.equal(incremental.list.length, 1)
  assert.equal(incremental.list[0].seq, 4)
  assert.equal(incremental.list[0].text, '重启后消息')
  second.bridge.dispose()
})

test('短防抖自动落盘且超过 300 条时重启前后均严格保留最新 300 条', async () => {
  const dir = mkdtempSync(join(rootDir, 'case-ring-'))
  const file = join(dir, 'bridge-events.json')

  const first = makeBridge(file, 30)
  for (let i = 1; i <= 350; i++) {
    first.mods.emit('activity', { kind: i % 2 ? 'in' : 'out', chatId: 'private:10001', userId: '10001', nickname: '主人', text: `msg-${i}`, reply: `msg-${i}` })
  }
  const before = first.bridge.ops.events({ after: 0, limit: 500 })
  assert.equal(before.seq, 350)
  assert.equal(before.list.length, 300)
  assert.equal(before.list[0].seq, 51)
  assert.equal(before.list[299].seq, 350)

  await until(() => existsSync(file))
  const rawDisk = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(rawDisk.seq, 350)
  assert.equal(rawDisk.list.length, 300)
  assert.equal(rawDisk.list[0].seq, 51)
  assert.equal(rawDisk.list[299].seq, 350)
  first.bridge.dispose()

  const second = makeBridge(file, 30)
  const after = second.bridge.ops.events({ after: 0, limit: 300 })
  assert.equal(after.seq, 350)
  assert.equal(after.list.length, 300)
  assert.equal(after.list[0].seq, 51)
  assert.equal(after.list[299].seq, 350)

  const cursor = 348
  second.mods.emit('activity', { kind: 'in', chatId: 'private:10001', userId: '10001', nickname: '主人', text: 'msg-351' })
  const delta = second.bridge.ops.events({ after: cursor })
  assert.equal(delta.seq, 351)
  assert.deepEqual(delta.list.map((e) => e.seq), [349, 350, 351])
  second.bridge.dispose()
})

test('落盘文件缺失、JSON 损坏、空文件或非对象结构时平滑回退为空列表 + seq=0', () => {
  const dir = mkdtempSync(join(rootDir, 'case-corrupt-'))

  // 1. 文件不存在
  const missing = makeBridge(join(dir, 'missing.json'))
  assert.deepEqual(missing.bridge.ops.events(), { ok: true, seq: 0, list: [] })
  missing.bridge.dispose()

  // 2. JSON 损坏
  const brokenFile = join(dir, 'broken.json')
  writeFileSync(brokenFile, '{ bad json', 'utf8')
  const broken = makeBridge(brokenFile)
  assert.deepEqual(broken.bridge.ops.events(), { ok: true, seq: 0, list: [] })
  broken.mods.emit('activity', { kind: 'in', chatId: 'private:1', userId: '1', nickname: 'u', text: '恢复后新消息' })
  assert.equal(broken.bridge.ops.events().seq, 1)
  broken.bridge.dispose()
  const healed = JSON.parse(readFileSync(brokenFile, 'utf8'))
  assert.equal(healed.seq, 1)
  assert.equal(healed.list.length, 1)

  // 3. 空文件 / 数组结构
  const arrayFile = join(dir, 'array.json')
  writeFileSync(arrayFile, '[]', 'utf8')
  const arr = makeBridge(arrayFile)
  assert.deepEqual(arr.bridge.ops.events(), { ok: true, seq: 0, list: [] })
  arr.bridge.dispose()

  const emptyFile = join(dir, 'empty.json')
  writeFileSync(emptyFile, '', 'utf8')
  const empty = makeBridge(emptyFile)
  assert.deepEqual(empty.bridge.ops.events(), { ok: true, seq: 0, list: [] })
  empty.bridge.dispose()
})

test('seq 取 max(已存 seq, 列表最大 seq)，且坏条目会被跳过', () => {
  const dir = mkdtempSync(join(rootDir, 'case-seq-max-'))

  const f1 = join(dir, 'empty-high-seq.json')
  writeFileSync(f1, JSON.stringify({ version: 1, seq: 120, list: [] }), 'utf8')
  const b1 = makeBridge(f1)
  assert.equal(b1.bridge.ops.events().seq, 120)
  b1.mods.emit('activity', { kind: 'out', chatId: 'private:1', reply: 'next' })
  assert.equal(b1.bridge.ops.events().seq, 121)
  assert.equal(b1.bridge.ops.events().list[0].seq, 121)
  b1.bridge.dispose()

  const f2 = join(dir, 'stale-seq-higher-item.json')
  writeFileSync(f2, JSON.stringify({
    version: 1,
    seq: 10,
    list: [
      { bad: true },
      { seq: -1, type: 'message' },
      { seq: 42, at: 1700000000000, type: 'message', chatId: 'private:1', userId: '1', nickname: 'A', text: 'ok' },
    ],
  }), 'utf8')
  const b2 = makeBridge(f2)
  const r2 = b2.bridge.ops.events()
  assert.equal(r2.seq, 42)
  assert.equal(r2.list.length, 1)
  assert.equal(r2.list[0].seq, 42)
  b2.mods.emit('activity', { kind: 'out', chatId: 'private:1', reply: '43' })
  assert.equal(b2.bridge.ops.events().seq, 43)
  b2.bridge.dispose()
})

test('敏感字段与超大原始对象会被脱敏/裁剪，不把密钥或原始大对象写进盘', () => {
  const dir = mkdtempSync(join(rootDir, 'case-sanitize-'))
  const file = join(dir, 'bridge-events.json')
  registerSecret('ab_super_secret_token_999')

  const { bridge, mods } = makeBridge(file)
  const circular = { label: 'loop' }
  circular.self = circular

  mods.emit('activity', {
    kind: 'in',
    chatId: 'private:10001',
    userId: '10001',
    nickname: '主人',
    text: '带上密钥 ab_super_secret_token_999 和超长文本 ' + 'x'.repeat(5000),
    raw: { huge: 'y'.repeat(10000) },
  })
  mods.emit('open/event', 'audit', {
    token: 'secret-tok',
    accessToken: 'acc-123',
    cookie: 'cookie-xyz',
    totalTokens: 256,
    raw: { deep: 'z'.repeat(10000) },
    buf: Buffer.alloc(4096, 1),
    circular,
    ok: true,
  })
  bridge.dispose()

  const rawText = readFileSync(file, 'utf8')
  assert.equal(rawText.includes('ab_super_secret_token_999'), false)
  assert.equal(rawText.includes('secret-tok'), false)
  assert.equal(rawText.includes('acc-123'), false)
  assert.equal(rawText.includes('cookie-xyz'), false)
  assert.equal(rawText.includes('yyyyyyyyyy'), false)
  assert.equal(rawText.includes('zzzzzzzzzz'), false)

  const parsed = JSON.parse(rawText)
  assert.equal(parsed.list.length, 2)
  assert.equal(parsed.list[0].raw, undefined)
  assert.ok(parsed.list[0].text.length <= 4000)
  assert.equal(parsed.list[1].data.token, '***')
  assert.equal(parsed.list[1].data.accessToken, '***')
  assert.equal(parsed.list[1].data.cookie, '***')
  assert.equal(parsed.list[1].data.totalTokens, 256)
  assert.equal(parsed.list[1].data.raw, undefined)
  assert.equal(parsed.list[1].data.buf, '[Buffer 4096]')
  assert.equal(parsed.list[1].data.circular.self, '[Circular]')
})

test('宿主 HTTP GET /aurabot/api/open/events 在重启后保留历史并无缝增量轮询', { timeout: 25000 }, async (t) => {
  const dir = mkdtempSync(join(rootDir, 'case-host-'))
  process.env.AURABOT_DATA_DIR = dir
  process.env.AURABOT_WORKSPACE = join(dir, 'ws')
  const mock = await startMockOneBot({ selfId: '20000002' })
  let fake1 = null
  let fake2 = null
  t.after(async () => {
    try { fake2?.dispose() } catch {}
    try { fake1?.dispose() } catch {}
    await mock.close()
    process.env.AURABOT_DATA_DIR = rootDir
  })

  writeFileSync(join(dir, 'config.json'), JSON.stringify({
    enabled: true, dryRun: false, setupDone: true, botQQ: '20000002', ownerQQ: '10000001',
    allow: { private: ['10000001'], groups: [] },
    group: { interjectChance: 0 },
    snowluma: { autoStart: false, autoAttach: false, httpUrl: mock.httpUrl, wsUrl: mock.wsUrl, httpToken: mock.token, wsToken: mock.token, dir: join(dir, 'no-snowluma') },
    voice: { autoChance: 0 }, stickers: { autoChance: 0 },
    merge: { waitSec: 0.05, maxSec: 0.5 },
    bridge: { http: true, token: 'ab_test_open_events_token' },
  }))

  const auth = { authorization: 'Bearer ab_test_open_events_token' }
  const privMsg = (text) => ({
    message_type: 'private', sub_type: 'friend', user_id: 10000001,
    message_id: Math.floor(Math.random() * 1e6),
    sender: { user_id: 10000001, nickname: '主人' },
    message: [{ type: 'text', data: { text } }],
  })

  // 第一次启动
  fake1 = createFakeDsh({ brain: async ({ inputText }) => `收到:${inputText}` })
  const app1 = applyHost(fake1.ctx)
  await app1.ready
  await fake1.call('/onebot/reconnect')
  await until(() => mock.connected() > 0)

  mock.push(privMsg('重启前你好'))
  await until(async () => {
    if (!mock.calls.some((c) => c.action === 'send_private_msg')) return false
    const ev = (await fake1.call('/open/events?after=0&limit=50', null, auth)).json()
    return ev.list.some((e) => e.type === 'reply')
  })

  const res1 = (await fake1.call('/open/events?after=0&limit=50', null, auth)).json()
  assert.equal(res1.ok, true)
  assert.ok(res1.seq >= 2)
  assert.ok(res1.list.some((e) => e.type === 'message' && e.text === '重启前你好'))
  assert.ok(res1.list.some((e) => e.type === 'reply' && String(e.text).includes('收到:')))
  const cursorBeforeRestart = res1.seq

  // 模拟进程重启
  fake1.dispose()
  fake1 = null

  fake2 = createFakeDsh({ brain: async ({ inputText }) => `重启后:${inputText}` })
  const app2 = applyHost(fake2.ctx)
  await app2.ready
  await fake2.call('/onebot/reconnect')
  await until(() => mock.connected() > 0)

  // 重启后立刻拉全量：历史仍在且 seq 没归零
  const resAfterBoot = (await fake2.call('/open/events?after=0&limit=50', null, auth)).json()
  assert.equal(resAfterBoot.ok, true)
  assert.equal(resAfterBoot.seq, cursorBeforeRestart)
  assert.ok(resAfterBoot.list.some((e) => e.type === 'message' && e.text === '重启前你好'))

  // 用重启前游标增量轮询：空列表、seq 连续、不报错
  const resCursorIdle = (await fake2.call(`/open/events?after=${cursorBeforeRestart}&limit=50`, null, auth)).json()
  assert.deepEqual(resCursorIdle, { ok: true, seq: cursorBeforeRestart, list: [] })

  // 重启后新消息到来：游标无缝拿到新增事件，seq 延续递增
  const beforeCallCount = mock.calls.filter((c) => c.action === 'send_private_msg').length
  mock.push(privMsg('重启后第二句'))
  await until(async () => {
    if (mock.calls.filter((c) => c.action === 'send_private_msg').length <= beforeCallCount) return false
    const ev = (await fake2.call(`/open/events?after=${cursorBeforeRestart}&limit=50`, null, auth)).json()
    return ev.list.some((e) => e.type === 'reply' && String(e.text).includes('重启后:'))
  })

  const resDelta = (await fake2.call(`/open/events?after=${cursorBeforeRestart}&limit=50`, null, auth)).json()
  assert.equal(resDelta.ok, true)
  assert.ok(resDelta.seq > cursorBeforeRestart)
  assert.ok(resDelta.list.every((e) => e.seq > cursorBeforeRestart))
  assert.ok(resDelta.list.some((e) => e.type === 'message' && e.text === '重启后第二句'))
  assert.ok(resDelta.list.some((e) => e.type === 'reply' && String(e.text).includes('重启后:')))
})

test('进程退出（exit）兜底刷盘，未触发防抖定时器也不会丢失事件', () => {
  const dir = mkdtempSync(join(rootDir, 'case-exit-'))
  const file = join(dir, 'bridge-events.json')
  const bridgeUrl = pathToFileURL(join(process.cwd(), 'src/core/bridge.js')).href
  const script = `
    import { createBridge } from ${JSON.stringify(bridgeUrl)}
    const listeners = new Map()
    const mods = {
      dshTools: () => [],
      listen: (e, fn) => { (listeners.get(e) || listeners.set(e, new Set()).get(e)).add(fn); return () => {} },
    }
    createBridge({
      ctx: { provide() {}, get: () => null },
      getConfig: () => ({ ownerQQ: '1', allow: { private: ['1'], groups: [] }, bridge: { allowTargets: 'whitelist', dshTools: false, http: true, token: '' } }),
      setConfig: () => {},
      hub: {},
      mods,
      log: { info() {}, warn() {}, debug() {} },
      version: '1.3.4',
      apiVersion: 1,
      overview: async () => ({ onebot: { state: 'connected', login: null }, config: { enabled: true, dryRun: false }, mood: { label: '' } }),
      file: ${JSON.stringify(file)},
      persistMs: 60000,
    })
    for (const fn of listeners.get('activity') || []) {
      fn({ kind: 'in', chatId: 'private:1', userId: '1', nickname: 'U', text: 'exit-flush-msg' })
    }
    process.exit(0)
  `
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' })
  assert.equal(res.status, 0, res.stderr)
  assert.equal(existsSync(file), true)
  const saved = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(saved.seq, 1)
  assert.equal(saved.list.length, 1)
  assert.equal(saved.list[0].text, 'exit-flush-msg')
})
