// 扩展独立离线测试入口（bili-gzr v2.0.0）：零 __lib、零 ../../src/ 引用，不联网、不碰 QQ。
import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let mod, api, dynamics, judge, examples, seen, report, shots, vision, loginPause, util

before(async () => {
  process.env.AURABOT_DATA_DIR = mkdtempSync(join(tmpdir(), 'aurabot-bili-gzr-idx-'))
  mod = (await import('./index.mjs')).default
  api = await import('./lib/bili-api.mjs')
  dynamics = await import('./lib/dynamics.mjs')
  judge = await import('./lib/judge.mjs')
  examples = await import('./lib/examples.mjs')
  seen = await import('./lib/seen.mjs')
  report = await import('./lib/report.mjs')
  shots = await import('./lib/shots.mjs')
  vision = await import('./lib/vision.mjs')
  loginPause = await import('./lib/login-pause.mjs')
  util = await import('./lib/util.mjs')
})

test('模块定义：id / version / api / defaults / settings / panel', () => {
  assert.equal(mod.id, 'bili-gzr')
  assert.equal(mod.name, 'B站观察者')
  assert.equal(mod.version, '2.0.0')
  assert.equal(mod.api, 1)
  assert.equal(mod.panel, 'panel.js')
  assert.equal(mod.tab, undefined)
  assert.equal(typeof mod.setup, 'function')
  assert.equal(mod.defaults.enabled, false)
  assert.equal(mod.defaults.autoBrowse, true)
  assert.equal(mod.defaults.aiFilterLink, 'long')
  assert.equal(mod.defaults.aiFilterMaxChars, 3600)
  assert.equal('posture' in mod.defaults, false, '彻底清理 posture 死字段')
  assert.ok(mod.settings.some((s) => s.key === 'sessdata' && s.type === 'password'))
  assert.ok(mod.settings.some((s) => s.key === 'biliJct' && s.type === 'password'))
})

test('module.json 与入口声明一致', () => {
  const manifest = JSON.parse(readFileSync(new URL('./module.json', import.meta.url), 'utf8'))
  assert.equal(manifest.id, mod.id)
  assert.equal(manifest.version, mod.version)
  assert.equal(manifest.api, mod.api)
  assert.deepEqual(manifest.requires, [])
})

test('judge：parseVerdicts / salvage / pickImages / formatSummary / formatDigest', () => {
  const one = judge.parseVerdicts('```json\n[{"i":1,"keep":true,"level":3,"title":"新活动","points":["送十连"],"images":[1,1,2],"why":"有用"}]\n```', 1)
  assert.equal(one.length, 1)
  assert.deepEqual(one[0].images, [1, 2])

  const salvaged = judge.parseVerdicts('[{"i":1,"keep":true,"level":2,"title":"第一条"},{"i":2,"keep":true', 2)
  assert.equal(salvaged.length, 1)
  assert.equal(salvaged[0].title, '第一条')

  const item = { text: '正文', images: ['a.jpg', 'b.jpg', 'c.jpg'], url: 'https://www.bilibili.com/opus/1' }
  const text = judge.formatSummary(item, { name: '官号' }, { tag: '活动公告', title: '新活动', points: ['送十连'], images: [3] })
  assert.match(text, /^🎉 官号 · 活动公告\n新活动\n\n• 送十连$/)
  assert.doesNotMatch(text, /^\s*图1/m, '单条不再写图1占位行')

  const digest = judge.formatDigest({ name: '官号' }, [
    { item: { id: '10', images: ['a.jpg', 'b.jpg'], text: 'A' }, verdict: { level: 1, title: '普通' } },
    { item: { id: '11', images: ['c.jpg', 'd.jpg'], text: 'B' }, verdict: { level: 3, title: '重要' } },
  ])
  assert.equal(digest.images.length, 3, 'digest 最多 3 张图')
  assert.deepEqual(digest.images, ['a.jpg', 'c.jpg', 'd.jpg'], '高 level 占 2 个名额，图按正文顺序排')
  assert.match(digest.text, /^📢 官号 · 2 条新动态\n\n1\. 普通（附图1）\n\n2\. 重要（附图2–3）$/)
  assert.doesNotMatch(digest.text, /^\s*图\d+/m)
})

test('dynamics：parseTarget / resolveFilters / keepDynamic / compareId / formatDynamic', () => {
  assert.deepEqual(dynamics.parseTarget('https://space.bilibili.com/123456'), { mid: '123456' })
  assert.deepEqual(dynamics.parseTarget('https://t.bilibili.com/9876543210'), { dynId: '9876543210' })
  assert.deepEqual(dynamics.parseTarget('123456'), { ambiguous: '123456' })
  assert.equal(dynamics.compareId('9', '10'), -1)

  const f = dynamics.resolveFilters('forward lottery 广告')
  assert.equal(dynamics.keepDynamic({ kind: 'video', text: '' }, f), true)
  assert.equal(dynamics.keepDynamic({ forward: true }, f), false)
  assert.equal(dynamics.keepDynamic({ kind: 'word', text: '这是广告' }, f), false)
  assert.match(dynamics.formatDynamic({ kind: 'live', live: { status: 1, title: '开播啦' }, images: [] }, { name: 'UP' }), /开播了：开播啦/)
})

test('导出一致性：辅助库全量可用且独立', () => {
  assert.equal(typeof api.createBiliApi, 'function')
  assert.equal(typeof examples.cleanExamples, 'function')
  assert.equal(typeof seen.pushSeen, 'function')
  assert.equal(typeof report.appendReport, 'function')
  assert.equal(typeof shots.createShotStore, 'function')
  assert.equal(typeof vision.lookWithVision, 'function')
  assert.equal(typeof loginPause.recoverLoginPause, 'function')
  assert.equal(typeof util.assertPublicUrl, 'function')
  assert.equal(existsSync(new URL('./LICENSE', import.meta.url)), true)
})
