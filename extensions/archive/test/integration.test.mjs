// 端到端集成测试：在真实 src/host.js 宿主下安装 extensions/archive，
// 验证旧配置迁移、旧核心 /archive/* 路由已清除、面板安全边界、密钥脱敏、panel.js 编译与远端 Pull 放行。

import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = fileURLToPath(new URL('../../../', import.meta.url))
const OWNER = '10000001'
const BOT = '20000002'

let dataDir, fake, api

function installExt(id, destRoot) {
  const src = join(REPO, 'extensions', id)
  const dst = join(destRoot, 'modules', id)
  const copyDir = (s, d) => {
    if (!existsSync(s)) return
    mkdirSync(d, { recursive: true })
    for (const entry of readdirSync(s, { withFileTypes: true })) {
      const sf = join(s, entry.name)
      const df = join(d, entry.name)
      if (entry.isDirectory()) {
        if (entry.name === 'test' || entry.name === 'scripts' || entry.name === 'node_modules') continue
        copyDir(sf, df)
      } else if (entry.isFile() && !/\.test\.m?js$/.test(entry.name)) {
        copyFileSync(sf, df)
      }
    }
  }
  copyDir(src, dst)
}

before(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'aurabot-archive-e2e-'))
  process.env.AURABOT_DATA_DIR = dataDir
  process.env.AURABOT_WORKSPACE = join(dataDir, 'ws')
  mkdirSync(join(dataDir, 'ws'), { recursive: true })
  // 写入遗留 backup.archive 配置，验证首次加载无损迁移到 ext.archive
  writeFileSync(join(dataDir, 'config.json'), JSON.stringify({
    enabled: true,
    dryRun: true,
    setupDone: true,
    botQQ: BOT,
    ownerQQ: OWNER,
    allow: { private: [OWNER], groups: [] },
    snowluma: { autoStart: false, autoAttach: false, dir: join(dataDir, 'no-snowluma') },
    voice: { engine: 'windows', autoChance: 0 },
    stickers: { autoChance: 0 },
    backup: { archive: { autoRun: true, time: '04:20' } },
    ext: { archive: { syncToken: 'ext-secret-1234', mode: 'both' } },
  }))
  installExt('archive', dataDir)

  const { createFakeDsh } = await import('../../../test/helpers/fake-dsh.js')
  fake = createFakeDsh({ brain: async () => '嗯' })
  fake.ctx.webServer.port = 5099
  const host = await import('../../../src/host.js')
  api = host.apply(fake.ctx)
  await api.ready.catch(() => {})
})

after(async () => {
  try { fake?.dispose() } catch {}
  if (dataDir) rmSync(dataDir, { recursive: true, force: true })
})

test('核心 /archive/* 已清除，旧 backup.archive 无损迁移到 ext.archive，syncToken 严格脱敏', async () => {
  // 核心 DEFAULTS / normalize({}) 不再包含 backup.archive；已有配置文件中的老字段无损保留并迁移到 ext.archive
  const { DEFAULTS, normalize } = await import('../../../src/core/config.js')
  assert.equal(DEFAULTS.backup?.archive, undefined)
  assert.equal(normalize({}).backup?.archive, undefined)
  const cfg = api.getConfig()
  assert.equal(cfg.ext?.archive?.autoRun, true)
  assert.equal(cfg.ext?.archive?.time, '04:20')

  // 旧内核 /archive/* 路由已不存在（未注册到 webServer，落入 mods.handle 返回 ok:false）
  assert.equal(fake.routes.has('/aurabot/api/archive/state'), false)
  const oldRoute = await fake.call('/archive/state')
  assert.equal(oldRoute.json().ok, false)

  // /state 脱敏检查：publicConfig 与 /ext/archive/state 均不能泄露 syncToken 明文
  const pubCfg = await fake.call('/state')
  assert.equal(pubCfg.json().config?.ext?.archive?.syncToken, '')

  const stLocal = await fake.call('/ext/archive/state')
  assert.equal(stLocal.status, 200)
  assert.equal(stLocal.json().ok, true)
  assert.equal(stLocal.json().config.syncTokenSet, true)
  assert.equal(stLocal.json().config.syncToken, undefined)

  // panel.js 可正常拉取并编译
  const panelRes = await fake.call('/modules/panel?id=archive')
  assert.equal(panelRes.status, 200)
  const panelCode = readFileSync(join(REPO, 'extensions', 'archive', 'panel.js'), 'utf8')
  assert.doesNotThrow(() => new Function('React', 'h', 'ui', 'call', 'toast', panelCode))
})

test('安全边界：/ext/archive/state 远端 403，/ext/archive/sync/* 远端带 Bearer + 恶意 Host 放行', async () => {
  const remoteAdmin = await fake.call('/ext/archive/state', null, {}, '203.0.113.9')
  assert.equal(remoteAdmin.status, 403)

  const remoteNoAuth = await fake.call('/ext/archive/sync/session', {}, { host: 'evil.example' }, '203.0.113.9')
  assert.equal(remoteNoAuth.status, 200)
  assert.equal(remoteNoAuth.json().code, 401)

  const remoteOk = await fake.call(
    '/ext/archive/sync/session',
    {},
    { host: 'evil.example', authorization: 'Bearer ext-secret-1234' },
    '203.0.113.9',
  )
  assert.equal(remoteOk.status, 200)
  assert.equal(remoteOk.json().ok, true)
  const sid = remoteOk.json().sessionId
  assert.ok(sid)

  const closed = await fake.call(
    '/ext/archive/sync/close',
    { sessionId: sid },
    { host: 'evil.example', authorization: 'Bearer ext-secret-1234' },
    '203.0.113.9',
  )
  assert.equal(closed.json().ok, true)
})
