// 手机端反向挂载路由单测：overview/sessions/events/watch/settings、幂等、乐观锁与脱敏边界。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAgyStore } from '../lib/store.mjs'
import { mountAgyAppRoutes } from '../lib/app-routes.mjs'

function makeEnv(t) {
  const dir = mkdtempSync(join(tmpdir(), 'agy-app-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const nowTs = 1_700_000_000_000
  let st = {
    enabled: true,
    ingestToken: 'SUPER_SECRET_INGEST',
    target: 'group:1234567890',
    pushEnabled: true,
    style: 'persona',
    quietFrom: '',
    quietTo: '',
    autoNotifyMinMinutes: 0,
    staleSeconds: 600,
    offlineAfterSec: 90,
    logProactive: true,
  }
  const mounted = new Map()
  const api = {
    use: (id) => (id === 'mobile-console'
      ? {
        registerNamespace: (ns, defs) => {
          for (const d of defs) mounted.set(`/${ns}${d.path}`, d)
          return () => mounted.clear()
        },
      }
      : null),
    on: () => () => {},
    onDispose: () => {},
    log: { warn() {} },
    core: {
      http: {
        body: async (req) => req.body || {},
        query: (req) => {
          const u = new URL(req.url || '/', 'http://127.0.0.1')
          return Object.fromEntries(u.searchParams.entries())
        },
        send: (res, status, body) => {
          res.statusCode = status
          res.body = body
          return body
        },
      },
    },
  }
  const store = createAgyStore({ dataDir: dir, now: () => nowTs })
  store.setSnapshot({
    workstationId: 'win-main',
    lastHeartbeatAt: nowTs - 10_000,
    sessions: [
      { id: 's-run', title: '运行中', projectName: 'RimBot', state: 'running', group: 'active', model: 'Neon', stepCount: 3, startedAt: nowTs - 20_000, updatedAt: nowTs, durationSec: 20, pendingTaskCount: 0, runningSubagentCount: 0, wait: null, lastSummary: '进行中' },
      { id: 's-cw', title: '等实验', projectName: 'CM2', state: 'chat_wait', group: 'waiting', model: 'Flash', stepCount: 9, startedAt: nowTs - 50_000, updatedAt: nowTs - 5000, durationSec: 50, pendingTaskCount: 1, runningSubagentCount: 0, wait: { kind: 'chat_wait', label: '等待前置', targetId: 's-run', targetTitle: '运行中' }, lastSummary: '挂起中' },
    ],
  })
  store.appendEvent({ eventId: 'e1', conversationId: 's-cw', title: '等实验', projectName: 'CM2', eventType: 'completed', delivered: true, deliveryStatus: 'sent', style: 'persona', createdAt: nowTs - 1000 })

  const appRoutes = mountAgyAppRoutes(api, {
    settings: () => st,
    config: () => ({ ownerQQ: '99999999' }),
    store,
    patchSettings: (patch) => { st = { ...st, ...patch } },
    now: () => nowTs,
  })

  const call = async (path, { body, url } = {}) => {
    const def = mounted.get(path)
    const res = { statusCode: 200, body: undefined }
    const ret = await def.handler({ url: url || path, body }, res)
    return { status: res.statusCode, body: res.body !== undefined ? res.body : ret }
  }

  return { call, appRoutes, store, getSettings: () => st }
}

test('overview / sessions / events 返回脱敏数据且不含 ingestToken 与原始群号', async (t) => {
  const env = makeEnv(t)
  const ov = await env.call('/agy/overview')
  assert.equal(ov.body.ok, true)
  assert.equal(ov.body.workstationOnline, true)
  assert.equal(ov.body.counts.running, 1)
  assert.equal(ov.body.counts.chatWait, 1)
  assert.equal(ov.body.settings.targetKind, 'group')
  assert.equal(ov.body.settings.targetLabel, '群 7890')
  const rawJson = JSON.stringify(ov.body)
  assert.equal(rawJson.includes('SUPER_SECRET_INGEST'), false)
  assert.equal(rawJson.includes('1234567890'), false)

  const summary = await env.appRoutes.getMobileSummary()
  assert.equal(summary.workstationOnline, true)
  assert.equal(summary.runningCount, 1)
  assert.equal(summary.chatWaitCount, 1)
  assert.ok(summary.headline.includes('chat_wait'))

  const waitList = await env.call('/agy/sessions', { url: '/agy/sessions?group=waiting' })
  assert.equal(waitList.body.items.length, 1)
  assert.equal(waitList.body.items[0].id, 's-cw')

  const badGroup = await env.call('/agy/sessions', { url: '/agy/sessions?group=invalid' })
  assert.equal(badGroup.status, 400)

  const evs = await env.call('/agy/events', { url: '/agy/events?limit=10' })
  assert.equal(evs.body.items.length, 1)
  assert.equal(evs.body.latestSeq, 1)
})

test('watch 支持未知会话 404、requestId 幂等与改参 400', async (t) => {
  const env = makeEnv(t)
  const miss = await env.call('/agy/watch', { body: { conversationId: 'no-such', watched: true } })
  assert.equal(miss.status, 404)

  const ok1 = await env.call('/agy/watch', { body: { conversationId: 's-run', watched: true, mode: 'once', requestId: 'req-1' } })
  assert.equal(ok1.status, 200)
  assert.equal(ok1.body.watched, true)

  const replay = await env.call('/agy/watch', { body: { conversationId: 's-run', watched: true, mode: 'once', requestId: 'req-1' } })
  assert.equal(replay.status, 200)
  assert.equal(replay.body.watched, true)

  const mutate = await env.call('/agy/watch', { body: { conversationId: 's-run', watched: false, mode: 'once', requestId: 'req-1' } })
  assert.equal(mutate.status, 400)
})

test('settings 校验字段白名单与 rev 乐观锁，严禁修改 ingestToken/target', async (t) => {
  const env = makeEnv(t)
  const forbidden = await env.call('/agy/settings', { body: { ingestToken: 'hacked' } })
  assert.equal(forbidden.status, 400)
  const forbiddenTarget = await env.call('/agy/settings', { body: { target: 'private:1' } })
  assert.equal(forbiddenTarget.status, 400)

  const ov = await env.call('/agy/overview')
  const stale = await env.call('/agy/settings', { body: { rev: 'sha1:0000000000000000', style: 'direct' } })
  assert.equal(stale.status, 409)

  const ok = await env.call('/agy/settings', { body: { rev: ov.body.rev, style: 'direct', pushEnabled: false, quietFrom: '01:00', quietTo: '08:00' } })
  assert.equal(ok.status, 200)
  assert.equal(ok.body.settings.style, 'direct')
  assert.equal(ok.body.settings.pushEnabled, false)
  assert.equal(env.getSettings().ingestToken, 'SUPER_SECRET_INGEST')
})
