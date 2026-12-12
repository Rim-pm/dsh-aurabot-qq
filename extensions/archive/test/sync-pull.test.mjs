// Pull 同步服务端 + 家用电脑 pull.mjs 端到端测试：
// 验证 Bearer 鉴权、mode=local 拒绝、路径穿越拦截、serverOnly 零囤盘、增量跳过已有对象与离线 export。

import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

let sandbox, serverRoot, homeArchive, dshHome, server, baseUrl
let mode = 'serverOnly'
let syncServer, pullCli, backup

const putServer = (rel, content) => {
  const file = join(serverRoot, rel)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, content)
}

before(async () => {
  sandbox = mkdtempSync(join(tmpdir(), 'aurabot-archive-pull-'))
  process.env.AURABOT_DATA_DIR = join(sandbox, 'restore-sandbox')
  mkdirSync(process.env.AURABOT_DATA_DIR, { recursive: true })

  serverRoot = join(sandbox, 'server-data')
  homeArchive = join(sandbox, 'home-archive')
  dshHome = join(sandbox, 'dsh-home')
  mkdirSync(serverRoot, { recursive: true })
  mkdirSync(dshHome, { recursive: true })

  const { createSyncServer } = await import('../lib/sync-server.mjs')
  pullCli = await import('../scripts/pull.mjs')
  backup = await import('../../../src/core/backup.js')

  const routes = new Map()
  const fakeApi = {
    route: (path, fn) => { routes.set(path, fn); return () => routes.delete(path) },
    core: {},
  }
  syncServer = createSyncServer({
    api: fakeApi,
    settings: () => ({ mode, syncToken: 'secret-pull-token', excludeMedia: false, syncTtlSec: 300 }),
    getConfig: () => ({ security: { trustedProxy: false } }),
    dataRoot: serverRoot,
    dshHomeDir: dshHome,
    workspaceDirOf: () => '',
    captureMemory: (dir) => {
      const m = new Map()
      const p = join(dir, 'memories.json')
      if (existsSync(p)) m.set('memories.json', readFileSync(p))
      return m
    },
    version: '1.3.2',
  })

  server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    const sub = url.pathname.replace(/^\/aurabot\/api\/ext\/archive/, '')
    const handler = routes.get(sub)
    if (!handler) {
      res.statusCode = 404
      return res.end(JSON.stringify({ ok: false }))
    }
    const out = await handler(req, res)
    if (!res.writableEnded && out !== undefined) {
      res.setHeader('content-type', 'application/json; charset=utf-8')
      res.end(JSON.stringify(out))
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  baseUrl = `http://127.0.0.1:${server.address().port}`
})

after(() => {
  syncServer?.dispose()
  server?.close()
  if (sandbox) rmSync(sandbox, { recursive: true, force: true })
})

test('鉴权与模式保护：无密钥 401、mode=local 拒绝 403、路径穿越 404', async () => {
  mode = 'local'
  const unauth = await fetch(`${baseUrl}/aurabot/api/ext/archive/sync/session`, { method: 'POST' })
  assert.equal((await unauth.json()).code, 401)

  const localDenied = await fetch(`${baseUrl}/aurabot/api/ext/archive/sync/session`, {
    method: 'POST',
    headers: { authorization: 'Bearer secret-pull-token' },
  })
  assert.equal((await localDenied.json()).code, 403)

  mode = 'serverOnly'
  const okRes = await fetch(`${baseUrl}/aurabot/api/ext/archive/sync/session`, {
    method: 'POST',
    headers: { authorization: 'Bearer secret-pull-token' },
  })
  const sess = await okRes.json()
  assert.equal(sess.ok, true)

  // 试图拉取清单外/穿越路径应被拦截
  const trav = await fetch(`${baseUrl}/aurabot/api/ext/archive/sync/object?session=${sess.sessionId}&kind=data&rel=../etc/passwd`, {
    headers: { authorization: 'Bearer secret-pull-token' },
  })
  assert.equal(trav.status, 404)

  await fetch(`${baseUrl}/aurabot/api/ext/archive/sync/close`, {
    method: 'POST',
    headers: { authorization: 'Bearer secret-pull-token', 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId: sess.sessionId }),
  })
  assert.equal(syncServer.activeCount(), 0)
})

test('增量 Pull 与离线导出：首次全量拉取，二次只传变更对象，serverOnly 服务器零囤盘', async () => {
  mode = 'serverOnly'
  putServer('config.json', '{"step":1}')
  putServer('memories.json', '{"items":[{"id":"1"}]}')
  putServer('assets/pic.bin', 'PICDATA-UNCHANGED')

  const r1 = await pullCli.pullFromServer({
    url: baseUrl,
    token: 'secret-pull-token',
    archiveDir: homeArchive,
    prune: false,
    log: { warn() {}, log() {} },
  })
  assert.equal(r1.files, 3)
  assert.equal(r1.downloaded, 3)
  assert.equal(r1.reused, 0)
  assert.equal(syncServer.activeCount(), 0, '拉完主动关闭服务端会话')
  assert.equal(existsSync(join(serverRoot, 'archive')), false, 'serverOnly 模式服务器不生成 archive/ 目录')

  // 第二次：只改 config.json，其余 2 个文件必须跳过下载
  putServer('config.json', '{"step":2}')
  const r2 = await pullCli.pullFromServer({
    url: baseUrl,
    token: 'secret-pull-token',
    archiveDir: homeArchive,
    prune: false,
    log: { warn() {}, log() {} },
  })
  assert.equal(r2.files, 3)
  assert.equal(r2.downloaded, 1, '只有改过的 config.json 走了网络传输')
  assert.equal(r2.reused, 2, '未变更的对象全部本地复用')

  // 在家用电脑离线导出为标准 zip 并经宿主 stageRestore 校验通过
  const outDir = join(sandbox, 'home-exports')
  const exp = await pullCli.exportLocalArchive({ archiveDir: homeArchive, outDir })
  assert.equal(existsSync(exp.file), true)
  const staged = await backup.stageRestore(exp.file)
  assert.equal(staged.ok, true)
  assert.equal(staged.files, 3)
  assert.equal(readFileSync(join(process.env.AURABOT_DATA_DIR, '.restore', 'config.json'), 'utf8'), '{"step":2}')
  backup.cancelRestore()
})
