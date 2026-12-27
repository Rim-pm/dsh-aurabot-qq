// 核心路由单测：覆盖 info/send、overview/self/memory/expression/platforms/system/logs、persona/use 与 backup/create。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import mod from '../index.mjs'

function makeEnv(t, overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'mc-core-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const extDir = join(dir, 'modules-data', 'mobile-console')
  mkdirSync(extDir, { recursive: true })
  mkdirSync(join(dir, 'backups'), { recursive: true })
  writeFileSync(join(dir, 'backups', 'aurabot-backup-2026-12-12.zip'), 'zip')

  let cfg = {
    enabled: true,
    dryRun: true,
    ownerQQ: '10000001',
    ownerName: '主人',
    gateway: 'onebot',
    persona: { current: 'rim' },
    voice: { engine: 'edge' },
    memory: { passiveGroups: ['555555'] },
    allow: { private: ['10000001'], groups: ['111111', '222222'] },
    group: { moduleOnlyGroups: ['222222'], overrides: { 333333: {} } },
    snowluma: { httpUrl: 'http://127.0.0.1:5099?token=secret123', wsUrl: 'ws://127.0.0.1:3001' },
    heybox: { enabled: true, cookie: 'MUST_NOT_LEAK', intervalHours: 4 },
    profilePerms: { douyinBrowse: 'all', heyboxBrowse: 'owner' },
    bridge: { http: true, token: 'tok' },
    security: { dangerConfirm: true },
    memberFilter: { enabled: true, rules: [] },
    ...(overrides.cfg || {}),
  }

  let busy = Boolean(overrides.busy)
  const routes = new Map()
  const listeners = new Map()
  const now = new Date()
  const modsMap = {
    mood: { state: () => ({ value: 75, label: '开心', reason: '聊天开心', emotionTop: { name: 'joy', val: 0.9 }, history: [1, 2], emotions: { a: 1 } }), label: () => '开心' },
    memory: { stats: () => ({ count: 12, outdated: 3, auto: 9, events: 2, vectorReady: true, vectorMode: 'local', assoc: 5 }), lastConsolidate: () => 1700000000000 },
    stickers: { library: () => ({ items: [{ md5: 'a' }, { md5: 'b' }] }) },
    song: { status: () => ({ enabled: true, ready: false, current: null, queue: [] }) },
    imagegen: { enabled: () => false, notReadyReason: () => '还没填密钥' },
    voice: { edgeInstalled: () => true },
    'qzone-social': {
      state: () => ({
        count: 2,
        lastRun: now.getTime(),
        history: [
          { at: now.getTime(), kind: 'reply', who: 'A' },
          { at: now.getTime(), kind: 'comment', who: 'B' },
          { at: now.getTime() - 3 * 86_400_000, kind: 'like', who: 'C' },
        ],
      }),
    },
    'douyin-save': { stats: async () => ({ todaySaved: 4, queue: 1, queueAt: 12345 }) },
    ...(overrides.mods || {}),
  }

  const fakeBackupLib = overrides.backupLib || {
    createBackup: async ({ onProgress }) => {
      onProgress?.({ done: 2, total: 2 })
      return { name: 'aurabot-backup-new.zip', files: 2 }
    },
  }

  const api = {
    id: 'mobile-console',
    version: '1.3.2',
    apiVersion: 1,
    dataDir: (...p) => {
      const target = join(extDir, ...p)
      mkdirSync(extDir, { recursive: true })
      return target
    },
    config: () => cfg,
    setConfig: (patch) => { cfg = { ...cfg, ...patch } },
    settings: () => ({ token: '' }),
    log: { info() {}, warn() {}, error() {}, debug() {} },
    use: (id) => modsMap[id] || null,
    has: (id) => Boolean(modsMap[id]),
    on: (ev, fn) => {
      const list = listeners.get(ev) || []
      list.push(fn)
      listeners.set(ev, list)
      return () => {}
    },
    onDispose: () => () => {},
    route: (path, handler, options) => { routes.set(path, { handler, options }); return () => routes.delete(path) },
    core: {
      bridge: {
        authorized: (req) => req?.headers?.authorization === 'Bearer tok',
        ops: {
          info: async () => ({ ok: true, version: '1.3.2', apiVersion: 1, online: true, login: { uin: '20002', nickname: '鱼' }, enabled: cfg.enabled, dryRun: cfg.dryRun, mood: '开心', modules: [] }),
          send: async ({ text }) => ({ ok: true, message: text ? '试运行，只进了日志' : '空' }),
        },
      },
      hub: {
        stats: () => ({ received: 10, sent: 8, voice: 2, stickers: 3, errors: 0, day: '2026-12-12' }),
        busy: () => busy,
      },
      personas: {
        read: (id) => (id === 'rim' || id === 'fish') ? { id, name: id === 'rim' ? '琳' : '大肥鱼', tags: ['可爱'], body: '正文', raw: 'SECRET_RAW' } : null,
      },
      modules: { status: () => [{ id: 'mood', name: '心情', running: true }, { id: 'song', name: '翻唱', running: null }] },
      logger: { recent: (limit) => [{ level: 'info', msg: `limit=${limit}` }] },
      http: {
        body: async (req) => req.body || {},
        query: (req) => {
          const u = new URL(req.url || '/', 'http://127.0.0.1')
          return Object.fromEntries(u.searchParams.entries())
        },
        send: (res, status, body, type) => { res.statusCode = status; res.type = type; res.body = body },
      },
    },
  }

  const exports = mod.setup(api, { startedAt: 123456789, dataRoot: dir, modulesDataRoot: join(dir, 'modules-data'), backupLib: fakeBackupLib })
  const call = (path, { method = 'GET', body, url, auth = 'Bearer tok' } = {}) => routes.get(path).handler({
    method,
    url: url || path,
    headers: {
      ...(auth ? { authorization: auth } : {}),
      ...(method === 'POST' ? { 'content-type': 'application/json' } : {}),
    },
    socket: { remoteAddress: '198.51.100.2' },
    body,
  }, { setHeader() {}, end() {} })

  const callWithRes = async (path, { method = 'GET', body, url, auth = 'Bearer tok' } = {}) => {
    const res = { statusCode: 200, headers: {}, type: '', body: undefined, setHeader(k, v) { this.headers[k.toLowerCase()] = v }, end(b) { this.body = b } }
    const ret = await routes.get(path).handler({
      method,
      url: url || path,
      headers: {
        ...(auth ? { authorization: auth } : {}),
        ...(method === 'POST' ? { 'content-type': 'application/json' } : {}),
      },
      socket: { remoteAddress: '198.51.100.2' },
      body,
    }, res)
    return { ret, res }
  }

  const emit = (ev, ...args) => {
    for (const fn of listeners.get(ev) || []) fn(...args)
  }

  return { call, callWithRes, getCfg: () => cfg, setBusy: (v) => { busy = v }, exports, modsMap, emit }
}

test('核心只读与聚合接口：字段完整且不泄敏感信息', async (t) => {
  const { call } = makeEnv(t)

  const info = await call('/info')
  assert.equal(info.ok, true)
  assert.equal(info.startedAt, 123456789)

  const ov = await call('/overview')
  assert.equal(ov.ok, true)
  assert.equal(ov.mood.history, undefined)
  assert.equal(ov.mood.emotions, undefined)
  assert.deepEqual(ov.outbox, { count: 0, oldestAt: 0, unavailable: true })
  assert.equal(ov.stats.sent, 8)

  const self = await call('/self')
  assert.equal(self.ok, true)
  assert.equal(self.persona.raw, undefined)
  assert.equal(self.persona.name, '琳')
  assert.equal(self.prefs.voiceEngine, 'edge')

  const mem = await call('/memory')
  assert.equal(mem.count, 12)
  assert.equal(mem.archived, 3)

  const expr = await call('/expression')
  assert.equal(expr.stickers.count, 2)
  assert.equal(expr.image.enabled, false)
  assert.equal(expr.image.reason, '还没填密钥')
  assert.equal(expr.voice.edgeInstalled, true)

  const plat = await call('/platforms')
  assert.doesNotMatch(JSON.stringify(plat), /cookie/i)
  assert.equal(plat.qzone.report.approx, true)
  assert.equal(plat.qzone.report.reply, 1)
  assert.equal(plat.qzone.report.post, 1)
  assert.equal(plat.qzone.report.like, 0)
  assert.equal(plat.douyin.todaySaved, 4)

  const sys = await call('/system')
  assert.doesNotMatch(JSON.stringify(sys), /secret123/)
  assert.equal(sys.modules.running, 1)
  assert.equal(sys.backup.count, 1)
  assert.deepEqual(sys.settings.groups.map((g) => g.mode), ['chat', 'modules', 'off', 'off'])

  const logs = await call('/logs', { url: '/logs?limit=9999' })
  assert.equal(logs.entries[0].msg, 'limit=500')
})

test('写接口：/send 返回稳定 status，/persona/use 校验忙碌态，/backup/create 互斥打包', async (t) => {
  const { call, getCfg, setBusy } = makeEnv(t)

  const sent = await call('/send', { method: 'POST', body: { text: '你好' } })
  assert.equal(sent.ok, true)
  assert.equal(sent.status, 'dryrun')

  setBusy(true)
  const busyRes = await call('/persona/use', { method: 'POST', body: { id: 'fish' } })
  assert.equal(busyRes.ok, false)

  setBusy(false)
  const okSwitch = await call('/persona/use', { method: 'POST', body: { id: 'fish' } })
  assert.equal(okSwitch.ok, true)
  assert.equal(getCfg().persona.current, 'fish')

  const missing = await call('/persona/use', { method: 'POST', body: { id: 'nope' } })
  assert.equal(missing.ok, false)

  const b1 = await call('/backup/create', { method: 'POST' })
  assert.equal(b1.ok, true)
  await new Promise((r) => setTimeout(r, 20))
  const sys = await call('/system')
  assert.equal(sys.backup.running, false)
})

test('muse-notify 休眠占位槽位、/overview 轻量摘要与 status().modules.museNotify', async (t) => {
  const sampleSummary = {
    available: true,
    online: true,
    sseConnected: true,
    cycleDate: '2026-12-16',
    pendingCount: 0,
    snoozedCount: 1,
    activeControlCount: 1,
    nextSnoozeUntil: '2026-12-16T23:00:00+08:00',
    uncheckedGames: ['绝区零'],
    activeAlert: null,
    updatedAt: 1700000000000,
  }
  let summaryMode = 'ok'
  const env = makeEnv(t, {
    mods: {
      'muse-notify': {
        getMobileSummary: async () => {
          if (summaryMode === 'throw') throw new Error('boom')
          if (summaryMode === 'undef') return undefined
          return sampleSummary
        },
      },
    },
  })

  // 未加载时：/overview 正常附带或省略，status().modules.museNotify 反映真实存在状态
  assert.equal(env.exports.status().modules.museNotify, true)
  const ovWith = await env.call('/overview')
  assert.deepEqual(ovWith.museNotify, sampleSummary)

  summaryMode = 'undef'
  const ovUndef = await env.call('/overview')
  assert.equal('museNotify' in ovUndef, false)

  summaryMode = 'throw'
  const ovThrow = await env.call('/overview')
  assert.equal('museNotify' in ovThrow, false)

  delete env.modsMap['muse-notify']
  assert.equal(env.exports.status().modules.museNotify, false)

  // 休眠占位槽位：无 Bearer 回 401；有 Bearer 回 moduleOff 默认态
  const unauthOv = await env.call('/muse-notify/overview', { auth: '' })
  assert.equal(unauthOv.code, 401)
  const dormOv = await env.call('/muse-notify/overview')
  assert.equal(dormOv.ok, true)
  assert.equal(dormOv.moduleOff, true)
  assert.equal(dormOv.online, false)
  assert.equal(dormOv.cycleDate, null)
  assert.deepEqual(dormOv.controls, [])

  const dormRem = await env.call('/muse-notify/reminders')
  assert.equal(dormRem.ok, false)
  assert.equal(dormRem.moduleOff, true)

  const dormCtrl = await env.call('/muse-notify/control', { method: 'POST', body: { action: 'resume' } })
  assert.equal(dormCtrl.ok, false)
  assert.equal(dormCtrl.moduleOff, true)

  // 注册实时槽位并由 module/stop 清理回休眠态
  env.exports.registerNamespace('muse-notify', [
    { path: '/overview', opts: { max: 60 }, handler: async () => ({ ok: true, moduleOff: false, online: true }) },
    { path: '/reminders', opts: { max: 60 }, handler: async () => ({ ok: true, items: [] }) },
    { path: '/control', opts: { write: true, json: true, max: 30 }, handler: async () => ({ ok: true, action: 'resume' }) },
  ], { moduleId: 'muse-notify' })

  assert.equal((await env.call('/muse-notify/overview')).moduleOff, false)
  assert.equal((await env.call('/muse-notify/control', { method: 'GET' })).code, 400)
  assert.equal((await env.call('/muse-notify/control', { method: 'POST', body: {} })).action, 'resume')

  env.emit('module/stop', 'muse-notify')
  assert.equal((await env.call('/muse-notify/overview')).moduleOff, true)
  assert.equal((await env.call('/muse-notify/control', { method: 'POST', body: {} })).moduleOff, true)
})

test('douyin 休眠占位槽位（含 /drafts/file 真实 401/503）、/overview douyinBox 与 status().modules.douyinSave', async (t) => {
  const sampleBox = {
    enabled: true,
    activeCount: 1,
    readyCount: 3,
    failedCount: 0,
    usedBytes: 20480,
    maxBytes: 1024 * 1024 * 1024,
    todaySaved: 2,
  }
  let boxMode = 'ok'
  const env = makeEnv(t, {
    mods: {
      'douyin-save': {
        getMobileSummary: async () => {
          if (boxMode === 'throw') throw new Error('boom')
          if (boxMode === 'undef') return undefined
          return sampleBox
        },
      },
    },
  })

  // 已加载时：/overview 附带 douyinBox，status().modules.douyinSave 为 true
  assert.equal(env.exports.status().modules.douyinSave, true)
  const ovWith = await env.call('/overview')
  assert.deepEqual(ovWith.douyinBox, sampleBox)

  boxMode = 'undef'
  assert.equal('douyinBox' in (await env.call('/overview')), false)
  boxMode = 'throw'
  assert.equal('douyinBox' in (await env.call('/overview')), false)

  // 未加载 / 停用时：status().modules.douyinSave 为 false，/overview 省略 douyinBox
  delete env.modsMap['douyin-save']
  assert.equal(env.exports.status().modules.douyinSave, false)
  assert.equal('douyinBox' in (await env.call('/overview')), false)

  // 休眠占位槽位：未鉴权 JSON 回 code:401，/drafts/file 回真实 HTTP 401
  const unauthOv = await env.call('/douyin/overview', { auth: '' })
  assert.equal(unauthOv.code, 401)
  const unauthFile = await env.callWithRes('/douyin/drafts/file', { auth: '' })
  assert.equal(unauthFile.res.statusCode, 401)

  // 已鉴权休眠态：/overview 回 moduleOff:true + null 字段；其余 JSON 回 ok:false + moduleOff:true；/drafts/file 回真实 HTTP 503
  const dormOv = await env.call('/douyin/overview')
  assert.equal(dormOv.ok, true)
  assert.equal(dormOv.moduleOff, true)
  assert.equal(dormOv.capabilities, null)
  assert.equal(dormOv.storage, null)
  assert.equal(dormOv.todaySaved, null)

  for (const [p, method, body] of [
    ['/douyin/drafts', 'GET'],
    ['/douyin/drafts/detail', 'GET'],
    ['/douyin/drafts/create', 'POST', { text: 'x' }],
    ['/douyin/drafts/action', 'POST', { id: 'abcdef', action: 'pin' }],
    ['/douyin/drafts/delete', 'POST', { id: 'abcdef' }],
    ['/douyin/drafts/prune', 'POST', { mode: 'expired' }],
  ]) {
    const r = await env.call(p, { method, body })
    assert.equal(r.ok, false, `${p} 停用应返回 ok:false`)
    assert.equal(r.moduleOff, true, `${p} 停用应返回 moduleOff:true`)
  }

  const dormFile = await env.callWithRes('/douyin/drafts/file', { url: '/douyin/drafts/file?id=abcdef&asset=video' })
  assert.equal(dormFile.res.statusCode, 503)
  assert.equal(dormFile.res.body.ok, false)
  assert.equal(dormFile.res.body.moduleOff, true)

  // 注册实时槽位，再通过 module/stop 清理回休眠态
  env.exports.registerNamespace('douyin', [
    { path: '/overview', opts: { max: 60 }, handler: async () => ({ ok: true, moduleOff: false, todaySaved: 2 }) },
    { path: '/drafts', opts: { max: 60 }, handler: async () => ({ ok: true, total: 0, items: [] }) },
    { path: '/drafts/detail', opts: { max: 60 }, handler: async () => ({ ok: false, code: 404 }) },
    { path: '/drafts/create', opts: { write: true, json: true, max: 15 }, handler: async () => ({ ok: true, reused: false }) },
    {
      path: '/drafts/file',
      opts: { binary: true, max: 120 },
      handler: async (_req, res) => { res.statusCode = 200; res.end('DATA'); return undefined },
    },
    { path: '/drafts/action', opts: { write: true, json: true, max: 20 }, handler: async () => ({ ok: true, queued: false }) },
    { path: '/drafts/delete', opts: { write: true, json: true, max: 30 }, handler: async () => ({ ok: true, removedIds: [] }) },
    { path: '/drafts/prune', opts: { write: true, json: true, max: 6 }, handler: async () => ({ ok: true, removedCount: 0 }) },
  ], { moduleId: 'douyin-save' })

  assert.equal((await env.call('/douyin/overview')).moduleOff, false)
  assert.equal((await env.callWithRes('/douyin/drafts/file')).res.statusCode, 200)

  env.emit('module/stop', 'douyin-save')
  assert.equal((await env.call('/douyin/overview')).moduleOff, true)
  assert.equal((await env.callWithRes('/douyin/drafts/file')).res.statusCode, 503)
})

test('agy-console 休眠占位槽位、/overview 轻量摘要与 status().modules.agyConsole', async (t) => {
  const sampleAgy = {
    workstationOnline: true,
    lastHeartbeatAt: 1700000000000,
    runningCount: 1,
    chatWaitCount: 1,
    attentionCount: 0,
    watchedCount: 1,
    headline: '1 个会话正在 chat_wait',
  }
  const env = makeEnv(t, {
    mods: {
      'agy-console': {
        getMobileSummary: async () => sampleAgy,
      },
    },
  })

  assert.equal(env.exports.status().modules.agyConsole, true)
  const ov = await env.call('/overview')
  assert.deepEqual(ov.agyConsole, sampleAgy)

  const envOff = makeEnv(t)
  assert.equal(envOff.exports.status().modules.agyConsole, false)
  const offOv = await envOff.call('/agy/overview')
  assert.equal(offOv.ok, true)
  assert.equal(offOv.moduleOff, true)
  assert.equal(offOv.workstationOnline, false)
  const offSess = await envOff.call('/agy/sessions')
  assert.equal(offSess.ok, false)
  assert.equal(offSess.moduleOff, true)
  const ovNoAgy = await envOff.call('/overview')
  assert.equal('agyConsole' in ovNoAgy, false)
})
