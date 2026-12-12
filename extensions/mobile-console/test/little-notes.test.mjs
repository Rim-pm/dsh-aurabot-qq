// 小本本开放接口单测：CRUD、SHA1 乐观锁 409 与模块停用 moduleOff 提示。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import mod from '../index.mjs'

function makeEnv(t, { running = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'mc-ln-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const extDir = join(dir, 'modules-data', 'mobile-console')
  const lnModDir = join(dir, 'modules', 'little-notes')
  mkdirSync(extDir, { recursive: true })
  mkdirSync(lnModDir, { recursive: true })
  writeFileSync(join(lnModDir, 'index.mjs'), 'export default { id: "little-notes" }')

  let isRunning = running
  const routes = new Map()
  const api = {
    id: 'mobile-console',
    version: '1.3.2',
    apiVersion: 1,
    dataDir: (...p) => { mkdirSync(extDir, { recursive: true }); return join(extDir, ...p) },
    config: () => ({ ownerQQ: '10000001', ownerName: '主人', bridge: { http: true }, ext: { 'little-notes': { enabled: true } } }),
    settings: () => ({ token: 'ln-tok' }),
    log: { info() {}, warn() {}, error() {}, debug() {} },
    use: () => null,
    has: (id) => (id === 'little-notes' ? isRunning : false),
    on: () => () => {},
    onDispose: () => () => {},
    route: (path, handler) => { routes.set(path, handler); return () => {} },
    core: {
      http: {
        body: async (req) => req.body || {},
        query: (req) => Object.fromEntries(new URL(req.url || '/', 'http://127.0.0.1').searchParams.entries()),
        send: (res, status, body) => { res.statusCode = status; res.body = body },
      },
    },
  }
  mod.setup(api, { dataRoot: dir, modulesDataRoot: join(dir, 'modules-data') })

  const call = (path, { method = 'GET', body, url } = {}) => routes.get(path)({
    method,
    url: url || path,
    headers: { authorization: 'Bearer ln-tok', ...(method === 'POST' ? { 'content-type': 'application/json' } : {}) },
    socket: { remoteAddress: '203.0.113.8' },
    body,
  }, { setHeader() {}, end() {} })

  return { call, setRunning: (v) => { isRunning = v } }
}

test('小本本 7 条开放接口 CRUD、409 冲突与 moduleOff 降级', async (t) => {
  const { call, setRunning } = makeEnv(t)

  const ov0 = await call('/little-notes/overview')
  assert.equal(ov0.ok, true)
  assert.equal(ov0.enabled, true)

  const add = await call('/little-notes/add', { method: 'POST', body: { chatId: 'private:10000001', text: '记得买猫粮', kind: 'promise' } })
  assert.equal(add.ok, true)
  const id = add.entry.id
  const rev1 = add.rev

  const list = await call('/little-notes/notes', { url: '/little-notes/notes?chatId=private:10000001' })
  assert.equal(list.total, 1)

  const pin = await call('/little-notes/pin', { method: 'POST', body: { chatId: 'private:10000001', id, rev: rev1 } })
  assert.equal(pin.ok, true)
  assert.equal(pin.important, true)

  // 用旧 rev 触发 409 冲突
  const conflict = await call('/little-notes/lock', { method: 'POST', body: { chatId: 'private:10000001', id, rev: rev1 } })
  assert.equal(conflict.code, 409)

  const lock = await call('/little-notes/lock', { method: 'POST', body: { chatId: 'private:10000001', id, rev: pin.rev } })
  assert.equal(lock.ok, true)
  assert.equal(lock.locked, true)

  const del = await call('/little-notes/delete', { method: 'POST', body: { chatId: 'private:10000001', id, rev: lock.rev } })
  assert.equal(del.ok, true)
  assert.equal(del.gone, true)

  const restore = await call('/little-notes/restore', { method: 'POST', body: { chatId: 'private:10000001', id, rev: del.rev } })
  assert.equal(restore.ok, true)
  assert.equal(restore.gone, false)

  setRunning(false)
  const offNotes = await call('/little-notes/notes', { url: '/little-notes/notes?chatId=private:10000001' })
  assert.equal(offNotes.ok, false)
  assert.equal(offNotes.moduleOff, true)
})
