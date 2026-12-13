import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { createUpdateApplier, downloadV2, installV2, reloadAuraBot, linkInstallOf, selectedMirrors, updatePlan, updateReporter } from '../src/core/update.js'

// 安装前会检查 V2 数据目录，这里指向一个空的临时目录，不读开发机上的真实数据。
const dataRoot = mkdtempSync(join(tmpdir(), 'aurabot-update-data-'))
process.env.AURABOT_DATA_DIR = dataRoot
process.on('exit', () => rmSync(dataRoot, { recursive: true, force: true }))

const pkg = { name: 'dsh-aurabot-qq', version: '1.3.2' }
const plan = { ok: true, newer: true, ...updatePlan({ latest: '2.0.0-beta.30', mirror: selectedMirrors({ mirror: 'ghfast' })[0] }) }
const body = { confirm: true, heldMs: 5000, version: plan.latest, mirror: plan.mirror }

test('只安装明确确认且二次检查一致的版本和镜像，拒绝并发及重复安装', async () => {
  let installs = 0
  const apply = createUpdateApplier({
    check: async ({ force, confirmedMirror }) => {
      assert.equal(force, true)
      assert.equal(confirmedMirror, body.mirror)
      return plan
    },
    install: async (actual) => { installs++; assert.equal(actual, plan); return { ok: true } },
  })
  assert.equal((await apply({})).ok, false)
  for (const heldMs of [undefined, 0, 4999, '5000']) {
    assert.match((await apply({ ...body, heldMs })).message, /长按 5 秒/)
  }
  assert.equal((await apply({ ...body, confirm: false })).ok, false)
  assert.equal((await apply({ ...body, version: '2.0.0' })).ok, false)
  assert.equal(installs, 0)
  const first = apply({ ...body, installUrl: 'https://untrusted.test/x.tgz' })
  assert.equal((await apply(body)).ok, false)
  assert.match((await first).message, /重启 DSH.*备份后迁移/)
  assert.equal((await apply(body)).ok, true)
  assert.equal(installs, 1)
})

test('使用已确认的镜像，严格跳过构建脚本；安装失败可重试，不能降级直连', async () => {
  const calls = []
  const manager = {
    listBundles: async () => [{ ...pkg, installed: true, availability: 'profile', version: calls.length ? plan.latest : pkg.version }],
  }
  const runCli = async (args) => {
    calls.push(args)
    return calls.length === 1 ? { ok: false, message: 'ERR_PNPM_IGNORED_BUILDS' } : { ok: true }
  }
  const apply = createUpdateApplier({
    check: async () => plan,
    install: (plan, report) => installV2({ pkg, manager, plan, report, runCli, prepare: async () => plan.installUrl }),
  })
  assert.equal((await apply(body)).ok, false)
  assert.equal(apply.progress().phase, 'failed')
  assert.deepEqual(calls, [['plugin', '--profile', plan.args[2], 'add', plan.installUrl, '--ignore-scripts', '--reporter=ndjson']])
  assert.equal((await apply(body)).ok, true)
  assert.equal(calls.length, 2)
  assert.equal(apply.progress().phase, 'done')
})

test('CLI 成功后核对版本与运行文件，保护 link 安装', async (t) => {
  const profileDir = mkdtempSync(join(tmpdir(), 'aurabot-cli-'))
  t.after(() => rmSync(profileDir, { recursive: true, force: true }))
  const dir = join(profileDir, 'node_modules', pkg.name)
  mkdirSync(join(dir, 'lib/packages/app'), { recursive: true })
  mkdirSync(join(dir, 'dist'), { recursive: true })
  const runCli = async (args) => { assert.deepEqual(args, [...plan.args, '--reporter=ndjson']); return { ok: true } }
  const install = () => installV2({ pkg, profileDir, plan, runCli, prepare: async () => plan.installUrl })
  writeFileSync(join(dir, 'package.json'), JSON.stringify(pkg))
  assert.equal((await install()).ok, false)
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ ...pkg, version: plan.latest }))
  assert.equal((await install()).ok, false)
  for (const file of ['index.mjs', 'lib/packages/app/index.js', 'dist/client.js', 'cordis.patch.yml']) writeFileSync(join(dir, file), '')
  assert.equal((await install()).ok, true)
  writeFileSync(join(profileDir, 'package.json'), JSON.stringify({ dependencies: { [pkg.name]: 'link:dev' } }))
  assert.equal((await install()).ok, false)
})

test('解析实际下载字节、安装进度和缓存命中，不透传其他包和日志', () => {
  const events = []
  const line = updateReporter(plan.installUrl, (progress) => events.push(progress))
  const send = (name, fields) => line(JSON.stringify({ name: 'pnpm:' + name, packageId: plan.installUrl, ...fields }))
  line('not-json')
  send('fetching-progress', { packageId: 'other', size: 200, status: 'started' })
  send('package-manifest', { private: 'secret' })
  assert.equal(events.length, 0)
  send('fetching-progress', { size: 32736103, status: 'started' })
  send('fetching-progress', { downloaded: 720018, status: 'in_progress' })
  assert.deepEqual(events.at(-1), { phase: 'download', total: 32736103, received: 720018 })
  send('progress', { status: 'found_in_store' })
  assert.equal(events.at(-1).phase, 'install')
  send('progress', { status: 'resolved' })
  send('stats', { added: 137 })
  send('progress', { status: 'imported' })
  assert.deepEqual(events.at(-1), { phase: 'install', packages: 137, added: 1, resolved: 1 })
  send('stage', { stage: 'importing_done' })
  assert.equal(events.at(-1).phase, 'verify')
})

test('后台安装立即返回进度，轮询可恢复，重复请求不重复安装', async () => {
  let end
  const install = async (_, report) => {
    report({ phase: 'download', received: 101, total: 200 })
    return new Promise((resolve) => { end = resolve })
  }
  const apply = createUpdateApplier({ check: async () => plan, install })
  const response = await apply({ ...body, background: true })
  assert.equal(response.progress.busy, true)
  assert.equal(apply.progress().received, 101)
  assert.equal((await apply(body)).ok, false)
  end({ ok: true })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(apply.progress().busy, false)
  assert.equal(apply.progress().result.ok, true)
})

test('本地 link: 安装保护：读 profile package.json，只认 link: 依赖', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aurabot-update-link-'))
  try {
    const pkg = (dependencies) => { writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'profile', dependencies })) }
    pkg({ 'dsh-aurabot-qq': 'link:/home/ubuntu/work/dsh-aurabot-qq' })
    assert.equal(linkInstallOf({ profileDir: dir, packageName: 'dsh-aurabot-qq' }), 'link:/home/ubuntu/work/dsh-aurabot-qq')
    pkg({ 'dsh-aurabot-qq': 'github:aureth-labs/dsh-aurabot-qq#v1.2.0' })
    assert.equal(linkInstallOf({ profileDir: dir, packageName: 'dsh-aurabot-qq' }), '', '正常安装不能被 link 保护误判')
    pkg({})
    assert.equal(linkInstallOf({ profileDir: dir, packageName: 'dsh-aurabot-qq' }), '')
    assert.equal(linkInstallOf({ profileDir: '', packageName: 'dsh-aurabot-qq' }), '', '没有 profile 目录时按无保护处理')
    writeFileSync(join(dir, 'package.json'), '{bad json')
    assert.equal(linkInstallOf({ profileDir: dir, packageName: 'dsh-aurabot-qq' }), '', '坏 JSON 不能抛错中断更新')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('仅安装成功后调用宿主串行热重载，重载中保持忙碌，防止重复安装', async () => {
  const calls = []
  let installed = false
  const apply = createUpdateApplier({
    check: async () => plan,
    install: async () => ({ ok: installed }),
    reload: () => reloadAuraBot({
      runExclusive: async (fn) => { calls.push('lock'); return fn() },
      reconcileProfile: async (targets) => {
        calls.push(targets, apply.progress().phase, (await apply(body)).ok)
        return { pending: [] }
      },
    }),
  })
  assert.equal((await apply(body)).ok, false)
  assert.deepEqual(calls, [])
  installed = true
  const result = await apply(body)
  assert.equal(result.reloading, true)
  assert.doesNotMatch(result.message, /重启 DSH/)
  assert.deepEqual(calls, ['lock', ['aurabot'], 'reload', false])
})

test('热重载不支持、要求重启或出错时提示手动生效，保留安装成功状态', async () => {
  for (const reconcileProfile of [undefined, () => ({ restartReason: 'package-moved' }),
    () => ({ pending: [{ url: 'file:///profile/node_modules/dsh-aurabot-qq/index.mjs', reason: 'pending' }] }),
    () => { throw Error('unavailable') }]) {
    const apply = createUpdateApplier({
      check: async () => plan,
      install: async () => ({ ok: true }),
      reload: () => reloadAuraBot({ runExclusive: (fn) => fn(), reconcileProfile }),
    })
    const result = await apply(body)
    assert.equal(result.ok, true)
    assert.equal(result.restartRequired, true)
    assert.match(result.message, /重启 DSH.*备份后迁移/)
  }
})

test('镜像传输中断与依赖安装断网只重试各自子步，已下载的包复用', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'aurabot-retry-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  let downloads = 0, installs = 0
  const retries = []
  const result = await installV2({
    pkg, plan, wait: async () => {},
    report: (p) => { if (p.retry) retries.push(p.retry) },
    prepare: (p, _, report) => downloadV2(p, dir, report, async (url) => {
      assert.equal(url, plan.installUrl)
      return new Response(++downloads === 1 ? 'partial' : gzipSync('package'))
    }),
    runCli: async (args) => {
      assert.ok(args[4].endsWith('aurabot-' + plan.latest + '.tgz'))
      return ++installs === 1 ? { ok: false, output: 'ECONNRESET' } : { ok: true }
    },
  })
  assert.equal(result.ok, true)
  assert.deepEqual([downloads, installs, retries], [2, 2, [2, 2]])
})

test('持续断网重试有上限，下载失败不会安装或重载', async () => {
  let calls = 0
  await assert.rejects(installV2({
    pkg, plan, wait: async () => {}, runCli: () => assert.fail(),
    prepare: async () => { calls++; throw Error('fetch failed') },
  }), /fetch failed/)
  assert.equal(calls, 3)
})
