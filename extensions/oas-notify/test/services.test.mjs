// 领域服务层独立单测：零 api / api.core 耦合，仅通过显式回调与 store 测试 client / alerts / watch / control。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createOasStore } from '../lib/store.mjs'
import { createOasClient } from '../lib/client.mjs'
import { createAlertService } from '../lib/alerts.mjs'
import { createWatchService } from '../lib/watch.mjs'
import { createControlService } from '../lib/control.mjs'

function makeStore(t) {
  const dir = mkdtempSync(join(tmpdir(), 'oas-svc-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(dir, { recursive: true })
  return { dir, store: createOasStore({ dataDir: (...parts) => join(dir, ...parts) }) }
}

test('client：baseUrl 优先级（显式 > deploy.yaml > 默认）、策略不可变与实例白名单', async (t) => {
  const { dir, store } = makeStore(t)
  mkdirSync(join(dir, 'oas', 'config'), { recursive: true })
  writeFileSync(join(dir, 'oas', 'config', 'deploy.yaml'), 'WebuiHost: 127.0.0.1\nWebuiPort: 23456\n')
  writeFileSync(store.policyFile, JSON.stringify({
    instances: {
      只读号: { actions: [] },
      隐藏号: { hidden: true },
    },
  }))

  let st = { baseUrl: 'http://10.0.0.2:9000/', oasDir: join(dir, 'oas'), instances: '御魂1，御魂2\n只读号' }
  const seenUrls = []
  const client = createOasClient({
    settings: () => st,
    readPolicyMap: store.readPolicyMap,
    fetchImpl: async (url) => {
      seenUrls.push(url)
      return { ok: true, json: async () => ({ ok: true }) }
    },
  })

  await client.fetchStatus()
  st = { baseUrl: '', oasDir: join(dir, 'oas'), instances: '' }
  await client.fetchStatus()
  st = { baseUrl: '', oasDir: '', instances: '' }
  await client.fetchStatus()

  assert.deepEqual(seenUrls, [
    'http://10.0.0.2:9000/home/status',
    'http://127.0.0.1:23456/home/status',
    'http://127.0.0.1:22288/home/status',
  ])

  const src = [{ name: '只读号', state: 'inactive' }, { name: '隐藏号', state: 'inactive' }]
  const out = client.applyInstancePolicy(src)
  assert.notEqual(out, src)
  assert.notEqual(out[0], src[0])
  assert.deepEqual(out[0].actions, [])
  assert.equal('actions' in src[0], false)
  assert.equal(out[1].hidden, true)

  st = { instances: '御魂1，御魂2' }
  assert.equal(client.allowedInstance('御魂1'), true)
  assert.equal(client.allowedInstance('御魂3'), false)
})

test('alerts：无 ask 回调或异常时回退原文，跨午夜静默时段仅压 info/warning', async (t) => {
  const { store } = makeStore(t)
  const sent = []
  let st = { mode: 'persona', dedupeSec: 0, quietFrom: '', quietTo: '' }
  const alerts = createAlertService({
    settings: () => st,
    store,
    mainMode: () => 'on',
    routeMode: () => 'qq',
    pushOn: () => true,
    targetChatId: () => 'private:10001',
    allowedInstance: () => true,
    sendText: async (chatId, text) => sent.push({ chatId, text }),
  })

  await alerts.handleNotify({ instance: '御魂1', task: 'Orochi', kind: 'error', content: '卡住了' })
  assert.equal(sent.length, 1)
  assert.match(sent[0].text, /【OAS·错误】御魂1 · Orochi/)

  const h = new Date().getHours()
  const from = `${String(h).padStart(2, '0')}:00`
  const to = `${String((h + 23) % 24).padStart(2, '0')}:00`
  st = { mode: 'direct', dedupeSec: 0, quietFrom: from, quietTo: to }
  const quietInfo = await alerts.handleNotify({ instance: '御魂1', kind: 'info', content: '普通提示' })
  assert.equal(quietInfo.quiet, true)
  const loudFatal = await alerts.handleNotify({ instance: '御魂1', kind: 'fatal', content: '崩溃' })
  assert.equal(loudFatal.action, 'send')
  assert.equal(sent.length, 2)
})

test('watch：watchSec=0 退避上限 900s，watchSec>0 上限 21600s，恢复即清零退避', async (t) => {
  const { store } = makeStore(t)
  let st = { watchSec: 0, doneNotify: true, watchRecover: true }
  let shouldFail = true
  let calls = 0
  const watch = createWatchService({
    settings: () => st,
    store,
    mainMode: () => 'on',
    fetchStatus: async () => {
      calls++
      if (shouldFail) throw new Error('offline')
      return { instances: [{ name: '御魂1', state: 'running', runningTask: 'Exploration' }] }
    },
    handleNotify: async () => ({ ok: true }),
  })

  let now = 10_000
  for (let i = 0; i < 6; i++) {
    await watch.tickWatch(now)
    now += 1_000_000
  }
  assert.equal(calls, 6)
  // 连续失败 6 次：60 * 2^6 = 3840s，但 watchSec=0 时封顶 900s
  await watch.tickWatch(now - 1_000_000 + 899_000)
  assert.equal(calls, 6)
  shouldFail = false
  await watch.tickWatch(now - 1_000_000 + 900_000)
  assert.equal(calls, 7)

  // 连上后退避清零，恢复按 watchSec（60s）轮询
  st = { watchSec: 60, doneNotify: true, watchRecover: true }
  await watch.tickWatch(now - 1_000_000 + 960_000)
  assert.equal(calls, 8)
})

test('control：restart 停失败即短路、确认校验 chat/user/超时、无 addMemoryEvent 静默跳过', async (t) => {
  const { store } = makeStore(t)
  const spawned = []
  const spawnFn = (command, args) => {
    const child = new EventEmitter()
    child.stdout = new EventEmitter()
    child.stderr = new EventEmitter()
    spawned.push({ command, args })
    setImmediate(() => {
      if (args[0] === 'stop') {
        child.stderr.emit('data', 'stop failed')
        child.emit('close', 1)
      } else {
        child.emit('close', 0)
      }
    })
    return child
  }
  const control = createControlService({
    settings: () => ({ memoryMode: 'daily', summaryAt: '00:00', controlTimeoutSec: 30 }),
    store,
    controlOn: () => true,
    fetchConfigList: async () => ['御魂1'],
    readPolicyMap: store.readPolicyMap,
    spawnFn,
  })

  const res = await control.controlAction('restart', { instances: ['御魂1'] }, { source: 'qq' })
  assert.equal(res.ok, false)
  assert.equal(spawned.length, 1, 'stop 失败后不再继续执行 start')
  assert.match(res.results[0].message, /停止失败/)

  // 触发一条成功的 action 供 tickSummary 汇总，但没传 addMemoryEvent，应安全返回空串
  await control.controlAction('backend-status', {}, { source: 'app' })
  assert.equal(await control.tickSummary(Date.now()), '')

  const msg = control.pendingConfirmOf('stop', ['御魂1'], { chatId: 'private:1', userId: '1' })
  const token = /\d{6}/.exec(msg)[0]
  assert.match(control.takeConfirm('000000', { chatId: 'private:1', userId: '1' }).error, /确认码不对/)
  assert.match(control.takeConfirm(token, { chatId: 'group:2', userId: '1' }).error, /发起命令的聊天/)
  assert.match(control.takeConfirm(token, { chatId: 'private:1', userId: '2' }).error, /发起命令的人/)
  assert.deepEqual(control.takeConfirm(token, { chatId: 'private:1', userId: '1' }), { action: 'stop', instances: ['御魂1'] })

  control.pendingConfirmOf('stop', ['御魂1'], { chatId: 'private:1', userId: '1' })
  store.state.pendingConfirm.at = Date.now() - 31_000
  assert.match(control.takeConfirm(store.state.pendingConfirm.token, { chatId: 'private:1', userId: '1' }).error, /确认超时/)
})
