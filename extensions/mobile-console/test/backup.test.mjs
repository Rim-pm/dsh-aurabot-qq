// 备份管理与受控下载单测：覆盖列表、全量/仅配置打包、云备份推送、WebDAV 远端列表、开关门禁与真实 HTTP 流式下载/Range。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import mod from '../index.mjs'

function makeEnv(t, overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'mc-backup-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const extDir = join(dir, 'modules-data', 'mobile-console')
  mkdirSync(extDir, { recursive: true })
  mkdirSync(join(dir, 'backups'), { recursive: true })

  let cfg = {
    enabled: true,
    dryRun: true,
    ownerQQ: '10000001',
    bridge: { http: true, token: 'tok' },
    backup: {
      remote: {
        enabled: true,
        provider: 'webdav',
        time: '03:30',
        keep: 7,
        webdav: {
          url: 'https://user1:topsecret99@dav.example.com/dav/',
          username: 'user1',
          password: 'dav-password-secret',
          configOnly: false,
        },
        owner: 'owner-x',
        repo: 'private-repo',
        token: 'gitee-secret-token',
      },
    },
    ...(overrides.cfg || {}),
  }

  let extSettings = {
    token: '',
    allowBackupDownload: Boolean(overrides.allowBackupDownload),
  }

  const routes = new Map()
  const logs = { info: [], error: [] }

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
    settings: () => extSettings,
    log: {
      info: (...a) => logs.info.push(a.join(' ')),
      warn() {},
      error: (...a) => logs.error.push(a.join(' ')),
      debug() {},
    },
    use: () => null,
    has: () => false,
    on: () => () => {},
    onDispose: () => () => {},
    route: (path, handler, options) => { routes.set(path, { handler, options }); return () => routes.delete(path) },
    core: {
      bridge: { authorized: (req) => req?.headers?.authorization === 'Bearer tok' },
      http: {
        body: async (req) => req.body || {},
        query: (req) => {
          const u = new URL(req.url || '/', 'http://127.0.0.1')
          return Object.fromEntries(u.searchParams.entries())
        },
        send: (res, status, body, type = 'application/json; charset=utf-8') => {
          res.statusCode = status
          res.setHeader?.('content-type', type)
          res.end?.(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body))
        },
      },
    },
  }

  const nowMs = overrides.now || (() => new Date('2026-12-15T02:00:00.000Z').getTime())
  const exports = mod.setup(api, {
    startedAt: 1000,
    dataRoot: dir,
    modulesDataRoot: join(dir, 'modules-data'),
    backupLib: overrides.backupLib,
    backupPushLib: overrides.backupPushLib,
    now: nowMs,
  })

  const call = async (path, { method = 'GET', body, headers = {}, url, remoteAddress = '198.51.100.2' } = {}) => {
    const res = {
      statusCode: 200,
      headers: {},
      body: undefined,
      setHeader(k, v) { this.headers[String(k).toLowerCase()] = String(v) },
      end(b) { this.body = b },
    }
    const ret = await routes.get(path).handler({
      method,
      url: url || path,
      headers: {
        authorization: 'Bearer tok',
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...headers,
      },
      socket: { remoteAddress },
      body,
    }, res)
    return { ret, res }
  }

  return {
    dir,
    routes,
    logs,
    exports,
    call,
    getCfg: () => cfg,
    setCfg: (next) => { cfg = next },
    setAllowDownload: (v) => { extSettings = { ...extSettings, allowBackupDownload: Boolean(v) } },
  }
}

test('GET /backups 返回列表排序、类型标注、下载开关状态及脱敏云备份摘要', async (t) => {
  const env = makeEnv(t)
  writeFileSync(join(env.dir, 'backups', 'aurabot-backup-20261215-0100.zip'), 'PKfull')
  writeFileSync(join(env.dir, 'backups', 'aurabot-config-20261215-0200.zip'), 'PKcfg')
  writeFileSync(join(env.dir, 'backups', 'aurabot-archive-20261215.zip'), 'PKarc')
  writeFileSync(join(env.dir, 'backups', 'incoming.zip'), 'should-skip')

  const r1 = (await env.call('/backups')).ret
  assert.equal(r1.ok, true)
  assert.equal(r1.downloadEnabled, false)
  assert.equal(r1.count, 3)
  assert.equal(r1.items.some((x) => x.name === 'incoming.zip'), false)
  const byName = Object.fromEntries(r1.items.map((x) => [x.name, x]))
  assert.equal(byName['aurabot-backup-20261215-0100.zip'].kind, 'full')
  assert.equal(byName['aurabot-config-20261215-0200.zip'].kind, 'config')
  assert.equal(byName['aurabot-archive-20261215.zip'].kind, 'archive')
  assert.equal(r1.items.every((x) => x.downloadable === false), true)

  // 云备份摘要不泄露密码、内嵌 URL 账密与 Gitee token
  const rawJson = JSON.stringify(r1.remote)
  assert.doesNotMatch(rawJson, /topsecret99|dav-password-secret|gitee-secret-token|user1/)
  assert.equal(r1.remote.configured, true)
  assert.equal(r1.remote.provider, 'webdav')
  assert.equal(r1.remote.target, 'https://dav.example.com/dav/')
  assert.ok(r1.remote.nextAt)

  // 开启下载后 downloadable 联动为 true
  env.setAllowDownload(true)
  const r2 = (await env.call('/backups')).ret
  assert.equal(r2.downloadEnabled, true)
  assert.equal(r2.items.every((x) => x.downloadable === true), true)
})

test('POST /backup/create 支持空 POST 全量与 configOnly:true，失败错误脱敏并透传 /system', async (t) => {
  const calls = []
  let failNext = false
  const env = makeEnv(t, {
    backupLib: {
      createBackup: async ({ configOnly, onProgress }) => {
        calls.push({ configOnly })
        onProgress?.({ done: 1, total: 3 })
        await new Promise((r) => setTimeout(r, 15))
        if (failNext) throw new Error('写入失败 token=gitee-secret-token pwd=dav-password-secret')
        onProgress?.({ done: 3, total: 3 })
        const name = configOnly ? 'aurabot-config-20261215-1000.zip' : 'aurabot-backup-20261215-1000.zip'
        writeFileSync(join(env.dir, 'backups', name), 'PKzip')
        return { name, files: 3, bytes: 5, configOnly }
      },
    },
    backupPushLib: {
      redact: (s, sec) => String(s).split(sec).join('***'),
      pushBackup: async () => ({ ok: true }),
    },
  })

  // 1) 空 POST（兼容现有 App）默认完整备份
  const res1 = (await env.call('/backup/create', { method: 'POST' })).ret
  assert.equal(res1.ok, true)
  assert.equal(res1.configOnly, false)

  // 2) 打包进行中互斥
  const dup = (await env.call('/backup/create', { method: 'POST', body: { configOnly: true } })).ret
  assert.equal(dup.ok, false)

  await new Promise((r) => setTimeout(r, 35))
  assert.deepEqual(calls[0], { configOnly: false })

  // 3) 传 configOnly:true
  const res2 = (await env.call('/backup/create', { method: 'POST', body: { configOnly: true } })).ret
  assert.equal(res2.ok, true)
  assert.equal(res2.configOnly, true)
  await new Promise((r) => setTimeout(r, 35))
  assert.deepEqual(calls[1], { configOnly: true })

  // 4) 失败错误脱敏并回传 /backups 与 /system（换 IP 避开 3/分 限流桶）
  failNext = true
  const failCall = (await env.call('/backup/create', {
    method: 'POST',
    body: { configOnly: true },
    remoteAddress: '198.51.100.3',
  })).ret
  assert.equal(failCall.ok, true)
  await new Promise((r) => setTimeout(r, 35))
  const sys = (await env.call('/system')).ret
  assert.equal(sys.backup.running, false)
  assert.doesNotMatch(sys.backup.error, /gitee-secret-token|dav-password-secret/)
  assert.match(sys.backup.error, /\*\*\*/)
})

test('POST /backup/push 与 GET /backup/remote/list：校验边界、串行打包推送、错误脱敏与限流', async (t) => {
  const pushed = []
  let failPush = false
  const env = makeEnv(t, {
    backupLib: {
      createBackup: async ({ configOnly, onProgress }) => {
        onProgress?.({ done: 2, total: 2 })
        const name = configOnly ? 'aurabot-config-20261215-1200.zip' : 'aurabot-backup-20261215-1200.zip'
        writeFileSync(join(env.dir, 'backups', name), 'PKpacked')
        return { name, files: 2, bytes: 8, configOnly }
      },
    },
    backupPushLib: {
      redact: (s, sec) => String(s).split(sec).join('***'),
      pushBackup: async (_r, opts) => {
        if (failPush) throw new Error('上传失败 dav-password-secret gitee-secret-token')
        pushed.push(opts)
        return { ok: true, name: opts.sourceName, message: '已上传 ' + opts.sourceName }
      },
      listWebdavBackups: async () => ({ ok: true, files: ['aurabot-config-20261215-1200.zip'] }),
    },
  })

  // 1) WebDAV pack:true + configOnly:true 串行打包并推送
  const p1 = (await env.call('/backup/push', {
    method: 'POST',
    body: { pack: true, configOnly: true },
    remoteAddress: '198.51.100.10',
  })).ret
  assert.equal(p1.ok, true)
  assert.equal(p1.pack, true)
  assert.equal(p1.configOnly, true)
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(pushed.length, 1)
  assert.equal(pushed[0].sourceName, 'aurabot-config-20261215-1200.zip')

  const listOk = (await env.call('/backup/remote/list')).ret
  assert.equal(listOk.ok, true)
  assert.deepEqual(listOk.files, ['aurabot-config-20261215-1200.zip'])

  // 2) 指定已有包推送（第 2 次，同 IP 在 2/分额度内）
  writeFileSync(join(env.dir, 'backups', 'aurabot-backup-20261215-1100.zip'), 'PKfull')
  failPush = true
  const p2 = (await env.call('/backup/push', {
    method: 'POST',
    body: { name: 'aurabot-backup-20261215-1100.zip' },
    remoteAddress: '198.51.100.10',
  })).ret
  assert.equal(p2.ok, true)
  await new Promise((r) => setTimeout(r, 30))
  const bk = (await env.call('/backups')).ret
  assert.equal(bk.pushJob.ok, false)
  assert.doesNotMatch(bk.pushJob.error, /dav-password-secret|gitee-secret-token/)

  // 3) 第 3 次触发限流 429
  const limited = (await env.call('/backup/push', {
    method: 'POST',
    body: { pack: true },
    remoteAddress: '198.51.100.10',
  })).ret
  assert.equal(limited.code, 429)

  // 4) 切到 Gitee：拒绝 configOnly、拒绝非最新包、/remote/list 回 400
  failPush = false
  env.setCfg({
    ...env.getCfg(),
    backup: {
      remote: {
        enabled: true,
        provider: 'gitee',
        owner: 'o',
        repo: 'r',
        token: 'gitee-secret-token',
      },
    },
  })
  writeFileSync(join(env.dir, 'backups', 'aurabot-backup-20261215-1300.zip'), 'PKnewer')
  const giteeCfgOnly = (await env.call('/backup/push', {
    method: 'POST',
    body: { pack: true, configOnly: true },
    remoteAddress: '198.51.100.11',
  })).ret
  assert.equal(giteeCfgOnly.ok, false)
  assert.equal(giteeCfgOnly.code, 400)

  const giteeStale = (await env.call('/backup/push', {
    method: 'POST',
    body: { name: 'aurabot-backup-20261215-1100.zip' },
    remoteAddress: '198.51.100.11',
  })).ret
  assert.equal(giteeStale.ok, false)
  assert.equal(giteeStale.code, 400)

  const giteeList = (await env.call('/backup/remote/list')).ret
  assert.equal(giteeList.ok, false)
  assert.equal(giteeList.code, 400)

  // 5) 未配置好云备份返回 400
  env.setCfg({ ...env.getCfg(), backup: { remote: { provider: 'gitee', owner: '', repo: '', token: '' } } })
  const unconfigured = (await env.call('/backup/push', {
    method: 'POST',
    body: { pack: true },
    remoteAddress: '198.51.100.12',
  })).ret
  assert.equal(unconfigured.ok, false)
  assert.equal(unconfigured.code, 400)
})

test('GET /backup/download 开关门禁、文件名/符号链接防护、鉴权/429、HEAD/Range 与真实 HTTP 流式传输', async (t) => {
  const env = makeEnv(t, { allowBackupDownload: false })
  const payload = Buffer.from('PK\x03\x040123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ')
  const fileName = 'aurabot-backup-20261215-1400.zip'
  writeFileSync(join(env.dir, 'backups', fileName), payload)
  writeFileSync(join(env.dir, 'backups', 'incoming.zip'), payload)
  writeFileSync(join(env.dir, 'outside.zip'), payload)
  let symlinkCreated = false
  try {
    symlinkSync(join(env.dir, 'outside.zip'), join(env.dir, 'backups', 'aurabot-backup-20261215-9999.zip'))
    symlinkCreated = true
  } catch { /* Windows 无开发者权限可能不支持建符号链接，跳过该项 */ }

  // 1) 未鉴权返回真实 HTTP 401
  const noAuth = await env.call('/backup/download', {
    url: `/backup/download?name=${fileName}`,
    headers: { authorization: '' },
  })
  assert.equal(noAuth.res.statusCode, 401)

  // 2) 默认关闭返回 HTTP 403
  const closed = await env.call('/backup/download', {
    url: `/backup/download?name=${fileName}`,
  })
  assert.equal(closed.res.statusCode, 403)

  // 开启下载开关
  env.setAllowDownload(true)

  // 3) 非法文件名与符号链接防护
  const badPath = await env.call('/backup/download', { url: '/backup/download?name=../config.json' })
  assert.equal(badPath.res.statusCode, 400)

  const incoming = await env.call('/backup/download', { url: '/backup/download?name=incoming.zip' })
  assert.equal(incoming.res.statusCode, 400)

  const missing = await env.call('/backup/download', { url: '/backup/download?name=aurabot-backup-20261215-0000.zip' })
  assert.equal(missing.res.statusCode, 404)

  if (symlinkCreated) {
    const sym = await env.call('/backup/download', { url: '/backup/download?name=aurabot-backup-20261215-9999.zip' })
    assert.equal(sym.res.statusCode, 404)
  }

  // 4) 真实 node:http Server 验证流式传输、HEAD、Range 206 与 416、及超限 HTTP 429
  const routeEntry = env.routes.get('/backup/download')
  const srv = createServer((req, res) => {
    void routeEntry.handler(req, res)
  })
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => srv.close(resolve)))
  const baseUrl = `http://127.0.0.1:${srv.address().port}`
  const auth = { authorization: 'Bearer tok' }

  const rGet = await fetch(`${baseUrl}/backup/download?name=${fileName}`, { headers: auth })
  assert.equal(rGet.status, 200)
  assert.equal(rGet.headers.get('content-type'), 'application/zip')
  assert.equal(rGet.headers.get('content-disposition'), `attachment; filename="${fileName}"`)
  assert.equal(rGet.headers.get('cache-control'), 'no-store')
  assert.equal(rGet.headers.get('accept-ranges'), 'bytes')
  assert.deepEqual(Buffer.from(await rGet.arrayBuffer()), payload)

  const rHead = await fetch(`${baseUrl}/backup/download?name=${fileName}`, { method: 'HEAD', headers: auth })
  assert.equal(rHead.status, 200)
  assert.equal(rHead.headers.get('content-length'), String(payload.length))
  assert.equal((await rHead.arrayBuffer()).byteLength, 0)

  const rRange = await fetch(`${baseUrl}/backup/download?name=${fileName}`, {
    headers: { ...auth, range: 'bytes=4-13' },
  })
  assert.equal(rRange.status, 206)
  assert.equal(rRange.headers.get('content-range'), `bytes 4-13/${payload.length}`)
  assert.deepEqual(Buffer.from(await rRange.arrayBuffer()), payload.subarray(4, 14))

  const r416 = await fetch(`${baseUrl}/backup/download?name=${fileName}`, {
    headers: { ...auth, range: `bytes=${payload.length + 10}-` },
  })
  assert.equal(r416.status, 416)
  assert.equal(r416.headers.get('content-range'), `bytes */${payload.length}`)

  // 前面在真实 HTTP server 已发了 4 次请求；再发 2 次凑满 6/分，第 7 次必触发真实 HTTP 429
  await fetch(`${baseUrl}/backup/download?name=${fileName}`, { method: 'HEAD', headers: auth })
  await fetch(`${baseUrl}/backup/download?name=${fileName}`, { method: 'HEAD', headers: auth })
  const r429 = await fetch(`${baseUrl}/backup/download?name=${fileName}`, { headers: auth })
  assert.equal(r429.status, 429)
  assert.equal((await r429.json()).code, 429)
})
