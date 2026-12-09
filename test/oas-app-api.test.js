// 手机 App 的 OAS 联动接口（/open/app/oas/*）。
//
// 宿主适配不重复实现业务：读扩展落盘的 alerts.jsonl / actions.jsonl / state.json，
// 控制与实时状态转给 oas-notify 扩展。这里用最小 stub 模块锁死路由、鉴权、游标、
// 设置 rev 冲突、控制 needConfirm/幂等/部分失败、静音透传和 moduleOff。

import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createFakeDsh } from './helpers/fake-dsh.js'

const OWNER = '10000001'
const BOT = '20000002'
let fake, api, dataDir, token

const auth = () => ({ authorization: 'Bearer ' + token })
const jsonAuth = () => ({ 'content-type': 'application/json', ...auth() })
const oasData = () => join(dataDir, 'modules-data', 'oas-notify')

function writeJsonl(file, rows) {
  writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n')
}

before(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'aurabot-oas-app-'))
  process.env.AURABOT_DATA_DIR = dataDir
  process.env.AURABOT_WORKSPACE = join(dataDir, 'ws')
  mkdirSync(join(dataDir, 'ws'), { recursive: true })
  writeFileSync(join(dataDir, 'config.json'), JSON.stringify({
    enabled: true, dryRun: true, setupDone: true,
    botQQ: BOT, ownerQQ: OWNER, ownerName: '主人',
    allow: { private: [OWNER], groups: [] },
    snowluma: { autoStart: false, autoAttach: false, dir: join(dataDir, 'no-snowluma') },
    voice: { engine: 'windows', autoChance: 0 },
    stickers: { autoChance: 0 },
    ext: { 'oas-notify': { mainMode: 'on', routeMode: 'qq', target: 'group:123456789', dedupeSec: 120, watchSec: 60 } },
  }))

  // 最小 stub：只实现宿主会调用的导出，记录 controlAction 的入参。
  const modDir = join(dataDir, 'modules', 'oas-notify')
  mkdirSync(modDir, { recursive: true })
  writeFileSync(join(modDir, 'index.mjs'), `
const calls = []
export default {
  id: 'oas-notify',
  name: 'OAS 联动',
  version: '0.2.0',
  setup() {
    const catalog = [
      { id: 'start', label: '启动', group: 'instance', risk: 'medium', confirm: 'optional', params: { instances: 'required' }, enabled: true },
      { id: 'stop', label: '停止', group: 'instance', risk: 'high', confirm: 'required', params: { instances: 'required' }, enabled: true },
      { id: 'oas-run', label: '执行脚本', group: 'console', risk: 'extreme', confirm: 'required', params: { script: 'required', args: 'optional' }, enabled: true },
      { id: 'backend-status', label: '环境状态', group: 'backend', risk: 'low', confirm: 'none', params: {}, enabled: true },
    ]
    return {
      catalog: () => structuredClone(catalog),
      configList: async () => ['御魂1', '御魂2'],
      status: async () => ({
        ok: true,
        statusVersion: 2,
        backend: { running: true, version: '0.4.2', startedAt: Date.now() - 3600e3 },
        instances: [{
          name: '御魂1', state: 'running', stateCode: 1, runningTask: 'Exploration',
          startedAt: Date.now() - 120e3, elapsedSec: 120,
          taskStartedAt: Date.now() - 120e3, taskElapsedSec: 120,
          instanceStartedAt: Date.now() - 7200e3, instanceElapsedSec: 7200,
          nextRun: '2026-12-08 22:00:00',
          schedule: {
            running: { name: 'Exploration', next_run: null },
            pending: [{ name: 'Restart', next_run: '2026-12-08 22:00:00' }],
            waiting: [],
          },
          lastError: { kind: 'error', task: 'Orochi', message: '卡住' },
          progress: { task: 'Exploration', kind: 'battle', done: 4, limit: 30, battles: { started: 4, won: 3, lost: 1 } },
        }],
      }),
      controlAction: async (action, params, meta) => {
        calls.push({ action, params, meta })
        if (action === 'backend-status') {
          return { ok: true, action, results: [{ instance: '', ok: true, message: '已获取后端状态', before: '' }], audit: { seq: 9, id: 'c9' } }
        }
        const list = Array.isArray(params.instances) && params.instances.length ? params.instances : ['']
        const results = list.map((name, i) => ({ instance: name, ok: !(action === 'stop' && i > 0), message: action === 'stop' && i > 0 ? '后端忙' : '已提交', before: 'running' }))
        const allOk = results.every((r) => r.ok)
        return { ok: allOk, action, results, audit: { seq: 9, id: 'c9' }, ...(allOk ? {} : { message: '有一部分没成' }), ...(action === 'oas-run' ? { stdout: '摘要', stderr: '' } : {}) }
      },
      muteAlert: async (body) => ({ ok: true, item: { id: 'bl1', scope: body.scope || 'exact' }, message: '已静音' }),
      unmuteAlert: async (body) => (body.id === 'bl1' ? { ok: true, id: 'bl1', message: '已取消静音' } : { ok: false, code: 404, message: '这条不在黑名单里' }),
    }
  },
}
`)

  const now = Date.now()
  const alerts = [
    { id: 'a1', at: now - 3 * 3600e3, kind: 'fatal', instance: '御魂1', task: 'Orochi', title: 't1', content: 'c1', status: 'queued' },
    { id: 'a2', at: now - 2 * 3600e3, kind: 'info', instance: '御魂1', task: 'Test', title: 't2', content: 'c2', status: 'deduped' },
    { id: 'a3', at: now - 3600e3, kind: 'error', instance: '御魂2', task: 'Awake', title: 't3', content: 'c3', status: 'muted' },
  ]
  const actions = [
    { id: 'c1', at: now - 7200e3, action: 'start', instance: '御魂1', before: 'inactive', ok: true, message: '启动完成', source: 'qq' },
    { id: 'c2', at: now - 3600e3, action: 'stop', instance: '御魂1', before: 'running', ok: false, message: '后端忙', source: 'app', requestId: 'r1' },
  ]
  mkdirSync(oasData(), { recursive: true })
  writeJsonl(join(oasData(), 'alerts.jsonl'), alerts)
  writeJsonl(join(oasData(), 'actions.jsonl'), actions)
  writeFileSync(join(oasData(), 'state.json'), JSON.stringify({ seq: 3, actSeq: 2 }))

  fake = createFakeDsh({ brain: async () => '嗯' })
  fake.ctx.webServer.port = 5099
  const host = await import('../src/host.js')
  api = host.apply(fake.ctx)
  await api.ready.catch(() => {})
  api.setConfig({ ...api.getConfig(), bridge: { ...api.getConfig().bridge, http: true } })
  token = (await fake.call('/bridge/token', null, { host: '127.0.0.1:5099' })).json().token
})

after(async () => {
  try { fake.dispose() } catch (e) {}
})

test('无 Bearer → body.code 401；有 Bearer 才放行', async () => {
  const no = (await fake.call('/open/app/oas/overview', null, {}, '203.0.113.7')).json()
  assert.equal(no.ok, false)
  assert.equal(no.code, 401)
  const yes = (await fake.call('/open/app/oas/overview', null, auth(), '203.0.113.7')).json()
  assert.equal(yes.ok, true)
})

test('overview：主开关/设置/目标脱敏/后端/实例/counts/seq/rev', async () => {
  const r = (await fake.call('/open/app/oas/overview', null, auth(), '203.0.113.7')).json()
  assert.equal(r.ok, true)
  assert.equal(r.moduleOff, false)
  assert.equal(r.mode, 'on')
  assert.equal(r.settings.routeMode, 'qq')
  assert.equal(r.settings.notifyMode, 'direct', 'settings.notifyMode 是通知口吻，不是主开关')
  assert.equal(r.settings.mode, undefined, '顶层 mode 才是 on/paused/off，settings 里不再放同名 mode')
  assert.deepEqual(r.settings.target, { kind: 'group', label: '群 6789' })
  assert.equal(JSON.stringify(r).includes('123456789'), false, '不返回完整群号')
  assert.equal(r.backend.running, true)
  assert.equal(r.instances[0].name, '御魂1')
  assert.equal(r.instances[0].lastError.message, '卡住', 'instances 原样透传，不再把 lastError 归一成人话')
  assert.equal(r.instances[0].elapsedSec, 120)
  assert.equal(r.instances[0].schedule.pending[0].name, 'Restart', 'schedule 不再被裁掉')
  assert.equal(r.instances[0].progress.done, 4)
  assert.equal(r.counts.alertsToday, 3)
  assert.equal(r.counts.errorsToday, 2)
  assert.equal(r.seq.latest, 3)
  assert.equal(r.seq.oldest, 1)
  assert.match(r.rev, /^sha1:/)
})

test('status：原样透传 OAS /home/status（含 statusVersion/schedule/progress）', async () => {
  const r = (await fake.call('/open/app/oas/status', null, auth(), '203.0.113.7')).json()
  assert.equal(r.ok, true)
  assert.equal(r.statusVersion, 2)
  assert.equal(r.instances[0].schedule.pending[0].name, 'Restart')
  assert.equal(r.instances[0].instanceElapsedSec, 7200)
  assert.equal(r.instances[0].progress.kind, 'battle')
  assert.equal(r.instances[0].progress.done, 4)
  assert.equal(r.instances[0].progress.limit, 30)
  assert.equal(r.instances[0].progress.battles.won, 3)
})

test('alerts：首屏倒序、after 正序、gap、muted 默认过滤', async () => {
  const first = (await fake.call('/open/app/oas/alerts?limit=2', null, auth(), '203.0.113.7')).json()
  assert.deepEqual(first.items.map((x) => x.seq), [2, 1], 'muted 默认不返回')
  assert.equal(first.hasMore, false)
  assert.equal(first.gap, false)

  const inc = (await fake.call('/open/app/oas/alerts?after=1&limit=10', null, auth(), '203.0.113.7')).json()
  assert.deepEqual(inc.items.map((x) => x.seq), [2])
  assert.equal(inc.nextAfter, 3, '游标越过被静音的 3，避免每 5 秒重复拉')

  const withMuted = (await fake.call('/open/app/oas/alerts?includeMuted=true&after=1&limit=10', null, auth(), '203.0.113.7')).json()
  assert.deepEqual(withMuted.items.map((x) => x.seq), [2, 3])
  assert.equal(withMuted.items[1].status, 'muted')

  const gap = (await fake.call('/open/app/oas/alerts?after=0&limit=10', null, auth(), '203.0.113.7')).json()
  assert.equal(gap.gap, false, 'after=0 不算缺口')
})

test('stats：summary 给聚合，不给实例明细；generatedAt 存在', async () => {
  const r = (await fake.call('/open/app/oas/stats?days=7&detail=summary', null, auth(), '203.0.113.7')).json()
  assert.equal(r.ok, true)
  assert.equal(typeof r.meta.generatedAt, 'number')
  assert.equal(r.meta.days, 7)
  assert.equal(r.days.length, 7)
  assert.equal(r.today.alerts.total, 3)
  assert.equal(r.today.instances, undefined)
  assert.equal(r.rewards.available, false)
  assert.equal(r.live.instances.length, 1)
})

test('settings：写白名单键、rev 冲突 409、非法值 400', async () => {
  const before = (await fake.call('/open/app/oas/overview', null, auth(), '203.0.113.7')).json()
  const ok = (await fake.call('/open/app/oas/settings', { mode: 'paused', routeMode: 'split', rev: before.rev }, jsonAuth(), '203.0.113.7')).json()
  assert.equal(ok.ok, true)
  assert.equal(ok.mode, 'paused')
  assert.equal(ok.settings.routeMode, 'split')
  assert.deepEqual(ok.changed.sort(), ['mode', 'routeMode'])
  assert.equal(api.getConfig().ext['oas-notify'].mainMode, 'paused')
  assert.equal(api.getConfig().ext['oas-notify'].routeMode, 'split')

  const stale = (await fake.call('/open/app/oas/settings', { mode: 'on', rev: before.rev }, jsonAuth(), '203.0.113.7')).json()
  assert.equal(stale.ok, false)
  assert.equal(stale.code, 409)
  assert.equal(stale.settings.routeMode, 'split', '409 回当前完整设置')
  assert.match(stale.rev, /^sha1:/)

  const bad = (await fake.call('/open/app/oas/settings', { mode: 'sleep' }, jsonAuth(), '203.0.113.7')).json()
  assert.equal(bad.ok, false)
  assert.equal(bad.code, 400)

  // 回到正常，后面的控制测试不受 paused 影响
  await fake.call('/open/app/oas/settings', { mode: 'on' }, jsonAuth(), '203.0.113.7')
})

test('catalog：直接透传扩展的 20 项（stub 这里 4 项）', async () => {
  const r = (await fake.call('/open/app/oas/control/catalog', null, auth(), '203.0.113.7')).json()
  assert.equal(r.ok, true)
  assert.deepEqual(r.actions.map((x) => x.id), ['start', 'stop', 'oas-run', 'backend-status'])
  assert.equal(r.actions[1].risk, 'high')
})

test('control：非 low 先 needConfirm，带 token 再提交；requestId 幂等', async () => {
  const first = (await fake.call('/open/app/oas/control', {
    action: 'stop', params: { instances: ['御魂1'] }, requestId: 'req-1',
  }, jsonAuth(), '203.0.113.7')).json()
  assert.equal(first.ok, true)
  assert.equal(first.needConfirm, true)
  assert.match(first.token, /^\d{6}$/)

  const done = (await fake.call('/open/app/oas/control', {
    action: 'stop', params: { instances: ['御魂1'] }, requestId: 'req-1', confirm: first.token,
  }, jsonAuth(), '203.0.113.7')).json()
  assert.equal(done.ok, true)
  assert.deepEqual(done.results.map((x) => x.instance), ['御魂1'])

  const again = (await fake.call('/open/app/oas/control', {
    action: 'stop', params: { instances: ['御魂1'] }, requestId: 'req-1', confirm: first.token,
  }, jsonAuth(), '203.0.113.7')).json()
  assert.deepEqual(again, done, '同 requestId 60 秒内返回第一次结果')
})

test('control：部分失败必须 ok:false + 逐条原因', async () => {
  const first = (await fake.call('/open/app/oas/control', {
    action: 'stop', params: { instances: ['御魂1', '御魂2'] }, requestId: 'req-2',
  }, jsonAuth(), '203.0.113.7')).json()
  const done = (await fake.call('/open/app/oas/control', {
    action: 'stop', params: { instances: ['御魂1', '御魂2'] }, requestId: 'req-2', confirm: first.token,
  }, jsonAuth(), '203.0.113.7')).json()
  assert.equal(done.ok, false)
  assert.equal(done.results.length, 2)
  assert.equal(done.results[0].ok, true)
  assert.equal(done.results[1].ok, false)
  assert.equal(done.results[1].message, '后端忙')
  assert.equal(done.message, '有一部分没成')
})

test('control：实例不存在 → 400 + 现有实例；extreme 要 acknowledgeRisk', async () => {
  const bad = (await fake.call('/open/app/oas/control', {
    action: 'stop', params: { instances: ['不存在'] }, requestId: 'req-3',
  }, jsonAuth(), '203.0.113.7')).json()
  assert.equal(bad.ok, false)
  assert.equal(bad.code, 400)
  assert.deepEqual(bad.instances, ['御魂1', '御魂2'])
  assert.match(bad.message, /没有这些实例/)

  const extreme = (await fake.call('/open/app/oas/control', {
    action: 'oas-run', params: { script: 'nakk/x.py' }, requestId: 'req-4',
  }, jsonAuth(), '203.0.113.7')).json()
  assert.equal(extreme.ok, false)
  assert.equal(extreme.code, 400)
  assert.match(extreme.message, /acknowledgeRisk/)

  const ask = (await fake.call('/open/app/oas/control', {
    action: 'oas-run', params: { script: 'nakk/x.py' }, requestId: 'req-4', acknowledgeRisk: true,
  }, jsonAuth(), '203.0.113.7')).json()
  assert.equal(ask.needConfirm, true)
  const run = (await fake.call('/open/app/oas/control', {
    action: 'oas-run', params: { script: 'nakk/x.py' }, requestId: 'req-4', confirm: ask.token, acknowledgeRisk: true,
  }, jsonAuth(), '203.0.113.7')).json()
  assert.equal(run.ok, true)
  assert.equal(run.stdout, '摘要')
})

test('control：low 风险直接执行，不需要 confirm', async () => {
  const r = (await fake.call('/open/app/oas/control', {
    action: 'backend-status', params: {}, requestId: 'req-5',
  }, jsonAuth(), '203.0.113.7')).json()
  assert.equal(r.ok, true)
  assert.equal(r.needConfirm, undefined)
})

test('mute / unmute：seq 与 id 透传，失败给 code + message', async () => {
  const m = (await fake.call('/open/app/oas/mute', { seq: 1, scope: 'exact' }, jsonAuth(), '203.0.113.7')).json()
  assert.equal(m.ok, true)
  assert.equal(m.item.id, 'bl1')

  const u = (await fake.call('/open/app/oas/unmute', { id: 'bl1' }, jsonAuth(), '203.0.113.7')).json()
  assert.equal(u.ok, true)
  assert.equal(u.message, '已取消静音')

  const miss = (await fake.call('/open/app/oas/unmute', { id: 'nope' }, jsonAuth(), '203.0.113.7')).json()
  assert.equal(miss.ok, false)
  assert.equal(miss.code, 404)
  assert.match(miss.message, /不在黑名单/)
})

test('actions：一行一个 seq，source/requestId 保留', async () => {
  const r = (await fake.call('/open/app/oas/actions?limit=10', null, auth(), '203.0.113.7')).json()
  assert.equal(r.ok, true)
  assert.deepEqual(r.items.map((x) => x.seq), [2, 1])
  assert.equal(r.items[0].source, 'app')
  assert.equal(r.items[0].requestId, 'r1')
  assert.equal(r.items[1].source, 'qq')
  assert.equal(r.seq.latest, 2)
})

test('moduleOff：模块被停用后，overview 仍 200，其余路由带 moduleOff', async () => {
  api.setConfig({ ...api.getConfig(), modules: { ...(api.getConfig().modules || {}), 'oas-notify': { enabled: false } } })
  await new Promise((resolve) => setTimeout(resolve, 60))
  const ov = (await fake.call('/open/app/oas/overview', null, auth(), '203.0.113.7')).json()
  assert.equal(ov.ok, true)
  assert.equal(ov.moduleOff, true)
  assert.deepEqual(ov.instances, [])
  const al = (await fake.call('/open/app/oas/alerts', null, auth(), '203.0.113.7')).json()
  assert.equal(al.ok, false)
  assert.equal(al.moduleOff, true)
})
