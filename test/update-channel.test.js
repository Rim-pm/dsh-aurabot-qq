import { test } from 'node:test'
import assert from 'node:assert/strict'
import { compareVersions, createUpdateChecker } from '../src/core/update.js'

const pkg = { name: 'dsh-aurabot-qq', version: '1.3.2', repository: 'https://github.com/aureth-labs/dsh-aurabot-qq' }
const latest = '2.0.0-beta.30'
const manifest = 'https://github.com/aureth-labs/dsh-aurabot/releases/download/v2-development/latest.json'
const asset = 'https://github.com/aureth-labs/dsh-aurabot/releases/download/v' + latest + '/aurabot-' + latest + '.tgz'
const archive = () => new Response(new Uint8Array([31, 139, 8]), { status: 206 })
const valid = (url) => url.endsWith('.tgz') ? archive() : Response.json({ name: pkg.name, version: latest })

test('版本比较：beta < rc < 正式版', () => {
  assert.ok(compareVersions('1.2.0-rc.1', '1.2.0-beta.9') > 0)
  assert.ok(compareVersions('1.2.0-beta.2', '1.2.0-beta.1') > 0)
  assert.ok(compareVersions('1.2.0-rc.2', '1.2.0-rc.1') > 0)
  assert.ok(compareVersions('1.2.0', '1.2.0-rc.9') > 0)
  assert.equal(compareVersions('1.2.0-beta.1', '1.2.0-beta.1'), 0)
})

test('V1 正式版能看到 V2 预览版，清单和可安装包均来自指定镜像', async () => {
  const calls = []
  const check = createUpdateChecker({
    pkg, settings: () => ({ unstable: false, mirror: 'gh-proxy' }),
    fetchImpl: async (url, init) => {
      calls.push(url)
      assert.equal(init.redirect, 'error')
      if (url.endsWith('.tgz')) assert.equal(init.headers.Range, 'bytes=0-2')
      return valid(url)
    },
  })
  const r = await check()
  assert.equal(r.newer, true)
  assert.equal(r.autoPrompt, false)
  assert.equal(r.latest, latest)
  assert.equal(r.installUrl, 'https://gh-proxy.com/' + asset)
  assert.match(calls[0], /\?t=\d+$/)
  assert.deepEqual([calls[0].split('?')[0], ...calls.slice(1)], ['https://gh-proxy.com/' + manifest, r.installUrl])
})

test('V2 始终允许手动升级，只有从 2.0.1 起的正式版会主动弹窗', async () => {
  for (const [version, autoPrompt] of [
    ['2.0.0-beta.34', false], ['2.0.0', false], ['2.0.1-rc.1', false],
    ['2.0.1', true], ['2.0.2', true], ['2.1.0-alpha.1', false],
    ['2.1.0-beta.1', false], ['2.10.0', true],
  ]) {
    const check = createUpdateChecker({
      pkg, settings: () => ({ mirror: 'ghfast' }),
      fetchImpl: async (url) => url.endsWith('.tgz') ? archive() : Response.json({ ...pkg, version }),
    })
    const result = await check()
    assert.equal(result.newer, true, version)
    assert.equal(result.autoPrompt, autoPrompt, version)
    assert.equal(result.latest, version)
    const confirmed = await check({ force: true, confirmedMirror: result.mirror })
    assert.equal(confirmed.newer, true)
    assert.equal(confirmed.autoPrompt, autoPrompt)
    assert.equal(confirmed.installUrl, result.installUrl)
  }
})

test('并行检测只接受同时通过清单和包检查的镜像，取消未完成的请求', async () => {
  const seen = []
  let cancelled = false
  const check = createUpdateChecker({
    pkg, settings: () => ({ proxies: ['ghproxy', 'ghfast', 'llkk'] }),
    fetchImpl: async (url, { signal }) => {
      seen.push(url)
      if (url.startsWith('https://gh.llkk.cc/')) return new Promise((_, reject) => {
        signal.addEventListener('abort', () => { cancelled = true; reject(signal.reason) })
      })
      if (url === 'https://gh-proxy.com/' + asset) return new Response('HTML')
      return valid(url)
    },
  })
  assert.equal((await check()).mirror, 'https://ghfast.top/')
  assert.equal(cancelled, true)
  assert.equal(seen.length, 5)
  assert.ok(seen.every((url) => /^https:\/\/(gh-proxy\.com|ghfast\.top|gh\.llkk\.cc)\/https:/.test(url)))
})

test('镜像全部失败、无效包名、非 V2、无发布包和伪装的错误页面都不提示安装', async () => {
  for (const response of [
    () => { throw Error('timeout') },
    () => Response.json({ name: 'other', version: latest }),
    () => Response.json({ ...pkg }),
    () => Response.json({ name: pkg.name, version: '2.0.0/../../bad' }),
    (url) => url.endsWith('.tgz') ? new Response(null, { status: 404 }) : valid(url),
    (url) => url.endsWith('.tgz') ? new Response('html') : valid(url),
  ]) {
    const seen = []
    const r = await createUpdateChecker({ pkg, fetchImpl: async (url) => { seen.push(url); return response(url) } })()
    assert.equal(r.ok, false)
    assert.equal(r.installUrl, undefined)
    assert.ok(seen.length > 1)
    assert.ok(seen.every((url) => url.includes('/https://')))
  }
})

test('并发合并，缓存按镜像选择隔离，支持强制重试，确认时不能注入外部镜像', async () => {
  let mirror = 'ghfast'
  let calls = 0
  const check = createUpdateChecker({
    pkg, settings: () => ({ mirror }), fetchImpl: async (url) => { calls++; return valid(url) },
  })
  await Promise.all([check(), check()])
  await check()
  assert.equal(calls, 2)
  await check({ force: true })
  assert.equal(calls, 4)
  mirror = 'ghproxy'
  assert.equal((await check()).mirror, 'https://gh-proxy.com/')
  assert.equal((await check({ confirmedMirror: 'https://elsewhere.test/' })).ok, false)
  assert.equal(calls, 6)
})

test('多个镜像清单有缓存差异时只安装最高版本', async () => {
  const check = createUpdateChecker({
    pkg, settings: () => ({ proxies: ['ghfast', 'ghproxy'] }),
    fetchImpl: async (url) => {
      if (url.includes('gh-proxy.com')) return Response.json({ ...pkg, version: '2.0.0-beta.29' })
      return valid(url)
    },
  })
  const result = await check()
  assert.equal(result.latest, latest)
  assert.equal(result.mirror, 'https://ghfast.top/')
  assert.equal((await check({ confirmedMirror: 'https://gh-proxy.com/' })).ok, false)
})

test('旧镜像的 Beta 和 Canvas 不能盖过 Dive，Dive 后可识别 E 系列', async () => {
  const versions = ['2.0.0-beta.67', '2.0.0-canvas.8', '2.0.0-dive.1', '2.0.0-echo.1']
  for (let i = 1; i < versions.length; i++) {
    const check = createUpdateChecker({
      pkg, settings: () => ({ proxies: ['ghproxy', 'ghfast'] }),
      fetchImpl: async url => url.endsWith('.tgz') ? archive() : Response.json({
        name: pkg.name, version: versions[url.startsWith('https://ghfast.top/') ? i : i - 1],
      }),
    })
    assert.equal((await check()).latest, versions[i])
  }
})
