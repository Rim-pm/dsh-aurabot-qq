// 上报路由单测：ingestToken 校验、snapshot 自适应轮询与跃迁通知、watch 合并、notify 幂等去重。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAgyStore } from '../lib/store.mjs'
import { createAgyNotifier } from '../lib/notify.mjs'
import { mountIngestRoutes } from '../lib/ingest-routes.mjs'

function makeEnv(t, { token = 'secret-ingest', cfg = {}, stOverride = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'agy-ingest-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  let nowTs = 1_700_000_000_000
  const routes = new Map()
  const sent = []
  const st = {
    enabled: true,
    ingestToken: token,
    pushEnabled: true,
    style: 'direct',
    logProactive: true,
    idleDebounceSec: 10,
    pollNormalSec: 15,
    pollWatchedSec: 5,
    ...stOverride,
  }
  const api = {
    route: (path, handler, opts) => {
      routes.set(path, { handler, opts })
      return () => routes.delete(path)
    },
    onDispose: () => {},
    core: {
      http: {
        body: async (req) => req.body || {},
        send: (res, status, body) => {
          res.statusCode = status
          res.body = body
          return body
        },
      },
    },
  }
  const store = createAgyStore({ dataDir: dir, now: () => nowTs })
  const notifier = createAgyNotifier({
    settings: () => st,
    config: () => ({ enabled: true, dryRun: false, ownerQQ: '10001', ...cfg }),
    store,
    targetChatId: () => 'private:10001',
    sendText: async (to, text, opts) => {
      sent.push({ to, text, opts })
      return { message_id: sent.length }
    },
    now: () => nowTs,
  })
  mountIngestRoutes({ api, settings: () => st, store, notifier, now: () => nowTs })

  const call = async (path, body, { auth = `Bearer ${token}`, method = 'POST' } = {}) => {
    const res = { statusCode: 200, body: null }
    await routes.get(path).handler({
      method,
      headers: {
        ...(auth ? { authorization: auth } : {}),
        'content-type': 'application/json',
      },
      socket: { remoteAddress: '100.64.0.2' },
      body,
    }, res)
    return res
  }

  return { call, store, sent, routes, advance: (ms) => { nowTs += ms } }
}

test('ingestToken 未配置或错误时一律返回 401，且注册了 access:open', async (t) => {
  const empty = makeEnv(t, { token: '' })
  assert.deepEqual(empty.routes.get('/ingest/snapshot').opts, { access: 'open' })
  const r1 = await empty.call('/ingest/snapshot', { sessions: [] }, { auth: 'Bearer anything' })
  assert.equal(r1.statusCode, 401)

  const env = makeEnv(t, { token: 'tok-ok' })
  const r2 = await env.call('/ingest/snapshot', { sessions: [] }, { auth: 'Bearer wrong' })
  assert.equal(r2.statusCode, 401)
  const r3 = await env.call('/ingest/snapshot', { sessions: [] }, { auth: '' })
  assert.equal(r3.statusCode, 401)
})

test('snapshot + watch + 防抖完工提醒闭环与自适应 pollHintSec', async (t) => {
  const env = makeEnv(t)

  // 常态上报 -> pollHintSec=15
  const s1 = await env.call('/ingest/snapshot', {
    workstationId: 'win-dev',
    sessions: [
      { id: 'sess-1', title: '重构任务', projectName: 'RimBot', state: 'running', durationSec: 60, updatedAt: 1000 },
    ],
  })
  assert.equal(s1.statusCode, 200)
  assert.equal(s1.body.pollHintSec, 15)
  assert.deepEqual(s1.body.watchedIds, [])

  // 会话内开启盯守 -> pollHintSec=5
  const w1 = await env.call('/ingest/watch', {
    action: 'watch',
    conversationId: 'sess-1',
    mode: 'once',
    note: '完了提醒我',
  })
  assert.equal(w1.statusCode, 200)
  assert.equal(w1.body.watched, true)
  assert.equal(w1.body.pollHintSec, 5)

  // 首次转 idle -> 进入防抖暂不发送
  const s2 = await env.call('/ingest/snapshot', {
    sessions: [
      { id: 'sess-1', title: '重构任务', projectName: 'RimBot', state: 'idle', durationSec: 120, updatedAt: 2000, lastSummary: '全部单测已通过。' },
    ],
  })
  assert.equal(s2.body.pollHintSec, 5)
  assert.equal(env.sent.length, 0)

  // 超过 10s 防抖 -> 触发 QQ 提醒并带上 proactive 流水标记，once 盯守归档
  env.advance(11_000)
  const s3 = await env.call('/ingest/snapshot', {
    sessions: [
      { id: 'sess-1', title: '重构任务', projectName: 'RimBot', state: 'idle', durationSec: 120, updatedAt: 2000, lastSummary: '全部单测已通过。' },
    ],
  })
  assert.equal(s3.body.pollHintSec, 15)
  assert.deepEqual(s3.body.watchedIds, [])
  assert.equal(env.sent.length, 1)
  assert.equal(env.sent[0].opts.proactive, true)
  assert.equal(env.sent[0].opts.proactiveCause, 'agy-console')
  assert.ok(env.sent[0].text.includes('重构任务'))
})

test('notify 支持按 eventId 幂等去重且脱敏摘要', async (t) => {
  const env = makeEnv(t)
  const r1 = await env.call('/ingest/notify', {
    eventId: 'evt-dup-1',
    conversationId: 'sess-9',
    title: '实验收尾',
    projectName: 'Lab',
    eventType: 'completed',
    summary: '结果落在 D:\\secret\\out.json',
  })
  assert.equal(r1.statusCode, 200)
  assert.equal(r1.body.delivered, true)
  assert.equal(r1.body.deduplicated, false)
  assert.equal(env.sent[0].text.includes('D:\\secret'), false)

  const r2 = await env.call('/ingest/notify', {
    eventId: 'evt-dup-1',
    conversationId: 'sess-9',
    title: '实验收尾',
    eventType: 'completed',
    summary: '重复发送',
  })
  assert.equal(r2.statusCode, 200)
  assert.equal(r2.body.deduplicated, true)
  assert.equal(env.sent.length, 1)
})
