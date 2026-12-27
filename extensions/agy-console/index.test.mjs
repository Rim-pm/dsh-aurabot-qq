// agy-console 端到端装配单测：元数据一致性、私聊上下文/工具权限隔离、/agy 命令与人设超时回退。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import mod, { isInQuietHours, parseAgyCommand } from './index.mjs'

const ROOT = fileURLToPath(new URL('./', import.meta.url))

test('module.json / package.json / index.mjs 元数据一致', () => {
  const manifest = JSON.parse(readFileSync(join(ROOT, 'module.json'), 'utf8'))
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
  assert.equal(manifest.id, mod.id)
  assert.equal(manifest.version, mod.version)
  assert.equal(pkg.version, mod.version)
  assert.equal(manifest.api, mod.api)
})

test('parseAgyCommand 与跨午夜静默时段判定', () => {
  assert.deepEqual(parseAgyCommand(''), { cmd: 'status' })
  assert.deepEqual(parseAgyCommand('list'), { cmd: 'list' })
  assert.deepEqual(parseAgyCommand('watch ChronoMark'), { cmd: 'watch', query: 'ChronoMark' })
  assert.deepEqual(parseAgyCommand('unwatch c123'), { cmd: 'unwatch', query: 'c123' })

  // 2026-12-27 02:30 Asia/Shanghai = 2026-12-26T18:30:00Z
  assert.equal(isInQuietHours('01:00', '08:00', Date.parse('2026-12-26T18:30:00Z')), true)
  // 2026-12-27 12:00 Asia/Shanghai = 2026-12-27T04:00:00Z
  assert.equal(isInQuietHours('01:00', '08:00', Date.parse('2026-12-27T04:00:00Z')), false)
  // 跨午夜 23:00 ~ 07:00
  assert.equal(isInQuietHours('23:00', '07:00', Date.parse('2026-12-27T15:30:00Z')), true)
})

test('主人私聊注入上下文与工具，群聊与非主人严格隔离，人设失败回退原文', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-idx-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const nowTs = 1_700_000_000_000
  let ctxFn = null
  let toolFn = null
  const sent = []
  const commands = new Map()
  const routes = new Map()

  const api = {
    dataDir: () => dir,
    settings: () => ({ enabled: true, ingestToken: 't1', style: 'persona', pushEnabled: true, logProactive: true }),
    config: () => ({ enabled: true, dryRun: false, ownerQQ: '10001' }),
    isOwner: (uid) => String(uid) === '10001',
    context: (fn) => { ctxFn = fn },
    rule: () => {},
    tool: (fn) => { toolFn = fn },
    defineTool: (def) => def,
    command: (def) => { commands.set(def.name, def.run) },
    route: (path, fn) => { routes.set(path, fn); return () => routes.delete(path) },
    on: () => () => {},
    onDispose: () => {},
    use: () => null,
    log: { info() {}, warn() {}, error() {}, debug() {} },
    sendText: async (to, text, opts) => { sent.push({ to, text, opts }); return { message_id: 1 } },
    ask: async () => { throw new Error('模型暂不可用') },
    core: {
      hub: { turnSendersAllOwner: (sid) => sid === 'owner-sess' },
      personas: { current: () => '琳' },
    },
  }

  const inst = mod.setup(api, { now: () => nowTs })
  inst.store.setSnapshot({
    workstationId: 'win-main',
    lastHeartbeatAt: nowTs - 5000,
    sessions: [
      { id: 'abc-123', title: 'RimBot 控制台开发', projectName: 'RimBot', state: 'running', group: 'active', model: 'Neon', stepCount: 10, startedAt: nowTs - 60_000, updatedAt: nowTs, durationSec: 60, pendingTaskCount: 0, runningSubagentCount: 0, wait: null, lastSummary: '正在跑测试' },
    ],
  })

  // 上下文：主人私聊有内容，群聊/非主人为空
  assert.ok(ctxFn({ chat: { kind: 'private', userId: '10001' } }).includes('RimBot 控制台开发'))
  assert.equal(ctxFn({ chat: { kind: 'private', userId: '99999' } }), '')
  assert.equal(ctxFn({ chat: { kind: 'group', groupId: '123', userId: '10001' } }), '')

  // 工具：仅主人私聊返回 3 个工具，且复核 turnSendersAllOwner
  assert.equal(toolFn({ chat: { kind: 'group', userId: '10001' }, sessionId: 'owner-sess' }).length, 0)
  const ownerTools = toolFn({ chat: { kind: 'private', userId: '10001' }, sessionId: 'owner-sess' })
  assert.equal(ownerTools.length, 3)
  const watchRes = await ownerTools.find((x) => x.name === 'agy_watch').execute({ query: '控制台' })
  assert.equal(watchRes.ok, true)

  const deniedTools = toolFn({ chat: { kind: 'private', userId: '10001' }, sessionId: 'spoof-sess' })
  const deniedRes = await deniedTools.find((x) => x.name === 'agy_watch').execute({ query: '控制台' })
  assert.equal(deniedRes.ok, false)

  // /agy 命令
  const cmdReply = await commands.get('agy')('status', { userId: '10001' })
  assert.ok(cmdReply.includes('[盯守中]'))
  assert.ok((await commands.get('agy')('status', { userId: '99999' })).includes('仅主人'))

  // 人设失败优雅回退直发原文
  const testRes = await routes.get('/test-notify')({})
  assert.equal(testRes.ok, true)
  assert.equal(testRes.deliveryStatus, 'sent')
  assert.equal(testRes.style, 'direct')
  assert.ok(sent[0].text.includes('[Antigravity · 主动汇报]'))
})
