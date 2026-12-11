// OAS App 宿主适配数据层的纯函数测试（src/features/oas-app.js）。
// 锁死：设置默认值/哈希、目标脱敏、alerts 正序/倒序/gap/静音过滤、
// actions 游标、统计口径（runs.csv 优先，缺省不拿 0 冒充）。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  appSettingsOf, applyBlacklist, computeStats, countsOf, dayOf, listActions, listAlerts,
  modeOf, normalizeAction, parseRunsCsv, readRuns, revOf, seqOfAlerts, settingsOf, targetView,
} from '../extensions/oas-notify/lib/app-data.mjs'

const NOW = new Date(2026, 11, 6, 12, 0, 0).getTime()
const at = (hour, min = 0) => new Date(2026, 11, 6, hour, min, 0).getTime()

function alert(seq, extra = {}) {
  return {
    id: 'a' + seq, seq, at: at(10) + seq * 1000, kind: 'error', instance: '御魂1',
    task: 'Orochi', title: 't', content: 'c', status: 'queued', appVisible: true, ...extra,
  }
}

test('settingsOf：缺省 on/qq，非法值回退；通知口吻 mode 不被覆盖', () => {
  const s = settingsOf({})
  assert.equal(s.mainMode, 'on')
  assert.equal(s.routeMode, 'qq')
  assert.equal(s.mode, 'direct')
  assert.equal(settingsOf({ mainMode: 'bogus' }).mainMode, 'on')
  assert.equal(settingsOf({ routeMode: 'bogus' }).routeMode, 'qq')
  assert.equal(modeOf({ mainMode: 'paused' }), 'paused')
})

test('revOf：只受 App 可写键影响，结果稳定且带 sha1 前缀', () => {
  const a = revOf({ mainMode: 'on', routeMode: 'qq' })
  const b = revOf({ mainMode: 'on', routeMode: 'qq', mode: 'persona', dedupeSec: 999 })
  assert.match(a, /^sha1:[0-9a-f]{16}$/)
  assert.equal(a, b, '面板改通知口吻/去重窗口不影响 App 的 rev')
  assert.notEqual(a, revOf({ mainMode: 'paused', routeMode: 'qq' }))
  assert.notEqual(a, revOf({ mainMode: 'on', routeMode: 'split' }))
})

test('targetView：只回 kind + label，不回完整群号/QQ 号', () => {
  assert.deepEqual(targetView('group:123456789'), { kind: 'group', label: '群 6789' })
  assert.deepEqual(targetView('private:123456789'), { kind: 'private', label: '私聊' })
  assert.deepEqual(targetView('', '123456789'), { kind: 'private', label: '主人私聊' })
  assert.equal(targetView('', ''), undefined)
  const s = appSettingsOf({ target: 'group:123456789' }, '1')
  assert.equal(s.target.label, '群 6789')
  assert.equal(s.notifyMode, 'direct')
  assert.equal(s.mode, undefined, 'settings 不再复用顶层 mode 的名字')
  assert.equal(JSON.stringify(s).includes('123456789'), false, '设置里不能出现完整群号')
})

test('listAlerts：after 正序、before 倒序、limit 生效、gap 只在游标过旧时出现', () => {
  const rows = [alert(3), alert(1), alert(2)]
  const inc = listAlerts(rows, { after: 1, limit: 10 })
  assert.deepEqual(inc.items.map((x) => x.seq), [2, 3])
  assert.equal(inc.nextAfter, 3)
  assert.equal(inc.hasMore, false)
  assert.equal(inc.gap, false)

  const older = listAlerts(rows, { after: 0, limit: 2 })
  assert.deepEqual(older.items.map((x) => x.seq), [1, 2])
  assert.equal(older.hasMore, true)

  const page = listAlerts(rows, { limit: 2 })
  assert.deepEqual(page.items.map((x) => x.seq), [3, 2], '首屏最新在前')
  assert.equal(page.nextBefore, 2)
  assert.equal(page.hasMore, true)

  // after 早于 oldest → 中间被清理过
  const gap = listAlerts([alert(5), alert(6)], { after: 2, limit: 10 })
  assert.equal(gap.gap, true)
})

test('listAlerts：kind/instance 过滤，muted 默认不返回、includeMuted 才带', () => {
  const rows = [
    alert(1, { kind: 'fatal' }),
    alert(2, { kind: 'info' }),
    alert(3, { kind: 'error', status: 'muted' }),
    alert(4, { kind: 'error', instance: '御魂2' }),
  ]
  assert.deepEqual(listAlerts(rows, { kind: 'fatal,info' }).items.map((x) => x.seq), [2, 1])
  assert.deepEqual(listAlerts(rows, { instance: '御魂2' }).items.map((x) => x.seq), [4])
  assert.deepEqual(listAlerts(rows, {}).items.map((x) => x.seq), [4, 2, 1])
  assert.deepEqual(listAlerts(rows, { includeMuted: true }).items.map((x) => x.seq), [4, 3, 2, 1])
  const inc = listAlerts(rows, { after: 2 })
  assert.deepEqual(inc.items.map((x) => x.seq), [4], '静音的 3 不出现在列表里')
  assert.equal(inc.nextAfter, 4, '但游标要越过 3')
})

test('applyBlacklist：命中覆盖 status、保留 deliveryStatus，未命中原样；读时合并后能过滤', () => {
  const rows = [
    alert(1, { sig: 's1', status: 'queued' }),
    alert(2, { sig: 's2', kind: 'fatal', instance: '御魂2', status: 'push-off' }),
    alert(3, { sig: 's3', status: 'deduped' }),
  ]
  const merged = applyBlacklist(rows, [
    { id: 'bl1', scope: 'exact', sig: 's1' },
    { id: 'bl2', scope: 'all', instance: '御魂2', kind: 'fatal' },
  ])
  assert.equal(merged[0].status, 'muted')
  assert.equal(merged[0].deliveryStatus, 'queued')
  assert.equal(merged[1].status, 'muted')
  assert.equal(merged[1].deliveryStatus, 'push-off')
  assert.equal(merged[2].status, 'deduped')
  assert.equal(merged[2].deliveryStatus, undefined, '没命中的行不凭空加字段')

  assert.deepEqual(listAlerts(merged, {}).items.map((x) => x.seq), [3], '默认列表不返回静音行')
  const inc = listAlerts(merged, { includeMuted: true })
  assert.equal(inc.items.find((x) => x.seq === 1).status, 'muted')
  assert.equal(inc.items.find((x) => x.seq === 1).deliveryStatus, 'queued', '归一化后仍保留原始投递状态')
})

test('applyBlacklist：空黑名单不改变行，sig 为空不误命中', () => {
  const rows = [alert(1, { sig: '' }), alert(2, { sig: 's2' })]
  assert.equal(applyBlacklist(rows, []), rows)
  const out = applyBlacklist(rows, [{ id: 'bl1', scope: 'exact', sig: '' }])
  assert.equal(out[0].status, 'queued')
  assert.equal(out[1].status, 'queued')
})

test('listAlerts：老数据没有 seq 时从 id 数字推', () => {
  const out = listAlerts([{ id: 'a12', at: at(9), kind: 'info' }, { id: 'a13', at: at(10), kind: 'info' }], {})
  assert.deepEqual(out.items.map((x) => x.seq), [13, 12])
  assert.deepEqual(seqOfAlerts([{ id: 'a12' }, { id: 'a13' }]), { latest: 13, oldest: 12, lastAlertAt: 0 })
})

test('listActions：一行一个 seq，after/before 游标与 source 缺省 qq', () => {
  const rows = [
    { id: 'c1', at: 1, action: 'start', instance: 'A', ok: true },
    { id: 'c2', at: 2, action: 'stop', instance: 'A', ok: false, source: 'app', requestId: 'r1' },
    { id: 'c3', at: 3, action: 'restart', instance: 'B', ok: true },
  ]
  const inc = listActions(rows, { after: 1 })
  assert.deepEqual(inc.items.map((x) => x.seq), [2, 3])
  assert.equal(inc.items[0].source, 'app')
  assert.equal(inc.items[0].requestId, 'r1')
  assert.equal(inc.items[1].source, 'qq', '老记录缺省 qq')
  const page = listActions(rows, { limit: 2 })
  assert.deepEqual(page.items.map((x) => x.seq), [3, 2])
  assert.equal(page.hasMore, true)
  const global = normalizeAction({ id: 'c9', at: 9, action: 'backend-status', ok: true })
  assert.equal('instance' in global, false, '全局动作不带 instance 键，而不是空串')
})

test('countsOf：今日计数 + 24 小时未读；不依赖 latest-lastSeen', () => {
  const alerts = [
    alert(1, { at: NOW - 1000 }),
    alert(2, { at: NOW - 2000, kind: 'fatal' }),
    alert(3, { at: NOW - 30 * 3600_000, kind: 'error' }),
    alert(4, { at: NOW - 1000, appVisible: false }),
  ]
  const actions = [{ id: 'c1', at: NOW, action: 'start' }, { id: 'c2', at: NOW - 2 * 86400_000, action: 'stop' }]
  const c = countsOf(alerts, actions, NOW)
  assert.equal(c.alertsToday, 3)
  assert.equal(c.errorsToday, 3, '今天 3 条 fatal/error（含 appVisible:false）')
  assert.equal(c.actionsToday, 1)
  assert.equal(c.unread, 2, '24 小时内 App 可见的 2 条；更早的/不可见的不算')
})

test('parseRunsCsv：表头归一、字段转数字、坏行跳过', () => {
  const rows = parseRunsCsv([
    'date,config,task,status,start,end,duration_sec,battles_win,battle_lose,battle_start,fatal_errors',
    '2026-12-06,御魂1,Exploration,成功,19:00:00,19:40:00,2400,19,1,20,0',
    'bad,row',
  ].join('\n'))
  assert.equal(rows.length, 1)
  assert.equal(rows[0].config, '御魂1')
  assert.equal(rows[0].durationSec, 2400)
  assert.deepEqual(rows[0].battles, { started: 20, won: 19, lost: 1 })
})

test('readRuns：没有 oasDir / 没有 runs.csv 时返回空，不抛', () => {
  assert.deepEqual(readRuns(''), { rows: [], updatedAt: 0 })
  const dir = mkdtempSync(join(tmpdir(), 'oas-runs-empty-'))
  assert.deepEqual(readRuns(dir), { rows: [], updatedAt: 0 })
})

test('computeStats：runs.csv 优先，today 叠加当前 live；summary 不给明细', () => {
  const runs = parseRunsCsv([
    'date,config,task,status,start,end,duration_sec,battles_win,battle_lose,battle_start,fatal_errors',
    '2026-12-06,御魂1,Exploration,成功,19:00:00,19:40:00,2400,19,1,20,0',
    '2026-12-05,御魂2,RealmRaid,成功,20:00:00,20:10:00,600,5,0,5,0',
  ].join('\n'))
  const alerts = [alert(1, { at: NOW - 1000, kind: 'fatal', instance: '御魂1' })]
  const actions = [{ id: 'c1', at: NOW - 500, action: 'start', instance: '御魂1' }]
  const live = { instances: [{ name: '御魂1', state: 'running', elapsedSec: 120, progress: { battles: { started: 2, won: 2, lost: 0 } } }] }
  const s = computeStats({ alerts, actions, runs, runsUpdatedAt: NOW - 3600_000, days: 7, now: NOW, live })
  assert.equal(s.meta.generatedAt, NOW - 3600_000)
  assert.equal(s.today.runtimeSec, 2520, '已完成 2400 + 当前 120')
  assert.equal(s.today.runs, 1)
  assert.deepEqual(s.today.battles, { started: 22, won: 21, lost: 1 })
  assert.equal(s.today.alerts.total, 1)
  assert.equal(s.today.actions.start, 1)
  assert.equal(s.days.length, 7)
  assert.equal(s.days.at(-2).runs, 1, '昨天来自 runs.csv')
  assert.equal(s.today.instances, undefined, 'summary 不给实例明细')
  assert.equal(s.lastRuns, undefined, 'summary 不给最近运行')
  assert.equal(s.rewards.available, false)
  assert.equal(s.sources.runs, 'nakk/stats/runs.csv')
  assert.equal(s.sources.runsUpdatedAt, NOW - 3600_000)
})

test('computeStats：没有 runs.csv 时退化为 live + actions，不拿 0 冒充', () => {
  const live = { instances: [{ name: '御魂1', state: 'running', elapsedSec: 300, progress: { battles: { started: 4, won: 3, lost: 1 } } }] }
  const actions = [{ id: 'c1', at: NOW - 500, action: 'start', instance: '御魂1' }]
  const s = computeStats({ actions, live, days: 7, now: NOW })
  assert.equal(s.today.runtimeSec, 300)
  assert.equal(s.today.runs, 1, '没有 runs.csv 时用当天 start 次数')
  assert.deepEqual(s.today.battles, { started: 4, won: 3, lost: 1 })
  assert.equal(s.sources.runs, '')
})

test('computeStats：detail=all 时给 today.instances / tasks / lastRuns', () => {
  const runs = parseRunsCsv([
    'date,config,task,status,start,end,duration_sec,battles_win,battle_lose,battle_start,fatal_errors',
    '2026-12-06,御魂1,Exploration,成功,19:00:00,19:40:00,2400,19,1,20,0',
    '2026-12-06,御魂1,RealmRaid,成功,20:00:00,20:10:00,600,5,0,5,0',
  ].join('\n'))
  const s = computeStats({ runs, days: 7, detail: 'all', runsLimit: 5, now: NOW })
  assert.equal(s.today.instances.length, 1)
  assert.equal(s.today.instances[0].name, '御魂1')
  assert.equal(s.today.instances[0].runs, 2)
  assert.equal(s.today.instances[0].tasks.length, 2)
  assert.equal(s.today.tasks.length, 2)
  assert.equal(s.lastRuns.length, 2)
  assert.equal(s.lastRuns[0].task, 'RealmRaid', '最近的在最前')
})

test('dayOf：按服务端本地日算', () => {
  assert.equal(dayOf(at(0)), '2026-12-06')
  assert.equal(dayOf(new Date(2026, 0, 1, 23, 59).getTime()), '2026-01-01')
})
