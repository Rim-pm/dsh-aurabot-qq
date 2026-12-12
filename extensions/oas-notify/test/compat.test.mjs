// 宿主降级与规范一致性测试：验证无 mobile-console / api.core / memory 时的原版宿主兼容，以及清单与文档去耦合。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import mod from '../index.mjs'
import { mountOasAppRoutes } from '../lib/app-routes.mjs'

const EXT_ROOT = fileURLToPath(new URL('../', import.meta.url))

test('原版 Aurabot 宿主兼容：缺少 mobile-console / core / saveSettings / memory 时完整降级运行', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'oas-compat-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const reg = { commands: [], routes: new Map(), events: {}, every: [], later: [] }
  const sent = []
  const st = { ...mod.defaults, mode: 'persona' }
  const api = {
    id: 'oas-notify',
    settings: () => st,
    config: () => ({ ownerQQ: '10001' }),
    dataDir: (...parts) => {
      const target = join(dir, ...parts)
      mkdirSync(parts.length ? dirname(target) : target, { recursive: true })
      return target
    },
    log: { info() {}, warn() {}, error() {}, debug() {} },
    command: (cmd) => reg.commands.push(cmd),
    route: (path, handler) => reg.routes.set(path, handler),
    on: (ev, fn) => { (reg.events[ev] ||= []).push(fn) },
    every: (ms, fn) => { reg.every.push({ ms, fn }); return () => {} },
    later: (ms, fn) => { reg.later.push({ ms, fn }); return () => {} },
    sendText: async (chatId, text) => sent.push({ chatId, text }),
    use: () => null,
  }

  const exp = mod.setup(api)
  assert.equal(reg.commands.length, 1)
  assert.equal(reg.routes.has('/notify'), true)
  assert.equal(reg.routes.has('/test'), true)
  assert.equal(reg.every.length, 2)
  assert.equal(reg.later.length, 1)

  // 无 api.core.http 时，/notify 与 /test 仍能读取 req.body 并在无 ask 时回退原文发送
  const notifyRes = await reg.routes.get('/notify')({
    body: { instance: '御魂1', task: 'Orochi', kind: 'error', content: '原版降级测试', eventId: 'compat-1' },
  })
  assert.equal(notifyRes.ok, true)
  assert.equal(notifyRes.action, 'send')
  assert.equal(sent.length, 1)
  assert.match(sent[0].text, /原版降级测试/)

  const testRes = await reg.routes.get('/test')()
  assert.equal(testRes.ok, true)
  assert.equal(testRes.pushed, true)
  assert.doesNotMatch(sent[1].text, /RimBot/)

  // 无 api.isOwner 时回退 config.ownerQQ；返回 { handled: true, noMemory: true }（原版作为真值照常接管）
  const nlRes = await reg.events.message[0]({
    kind: 'private',
    userId: '10001',
    chatId: 'private:10001',
    text: 'OAS 最近报错',
  })
  assert.deepEqual(nlRes, { handled: true, noMemory: true })
  assert.equal(sent.length, 3)

  // 命令路由工作正常
  assert.match(await exp.handleCommand('help', { chatId: 'private:10001', userId: '10001' }), /\/oas status/)
})

test('mountOasAppRoutes：无 mobile-console 返回 false；有 mobile-console 时反向挂载全部 10 条 App 路由并支持乱序启动与销毁注销', () => {
  assert.equal(mountOasAppRoutes({ use: () => null }, {}), false)

  const mounted = []
  const unregistered = []
  const listeners = {}
  const disposes = []
  let mc = null

  const fakeApi = {
    use: (id) => (id === 'mobile-console' ? mc : null),
    on: (ev, fn) => { (listeners[ev] ||= []).push(fn) },
    onDispose: (fn) => disposes.push(fn),
  }
  const deps = {
    dataDir: '',
    settings: () => ({}),
    ownerQQ: () => '',
    fetchStatus: async () => null,
    fetchConfigList: async () => [],
    applyInstancePolicy: (x) => x,
    catalog: () => [],
    controlAction: async () => ({ ok: true }),
    muteAlert: () => ({ ok: true }),
    unmuteAlert: () => ({ ok: true }),
  }

  // 先启动 oas-notify，后启动 mobile-console：通过 module/start 自动补挂
  assert.equal(mountOasAppRoutes(fakeApi, deps), false)
  mc = {
    registerNamespace: (ns, defs, meta) => { mounted.push({ ns, meta, paths: defs.map((d) => d.path) }) },
    unregisterNamespace: (ns) => unregistered.push(ns),
  }
  for (const fn of listeners['module/start'] || []) fn('mobile-console')

  assert.equal(mounted.length, 1)
  assert.equal(mounted[0].ns, 'oas')
  assert.equal(mounted[0].meta.moduleId, 'oas-notify')
  assert.deepEqual(mounted[0].paths, [
    '/overview', '/status', '/alerts', '/stats', '/settings',
    '/mute', '/unmute', '/control/catalog', '/control', '/actions',
  ])

  for (const fn of disposes) fn()
  assert.deepEqual(unregistered, ['oas'])
})

test('规范一致性：module.json / package.json / index.mjs 版本与元数据一致，且不含个人 fork 残留文案', () => {
  const pkg = JSON.parse(readFileSync(join(EXT_ROOT, 'package.json'), 'utf8'))
  const manifest = JSON.parse(readFileSync(join(EXT_ROOT, 'module.json'), 'utf8'))
  assert.equal(existsSync(join(EXT_ROOT, 'LICENSE')), true)
  assert.equal(manifest.id, mod.id)
  assert.equal(manifest.version, mod.version)
  assert.equal(pkg.version, mod.version)
  assert.equal(manifest.api, mod.api)
  assert.deepEqual(manifest.capabilities, ['network', 'filesystem', 'process', 'plugin-config', 'plugin-internals'])

  const filesToCheck = [
    'index.mjs',
    'panel.js',
    'README.md',
    'module.json',
    'package.json',
    'scripts/install.mjs',
    'lib/alerts.mjs',
    'lib/app-data.mjs',
    'lib/app-routes.mjs',
    'lib/client.mjs',
    'lib/constants.mjs',
    'lib/control.mjs',
    'lib/format.mjs',
    'lib/handlers.mjs',
    'lib/store.mjs',
    'lib/utils.mjs',
    'lib/watch.mjs',
  ]
  for (const rel of filesToCheck) {
    const text = readFileSync(join(EXT_ROOT, rel), 'utf8')
    assert.equal(/\bRimBot\b/i.test(text), false, `${rel} 不应再出现 RimBot 字样`)
  }
})
