// 小本本 App 开放接口（/open/app/little-notes/*）。
//
// 方案 B：宿主读写模块自己的 notes.json，社区模块不改。
// 这里锁死：Bearer、moduleOff、正序/软删留原位、rev 冲突、429 retryAfter、
// 群 label 不含完整群号，以及和模块一致的 add/trim 口径。

import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createFakeDsh } from './helpers/fake-dsh.js'
import { addNote, dayOf, dueStateOf, match, settingsOf, trim } from '../src/open-app/adapters/little-notes-open.js'

const OWNER = '10000001'
const BOT = '20000002'
const GROUP = '30000003'
let fake, api, dataDir, token, now

const auth = () => ({ authorization: 'Bearer ' + token })
const jsonAuth = () => ({ 'content-type': 'application/json', ...auth() })
const notesPath = () => join(dataDir, 'modules-data', 'little-notes', 'notes.json')

before(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'aurabot-little-notes-'))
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
    ext: { 'little-notes': { enabled: true, maxPerChat: 500, nightlyTidy: true, tidyHour: 23, dueRemind: true } },
  }))

  // 宿主适配只认「模块已安装且在跑」；装一个最小模块让 mods.has() 为真。
  const modDir = join(dataDir, 'modules', 'little-notes')
  mkdirSync(modDir, { recursive: true })
  writeFileSync(join(modDir, 'index.mjs'), "export default { id: 'little-notes', name: '小本本', version: '1.2.2', setup() {} }\n")

  now = Date.now()
  const notesDir = join(dataDir, 'modules-data', 'little-notes')
  mkdirSync(notesDir, { recursive: true })
  writeFileSync(notesPath(), JSON.stringify({
    [`private:${OWNER}`]: [
      { id: 'a1', at: now - 3000, about: '主人', kind: 'said', text: '第一条', tags: ['旧'], important: false, due: '' },
      { id: 'a2', at: now - 2000, about: '主人', kind: 'promise', text: '第二条', tags: [], important: true, due: '2099-01-01' },
      { id: 'a3', at: now - 1000, about: '主人', kind: 'note', text: '第三条', tags: [], important: false, due: '', deletedAt: now - 500 },
    ],
    [`group:${GROUP}`]: [
      { id: 'g1', at: now - 1500, about: '群友', kind: 'fact', text: '群里的第四条', tags: ['群'], important: false, due: '' },
    ],
  }, null, 2))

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

test('纯函数：trim 普通 → 标星 → locked 永不丢，刚写入的也不丢', () => {
  const list = [
    { id: 'n1', at: 1, text: '普通' },
    { id: 's1', at: 2, text: '标星', important: true },
    { id: 'l1', at: 3, text: '锁定', locked: true },
    { id: 'p1', at: 4, text: '刚写' },
  ]
  const out = trim(list, 2, 'p1')
  assert.ok(out.some((e) => e.id === 'l1'), 'locked 不能被淘汰')
  assert.ok(out.some((e) => e.id === 'p1'), 'protectId 不能被淘汰')
  assert.equal(out.length, 2, '上限仍然生效')
})

test('纯函数：addNote 默认 about 主人、kind 非法落 note、evicted 计数', () => {
  const db = {}
  for (let i = 0; i < 11; i++) addNote(db, { chatId: 'private:x', text: 'n' + i, kind: 'bad' }, { max: 10 })
  assert.equal(db['private:x'].length, 10)
  assert.equal(db['private:x'][0].text, 'n1', '超上限丢最旧普通条')
  assert.equal(db['private:x'][0].kind, 'note', '非法 kind 落 note')
  const out = addNote(db, { chatId: 'private:x', text: 'n11' }, { max: 10 })
  assert.equal(out.evicted, 1)
  assert.equal(out.entry.about, '主人', 'about 缺省与面板一致')
})

test('纯函数：dueStateOf 按服务端本地日算 future/today/past，非法 due 不返回', () => {
  const today = dayOf(Date.now())
  assert.equal(dueStateOf(today, today), 'today')
  assert.equal(dueStateOf('2099-01-01', today), 'future')
  assert.equal(dueStateOf('1999-01-01', today), 'past')
  assert.equal(dueStateOf('下周', today), '')
  assert.equal(dueStateOf('', today), '')
})

test('纯函数：match 的 day 查写入日，不是 due', () => {
  const at = Date.now()
  const e = { at, text: '内容', tags: ['标签'], about: '主人', due: '2099-01-01' }
  assert.equal(match(e, { day: dayOf(at) }), true)
  assert.equal(match(e, { day: '1999-01' }), false)
  assert.equal(match(e, { keyword: '标签' }), true)
  assert.equal(match(e, { about: '主' }), true)
})

test('纯函数：settingsOf 合并默认值', () => {
  const s = settingsOf({ maxPerChat: 50, nightlyTidy: false })
  assert.equal(s.maxPerChat, 50)
  assert.equal(s.nightlyTidy, false)
  assert.equal(s.dueRemind, true)
})

test('overview：本子统计、私聊优先、群 label 不含完整群号', async () => {
  const r = (await fake.call('/open/app/little-notes/overview', null, auth(), '203.0.113.7')).json()
  assert.equal(r.ok, true)
  assert.equal(r.enabled, true)
  assert.equal(r.moduleOff, false)
  assert.equal(r.total, 3, '私聊 2 条 + 群 1 条')
  assert.equal(r.notebooks.length, 2)
  assert.equal(r.notebooks[0].chatId, `private:${OWNER}`)
  assert.equal(r.notebooks[0].label, '和主人的私聊')
  assert.equal(r.notebooks[0].kindLabel, '私聊')
  assert.equal(r.notebooks[0].count, 2)
  assert.equal(r.notebooks[0].deleted, 1)
  assert.equal(r.notebooks[0].due, 1)
  assert.equal(r.notebooks[1].chatId, `group:${GROUP}`)
  assert.equal(r.notebooks[1].kindLabel, '群聊')
  assert.match(r.notebooks[1].label, /^群 /)
  assert.doesNotMatch(r.notebooks[1].label, new RegExp(GROUP), 'label 不能含完整群号')
  assert.match(r.rev, /^sha1:[0-9a-f]{16}$/)
})

test('notes：缺省私聊、at 正序、软删默认不显示', async () => {
  const r = (await fake.call('/open/app/little-notes/notes', null, auth(), '203.0.113.7')).json()
  assert.equal(r.ok, true)
  assert.deepEqual(r.items.map((x) => x.id), ['a1', 'a2'])
  assert.equal(r.total, 2)
  assert.equal(r.hasMore, false)
  assert.equal(r.items[0].kindLabel, '他说过')
  assert.equal(r.items[1].kindLabel, '答应过')
  assert.equal(r.items[1].dueState, 'future')
  assert.equal(r.items[1].due, '2099-01-01')
  assert.equal(r.items[1].updatedAt, r.items[1].at)
  assert.match(r.rev, /^sha1:/)
})

test('notes：includeDeleted 保留原位，limit/offset 按过滤后集合算', async () => {
  const all = (await fake.call('/open/app/little-notes/notes?includeDeleted=true', null, auth(), '203.0.113.7')).json()
  assert.deepEqual(all.items.map((x) => x.id), ['a1', 'a2', 'a3'], '软删条目留在原位置')
  assert.notEqual(all.items[2].deletedAt, null)
  assert.equal(all.total, 3)
  const page = (await fake.call('/open/app/little-notes/notes?limit=1&offset=1', null, auth(), '203.0.113.7')).json()
  assert.deepEqual(page.items.map((x) => x.id), ['a2'])
  assert.equal(page.total, 2)
  assert.equal(page.hasMore, false)
})

test('notes：q / kind / about 过滤，群本按 chatId 取', async () => {
  const q = (await fake.call('/open/app/little-notes/notes?q=' + encodeURIComponent('第二条'), null, auth(), '203.0.113.7')).json()
  assert.deepEqual(q.items.map((x) => x.id), ['a2'])
  const kind = (await fake.call('/open/app/little-notes/notes?kind=said', null, auth(), '203.0.113.7')).json()
  assert.deepEqual(kind.items.map((x) => x.id), ['a1'])
  const about = (await fake.call('/open/app/little-notes/notes?about=' + encodeURIComponent('主人'), null, auth(), '203.0.113.7')).json()
  assert.equal(about.total, 2)
  const group = (await fake.call('/open/app/little-notes/notes?chatId=' + encodeURIComponent(`group:${GROUP}`), null, auth(), '203.0.113.7')).json()
  assert.deepEqual(group.items.map((x) => x.id), ['g1'])
  assert.equal(group.items[0].kindLabel, '他的事')
})

test('add：返回 chatId/rev/evicted，落盘与模块同口径', async () => {
  const r = (await fake.call('/open/app/little-notes/add', {
    chatId: `private:${OWNER}`, text: 'App 记的新一条', kind: 'promise', tags: ['新'],
  }, jsonAuth(), '203.0.113.7')).json()
  assert.equal(r.ok, true)
  assert.equal(r.entry.chatId, `private:${OWNER}`)
  assert.equal(r.entry.about, '主人')
  assert.equal(r.entry.kindLabel, '答应过')
  assert.equal(r.evicted, 0)
  assert.match(r.rev, /^sha1:/)
  const saved = JSON.parse(readFileSync(notesPath(), 'utf8'))
  assert.ok(saved[`private:${OWNER}`].some((e) => e.text === 'App 记的新一条'))
})

test('delete / restore：软删默认少一条，恢复后回来', async () => {
  const del = (await fake.call('/open/app/little-notes/delete', { chatId: `private:${OWNER}`, id: 'a1' }, jsonAuth(), '203.0.113.7')).json()
  assert.equal(del.ok, true)
  assert.equal(del.gone, true)
  assert.notEqual(del.item.deletedAt, null)
  let list = (await fake.call('/open/app/little-notes/notes', null, auth(), '203.0.113.7')).json()
  assert.ok(!list.items.some((x) => x.id === 'a1'))
  const restore = (await fake.call('/open/app/little-notes/restore', { chatId: `private:${OWNER}`, id: 'a1' }, jsonAuth(), '203.0.113.7')).json()
  assert.equal(restore.ok, true)
  assert.equal(restore.gone, false)
  list = (await fake.call('/open/app/little-notes/notes', null, auth(), '203.0.113.7')).json()
  assert.ok(list.items.some((x) => x.id === 'a1'))
})

test('pin / lock：切换并返回当前值', async () => {
  const pin = (await fake.call('/open/app/little-notes/pin', { chatId: `private:${OWNER}`, id: 'a1' }, jsonAuth(), '203.0.113.7')).json()
  assert.equal(pin.ok, true)
  assert.equal(pin.important, true)
  const lock = (await fake.call('/open/app/little-notes/lock', { chatId: `private:${OWNER}`, id: 'a1' }, jsonAuth(), '203.0.113.7')).json()
  assert.equal(lock.ok, true)
  assert.equal(lock.locked, true)
})

test('rev：旧 rev 写回 409，带当前 item 和 rev', async () => {
  const r = (await fake.call('/open/app/little-notes/pin', {
    chatId: `private:${OWNER}`, id: 'a1', rev: 'sha1:0000000000000000',
  }, jsonAuth(), '203.0.113.7')).json()
  assert.equal(r.ok, false)
  assert.equal(r.code, 409)
  assert.equal(r.item.id, 'a1')
  assert.match(r.rev, /^sha1:/)
})

test('404：条目不在本子里', async () => {
  const r = (await fake.call('/open/app/little-notes/delete', { chatId: `group:${GROUP}`, id: 'a1' }, jsonAuth(), '203.0.113.7')).json()
  assert.equal(r.ok, false)
  assert.equal(r.code, 404)
})

test('add：超过 20 次/分返回 429 且带 retryAfter', async () => {
  let last
  for (let i = 0; i < 21; i++) {
    last = (await fake.call('/open/app/little-notes/add', {
      chatId: 'private:ratelimit', text: '限流 ' + i,
    }, jsonAuth(), '198.51.100.77')).json()
  }
  assert.equal(last.ok, false)
  assert.equal(last.code, 429)
  assert.equal(typeof last.retryAfter, 'number')
  assert.ok(last.retryAfter >= 1 && last.retryAfter <= 60)
})

test('moduleOff：ext.enabled=false 时 overview 仍 200，其余回 moduleOff', async () => {
  const cfg = api.getConfig()
  api.setConfig({ ...cfg, ext: { ...cfg.ext, 'little-notes': { ...(cfg.ext?.['little-notes'] || {}), enabled: false } } })
  try {
    const ov = (await fake.call('/open/app/little-notes/overview', null, auth(), '203.0.113.7')).json()
    assert.equal(ov.ok, true)
    assert.equal(ov.enabled, false)
    assert.equal(ov.moduleOff, true)
    assert.deepEqual(ov.notebooks, [])
    const notes = (await fake.call('/open/app/little-notes/notes', null, auth(), '203.0.113.7')).json()
    assert.equal(notes.ok, false)
    assert.equal(notes.moduleOff, true)
  } finally {
    api.setConfig(cfg)
  }
})

test('无 Bearer：HTTP 200 + code 401（不是 HTTP 401）', async () => {
  const r = await fake.call('/open/app/little-notes/overview', null, {}, '203.0.113.7')
  assert.equal(r.status, 200)
  assert.equal(r.json().ok, false)
  assert.equal(r.json().code, 401)
})

test('写接口要求 POST JSON', async () => {
  const r = (await fake.call('/open/app/little-notes/add', null, auth(), '203.0.113.7')).json()
  assert.equal(r.ok, false)
  assert.equal(r.code, 400)
})

test('群本可以独立记，不动私聊', async () => {
  const before = (await fake.call('/open/app/little-notes/notes', null, auth(), '203.0.113.7')).json()
  const r = (await fake.call('/open/app/little-notes/add', {
    chatId: `group:${GROUP}`, text: '给群里记一条', about: '群友',
  }, jsonAuth(), '203.0.113.7')).json()
  assert.equal(r.ok, true)
  const group = (await fake.call('/open/app/little-notes/notes?chatId=' + encodeURIComponent(`group:${GROUP}`), null, auth(), '203.0.113.7')).json()
  assert.equal(group.items.length, 2)
  assert.ok(group.items.some((x) => x.text === '给群里记一条'))
  const priv = (await fake.call('/open/app/little-notes/notes', null, auth(), '203.0.113.7')).json()
  assert.equal(priv.total, before.total, '私聊本子不应被群本写入影响')
})
