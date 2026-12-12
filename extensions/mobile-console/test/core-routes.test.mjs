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
    on: () => () => {},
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
  const call = (path, { method = 'GET', body, url } = {}) => routes.get(path).handler({
    method,
    url: url || path,
    headers: { authorization: 'Bearer tok', ...(method === 'POST' ? { 'content-type': 'application/json' } : {}) },
    socket: { remoteAddress: '198.51.100.2' },
    body,
  }, { setHeader() {}, end() {} })

  return { call, getCfg: () => cfg, setBusy: (v) => { busy = v }, exports }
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
