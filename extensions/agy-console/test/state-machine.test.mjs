// 状态机、脱敏、离线判别、统计与跃迁防抖单测。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  computeCounts,
  computePollHintSec,
  evaluateSnapshot,
  isWorkstationOnline,
  normalizeSession,
  sanitizeText,
} from '../lib/state-machine.mjs'

test('sanitizeText 剥离代码块、凭据、URL 参数与绝对路径', () => {
  const raw = '完成啦 ```js\nconsole.log(1)\n``` Authorization: Bearer secret123 https://x.test/a?token=abc D:\\Nakk\\secret\\file.txt /home/user/.env'
  const out = sanitizeText(raw, 200)
  assert.equal(out.includes('console.log'), false)
  assert.equal(out.includes('secret123'), false)
  assert.equal(out.includes('token=abc'), false)
  assert.equal(out.includes('D:\\Nakk'), false)
  assert.equal(out.includes('/home/user'), false)
  assert.ok(out.includes('Bearer ***'))
  assert.ok(out.includes('token=***'))
})

test('normalizeSession 与 computeCounts 正确区分 10 态分组与等待详情', () => {
  const now = 1_700_000_000_000
  const s1 = normalizeSession({
    id: 'cid-run',
    title: '主任务',
    projectName: 'RimBot',
    state: 'running',
    startedAt: now - 30_000,
    updatedAt: now,
  }, now)
  const s2 = normalizeSession({
    id: 'cid-wait',
    title: '等待任务',
    state: 'chat_wait',
    wait: { kind: 'chat_wait', label: '等待前置', targetId: 'cid-run', targetTitle: '主任务' },
    pendingTaskCount: 1,
    updatedAt: now,
  }, now)
  const s3 = normalizeSession({ id: 'cid-exp', title: '实验', state: 'waiting_exp', updatedAt: now }, now)
  const s4 = normalizeSession({ id: 'cid-user', title: '待拍板', state: 'waiting_user', updatedAt: now }, now)
  const s5 = normalizeSession({ id: 'cid-idle', title: '已结束', state: 'idle', updatedAt: now }, now)

  assert.equal(s1.group, 'active')
  assert.equal(s1.durationSec, 30)
  assert.equal(s2.group, 'waiting')
  assert.equal(s2.wait.targetId, 'cid-run')
  assert.equal(s3.group, 'waiting')
  assert.equal(s4.group, 'attention')
  assert.equal(s5.group, 'done')

  const counts = computeCounts([s1, s2, s3, s4, s5], [{ conversationId: 'cid-wait', status: 'watching' }])
  assert.deepEqual(counts, {
    running: 1,
    waiting: 2,
    chatWait: 1,
    attention: 1,
    watched: 1,
    idle: 1,
  })
})

test('isWorkstationOnline 与 computePollHintSec 语义正确', () => {
  const now = 100_000
  assert.equal(isWorkstationOnline({ lastHeartbeatAt: 0 }, { offlineAfterSec: 90 }, now), false)
  assert.equal(isWorkstationOnline({ lastHeartbeatAt: now - 89_000 }, { offlineAfterSec: 90 }, now), true)
  assert.equal(isWorkstationOnline({ lastHeartbeatAt: now - 91_000 }, { offlineAfterSec: 90 }, now), false)

  assert.equal(computePollHintSec([], { pollNormalSec: 15, pollWatchedSec: 5 }), 15)
  assert.equal(computePollHintSec([{ conversationId: 'a', status: 'triggered' }], { pollNormalSec: 15, pollWatchedSec: 5 }), 15)
  assert.equal(computePollHintSec([{ conversationId: 'a', status: 'watching' }], { pollNormalSec: 15, pollWatchedSec: 5 }), 5)
})

test('evaluateSnapshot：once 盯守经防抖后触发 completed，期间回到 running 会取消防抖', () => {
  const base = { id: 'c1', title: '任务A', projectName: 'P', durationSec: 120, updatedAt: 1000 }
  const watch = [{ conversationId: 'c1', mode: 'once', status: 'watching' }]
  const st = { idleDebounceSec: 10, autoNotifyMinMinutes: 0 }

  // t=1000 首次进入 idle -> 仅记录 pendingIdle
  const r1 = evaluateSnapshot({
    prevSessions: [{ ...base, state: 'running' }],
    nextSessions: [{ ...base, state: 'idle', updatedAt: 1000 }],
    watchlist: watch,
    pendingIdle: {},
    notifiedStates: {},
    settings: st,
    now: 1000,
  })
  assert.equal(r1.events.length, 0)
  assert.ok(r1.pendingIdle.c1)

  // t=5000 回到 running -> 清除 pendingIdle，不误报
  const rAbort = evaluateSnapshot({
    prevSessions: [{ ...base, state: 'idle' }],
    nextSessions: [{ ...base, state: 'running', updatedAt: 5000 }],
    watchlist: watch,
    pendingIdle: r1.pendingIdle,
    notifiedStates: r1.notifiedStates,
    settings: st,
    now: 5000,
  })
  assert.equal(rAbort.events.length, 0)
  assert.equal(rAbort.pendingIdle.c1, undefined)

  // 重新进入 idle 并持续超过 10s 防抖窗口 -> 触发 completed 并归档 once 盯守
  const r2 = evaluateSnapshot({
    prevSessions: [{ ...base, state: 'chat_wait' }],
    nextSessions: [{ ...base, state: 'idle', updatedAt: 10_000 }],
    watchlist: watch,
    pendingIdle: {},
    notifiedStates: {},
    settings: st,
    now: 10_000,
  })
  const r3 = evaluateSnapshot({
    prevSessions: [{ ...base, state: 'idle', updatedAt: 10_000 }],
    nextSessions: [{ ...base, state: 'idle', updatedAt: 10_000 }],
    watchlist: watch,
    pendingIdle: r2.pendingIdle,
    notifiedStates: r2.notifiedStates,
    settings: st,
    now: 21_000,
  })
  assert.equal(r3.events.length, 1)
  assert.equal(r3.events[0].eventType, 'completed')
  assert.deepEqual(r3.triggeredWatchIds, ['c1'])
})

test('evaluateSnapshot：waiting_user / stale 同停滞段不重复提醒，且不消费 once 盯守', () => {
  const base = { id: 'c2', title: '任务B', projectName: 'P', durationSec: 300 }
  const watch = [{ conversationId: 'c2', mode: 'once', status: 'watching' }]

  const r1 = evaluateSnapshot({
    prevSessions: [{ ...base, state: 'running', updatedAt: 1000 }],
    nextSessions: [{ ...base, state: 'waiting_user', updatedAt: 2000 }],
    watchlist: watch,
    pendingIdle: {},
    notifiedStates: {},
    settings: { idleDebounceSec: 10 },
    now: 2000,
  })
  assert.equal(r1.events.length, 1)
  assert.equal(r1.events[0].eventType, 'waiting_user')
  assert.deepEqual(r1.triggeredWatchIds, [])

  const r2 = evaluateSnapshot({
    prevSessions: [{ ...base, state: 'waiting_user', updatedAt: 2000 }],
    nextSessions: [{ ...base, state: 'waiting_user', updatedAt: 3000 }],
    watchlist: watch,
    pendingIdle: r1.pendingIdle,
    notifiedStates: r1.notifiedStates,
    settings: { idleDebounceSec: 10 },
    now: 3000,
  })
  assert.equal(r2.events.length, 0)

  const r3 = evaluateSnapshot({
    prevSessions: [{ ...base, state: 'running', updatedAt: 4000 }],
    nextSessions: [{ ...base, state: 'stale', updatedAt: 5000 }],
    watchlist: watch,
    pendingIdle: {},
    notifiedStates: {},
    settings: { idleDebounceSec: 10 },
    now: 5000,
  })
  assert.equal(r3.events.length, 1)
  assert.equal(r3.events[0].eventType, 'stale')
  assert.deepEqual(r3.triggeredWatchIds, [])
})
