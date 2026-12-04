// 手机端 App 的七个只读聚合接口（/open/app/*）。
//
// 为什么要有这条：B 层 24 条字段原本只在管理面（远端 403）或未鉴权模块路由上，
// App 不能依赖后者（无 Bearer、无 DNS rebinding 防护，其中还有写操作）。
// 这七个接口全部注册在 open() 下，复用既有 Bearer 鉴权 + skipHostCheck，
// 不改面板闸、不开 panelRemoteAccess、不碰写操作。
//
// 本文件锁死四类行为：
//   · 远端 + 正确 Bearer → HTTP 200 且 body.ok=true
//   · 远端 + 无 Bearer → HTTP 200 但 body.ok=false / code=401（不是 HTTP 401）
//   · 恶意 Host 不绕过 Bearer 判定（skipHostCheck）
//   · 不泄敏感字段（raw / cookie / token / apiKey / password），结构契约对得上
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { createFakeDsh } from './helpers/fake-dsh.js'
import { savePainting } from '../src/features/paintings.js'

const OWNER = '10000001'
const BOT = '20000002'
let fake, api, dataDir, token, stickerMd5, galleryFile

const PATHS = [
  '/open/app/overview', '/open/app/self', '/open/app/memory',
  '/open/app/expression', '/open/app/platforms', '/open/app/system',
  '/open/app/logs',
]
const auth = () => ({ authorization: 'Bearer ' + token })

// 最小 PNG 头：只要扩展名/媒体类型和 imageSize 判断用得上。
const PNG = (() => {
  const b = Buffer.alloc(80)
  b[0] = 0x89; b[1] = 0x50; b[2] = 0x4e; b[3] = 0x47
  b.writeUInt32BE(240, 16)
  b.writeUInt32BE(240, 20)
  return b
})()

before(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'aurabot-open-app-'))
  process.env.AURABOT_DATA_DIR = dataDir
  process.env.AURABOT_WORKSPACE = join(dataDir, 'ws')
  mkdirSync(join(dataDir, 'ws'), { recursive: true })
  writeFileSync(join(dataDir, 'config.json'), JSON.stringify({
    enabled: true, dryRun: true, setupDone: true,
    botQQ: BOT, ownerQQ: OWNER,
    allow: { private: [OWNER], groups: [] },
    snowluma: { autoStart: false, autoAttach: false, dir: join(dataDir, 'no-snowluma') },
    voice: { engine: 'windows', autoChance: 0 },
    stickers: { autoChance: 0 },
  }))
  fake = createFakeDsh({ brain: async () => '嗯' })
  fake.ctx.webServer.port = 5099
  const host = await import('../src/host.js')
  api = host.apply(fake.ctx)
  await api.ready.catch(() => {})
  // 打开联动并取密钥（/open/* 只在 bridge.http 打开且有密钥时放行）
  api.setConfig({ ...api.getConfig(), bridge: { ...api.getConfig().bridge, http: true } })
  token = (await fake.call('/bridge/token', null, { host: '127.0.0.1:5099' })).json().token

  // 准备跨模块只读接口要读的数据：一张表情、一张画作、一条记忆。
  const sticker = await api.stickers.addFromBuffer(PNG, { name: '测试表情', tags: ['开心'], from: 'test', toQQ: false })
  stickerMd5 = sticker.item.md5
  galleryFile = basename(savePainting(PNG, '测试画作'))
  api.memory.add({ text: '手机 App 远端只读测试记忆', aboutName: '测试人', about: '123', importance: 0.5, source: 'panel' })
})

after(async () => {
  try { fake.dispose() } catch (e) {}
})

test('七个接口：正确 Bearer + 远端来源 → 放行', async () => {
  for (const p of PATHS) {
    const r = await fake.call(p, null, auth(), '203.0.113.7')
    assert.equal(r.status, 200, `${p} 面板闸不该拦 /open/*`)
    assert.equal(r.json().ok, true, `${p} 业务放行`)
  }
})

test('七个接口：不带 Bearer → HTTP 200 但 body.ok=false / code=401', async () => {
  for (const p of PATHS) {
    const r = await fake.call(p, null, {}, '203.0.113.7')
    assert.equal(r.status, 200, '鉴权失败也是 HTTP 200（answer() 统一 send(res,200,…)）')
    assert.equal(r.json().ok, false)
    assert.equal(r.json().code, 401)
  }
})

test('七个接口：恶意 Host 不影响 Bearer 判定（skipHostCheck）', async () => {
  for (const p of PATHS) {
    const r = await fake.call(p, null, { host: 'evil.example', ...auth() }, '203.0.113.7')
    assert.equal(r.status, 200, `${p} 恶意 Host 不该触发 Host 闸`)
    assert.equal(r.json().ok, true, `${p} skipHostCheck 下只认 Bearer`)
  }
})

test('不泄敏感字段', async () => {
  const j = (await fake.call('/open/app/self', null, auth())).json()
  assert.equal(j.ok, true)
  assert.equal(j.persona.raw, undefined, '人格 raw 原文不能回')
  const sys = (await fake.call('/open/app/system', null, auth())).json()
  assert.doesNotMatch(JSON.stringify(sys), /token|cookie|apiKey|password/i, 'system 响应不能含密钥字段名')
  const plat = (await fake.call('/open/app/platforms', null, auth())).json()
  assert.doesNotMatch(JSON.stringify(plat), /cookie/i, 'platforms 响应不能含 cookie')
})

test('结构契约：字段齐、类型对', async () => {
  const ov = (await fake.call('/open/app/overview', null, auth())).json()
  assert.equal(typeof ov.mood.value, 'number')
  assert.equal(typeof ov.mood.label, 'string')
  assert.equal(typeof ov.outbox.count, 'number')
  assert.equal(typeof ov.stats.received, 'number')
  assert.equal(ov.mood.history, undefined, 'history 要剥掉')
  assert.equal(ov.mood.emotions, undefined, 'emotions 十条向量不要回')
  assert.ok(ov.mood.emotionTop === null || typeof ov.mood.emotionTop === 'object', 'emotionTop 兜底成 null 或对象')

  const self = (await fake.call('/open/app/self', null, auth())).json()
  assert.equal(typeof self.persona.id, 'string')
  assert.equal(typeof self.persona.chars, 'number')
  assert.equal(typeof self.persona.body, 'string')
  assert.ok(Array.isArray(self.persona.tags))
  assert.equal(typeof self.prefs.voiceEngine, 'string')
  assert.equal(typeof self.memory.count, 'number')
  assert.equal(typeof self.memory.lastConsolidate, 'number')

  const mem = (await fake.call('/open/app/memory', null, auth())).json()
  assert.equal(typeof mem.count, 'number')
  assert.equal(typeof mem.archived, 'number')
  assert.equal(typeof mem.lastConsolidate, 'number')
  assert.equal(typeof mem.vectorReady, 'boolean')

  const ex = (await fake.call('/open/app/expression', null, auth())).json()
  assert.equal(typeof ex.stickers.count, 'number')
  assert.equal(typeof ex.song.enabled, 'boolean')
  assert.equal(typeof ex.song.ready, 'boolean')
  assert.ok(Array.isArray(ex.song.queue))
  assert.equal(typeof ex.image.enabled, 'boolean')
  assert.equal(typeof ex.image.reason, 'string')
  assert.equal(ex.image.enabled, false, '默认配置下生图是关的')
  assert.ok(ex.image.reason.length > 0, '生图关着时 reason 要能给人看')
  assert.equal(typeof ex.voice.edgeInstalled, 'boolean')

  const plat = (await fake.call('/open/app/platforms', null, auth())).json()
  assert.equal(typeof plat.qzone.count, 'number')
  assert.ok(Array.isArray(plat.qzone.history))
  for (const k of ['browse', 'like', 'comment', 'shareOwner', 'dm']) {
    assert.ok(['off', 'owner', 'all'].includes(plat.douyin.perms[k]), `douyin.perms.${k} 值域 off|owner|all`)
  }
  for (const k of ['browse', 'like', 'comment', 'post']) {
    assert.ok(['off', 'owner', 'all'].includes(plat.heybox.perms[k]), `heybox.perms.${k} 值域 off|owner|all`)
  }
  assert.equal(typeof plat.heybox.enabled, 'boolean')

  const sys = (await fake.call('/open/app/system', null, auth())).json()
  assert.equal(typeof sys.endpoint.httpUrl, 'string')
  assert.equal(typeof sys.endpoint.wsUrl, 'string')
  assert.equal(typeof sys.modules.total, 'number')
  assert.equal(typeof sys.modules.running, 'number')
  assert.ok(Array.isArray(sys.settings.groups))
  for (const g of sys.settings.groups) {
    assert.equal(typeof g.id, 'string')
    assert.ok(['off', 'modules', 'chat'].includes(g.mode), '群模式值域 off|modules|chat')
  }
  assert.ok(Array.isArray(sys.settings.privateWhitelist))
  assert.equal(typeof sys.settings.memberFilter.enabled, 'boolean')
  assert.equal(typeof sys.settings.dangerConfirm, 'boolean')
  assert.equal(sys.backup.last, null, '没有备份文件时 last 为 null')
  assert.equal(typeof sys.backup.count, 'number')
  assert.equal(typeof sys.backup.running, 'boolean')
  assert.equal(typeof sys.backup.done, 'number')
  assert.equal(typeof sys.backup.total, 'number')

  const logs = (await fake.call('/open/app/logs?limit=5', null, auth())).json()
  assert.ok(Array.isArray(logs.entries))
  assert.ok(logs.entries.length <= 5, 'limit 要生效')
  for (const e of logs.entries) {
    assert.equal(typeof e.t, 'number', '日志条目字段是 t，不是 at')
    assert.equal(typeof e.time, 'string')
    assert.equal(typeof e.level, 'string')
    assert.equal(typeof e.area, 'string')
    assert.equal(typeof e.text, 'string')
    assert.equal(e.at, undefined)
  }
})

test('logs 的 limit 有上限钳制', async () => {
  const r = (await fake.call('/open/app/logs?limit=999999', null, auth())).json()
  assert.equal(r.ok, true)
  assert.ok(r.entries.length <= 500, 'limit 不能突破环形缓冲上限 500')
})

// ---------- 模块侧新增的 5 个 JSON + 2 个图片只读接口 ----------
// 这些接口由模块自己注册 access:'open'，宿主不再按「管理接口只许本机」拦。
const MODULE_JSON_PATHS = [
  '/open/app/stickers?limit=3',
  '/open/app/gallery',
  '/open/app/memories?limit=2',
  '/open/app/persona/overview',
  '/open/app/memory/graph-state',
]

test('模块只读接口：正确 Bearer + 远端来源 → 放行', async () => {
  for (const p of MODULE_JSON_PATHS) {
    const r = await fake.call(p, null, auth(), '203.0.113.7')
    assert.equal(r.status, 200, `${p} 模块 open 路由不该被本机闸拦`)
    assert.equal(r.json().ok, true, `${p} 业务放行`)
  }
})

test('模块只读接口：不带 Bearer → 401（JSON 走 code，图片走 HTTP 状态）', async () => {
  for (const p of MODULE_JSON_PATHS) {
    const r = await fake.call(p, null, {}, '203.0.113.7')
    assert.equal(r.status, 200, `${p} 鉴权失败仍是 HTTP 200`)
    assert.equal(r.json().ok, false)
    assert.equal(r.json().code, 401)
  }
  const sticker = await fake.call(`/open/app/sticker/image?md5=${stickerMd5}`, null, {}, '203.0.113.7')
  assert.equal(sticker.status, 401)
  assert.equal(sticker.raw().length, 0)
  const gallery = await fake.call(`/open/app/gallery/image?file=${encodeURIComponent(galleryFile)}`, null, {}, '203.0.113.7')
  assert.equal(gallery.status, 401)
})

test('模块只读接口：契约字段齐、图片能取到', async () => {
  const stickers = (await fake.call('/open/app/stickers?limit=3', null, auth(), '203.0.113.7')).json()
  assert.ok(Array.isArray(stickers.items))
  assert.equal(typeof stickers.total, 'number')
  assert.equal(typeof stickers.hasMore, 'boolean')
  const item = stickers.items.find((x) => x.md5 === stickerMd5)
  assert.ok(item, '刚存的表情要出现在列表里')
  assert.equal(item.name, '测试表情')
  assert.deepEqual(item.tags, ['开心'])
  const img = await fake.call(`/open/app/sticker/image?md5=${stickerMd5}`, null, auth(), '203.0.113.7')
  assert.equal(img.status, 200)
  assert.ok(img.raw().length > 0, '表情图片要有二进制内容')
  assert.equal((await fake.call('/open/app/sticker/image?md5=not-found', null, auth(), '203.0.113.7')).status, 404)

  const gallery = (await fake.call('/open/app/gallery', null, auth(), '203.0.113.7')).json()
  assert.ok(Array.isArray(gallery.items))
  assert.equal(typeof gallery.total, 'number')
  assert.equal(typeof gallery.limit, 'number')
  assert.equal(gallery.dir, undefined, '远端不需要看到本机绝对路径')
  assert.ok(gallery.items.some((x) => x.file === galleryFile), '刚存的画作要出现在列表里')
  const painting = await fake.call(`/open/app/gallery/image?file=${encodeURIComponent(galleryFile)}`, null, auth(), '203.0.113.7')
  assert.equal(painting.status, 200)
  assert.ok(painting.raw().length > 0, '画作图片要有二进制内容')
  assert.equal((await fake.call('/open/app/gallery/image?file=not-found.png', null, auth(), '203.0.113.7')).status, 404)

  const mem = (await fake.call('/open/app/memories?limit=2', null, auth(), '203.0.113.7')).json()
  assert.ok(Array.isArray(mem.items))
  assert.equal(typeof mem.total, 'number')
  assert.equal(typeof mem.hasMore, 'boolean')
  assert.equal(typeof mem.stats, 'object')
  assert.ok(mem.items.some((x) => x.text === '手机 App 远端只读测试记忆'), '刚记的记忆要能读到')

  const persona = (await fake.call('/open/app/persona/overview', null, auth(), '203.0.113.7')).json()
  assert.ok(Array.isArray(persona.list))

  const graph = (await fake.call('/open/app/memory/graph-state', null, auth(), '203.0.113.7')).json()
  assert.equal(typeof graph.setting.autoRecall, 'boolean')
  assert.equal(typeof graph.stats.total, 'number')
  assert.equal(typeof graph.stats.live, 'number')
  assert.equal(typeof graph.stats.archived, 'number')
  assert.equal(typeof graph.stats.bright, 'number')
})

test('旧面板路由仍只许本机，没被 open 版顺手放开', async () => {
  for (const p of ['/stickers', '/image/gallery', '/memories', '/persona/overview', '/memory/graph/state', '/sticker/delete']) {
    assert.equal((await fake.call(p, null, auth(), '203.0.113.7')).status, 403, `${p} 远端仍应 403`)
  }
  // 本机面板照常可用，且旧 gallery 仍带 dir（面板要用）
  assert.equal((await fake.call('/stickers')).json().ok, true)
  assert.equal((await fake.call('/image/gallery')).json().dir, join(dataDir, 'imagegen'))
  assert.equal((await fake.call('/memories?limit=2')).json().ok, true)
})

test('open 图片路由恶意 Host 也不影响 Bearer 判定', async () => {
  const r = await fake.call(`/open/app/sticker/image?md5=${stickerMd5}`, null, { host: 'evil.example', ...auth() }, '203.0.113.7')
  assert.equal(r.status, 200)
})

// ---------- 第六轮：send 结构化状态 + 二期写接口 ----------

test('/open/send 带结构化 status（试运行时是 dryrun，不是靠文案判断）', async () => {
  const r = (await fake.call('/open/send', { text: '契约自测：试运行' }, auth())).json()
  assert.equal(r.ok, true)
  assert.equal(r.status, 'dryrun')
  assert.equal(r.message, '试运行，只进了日志')
})

test('open 上传表情默认不写 QQ 收藏，显式 toQQ 才写', async () => {
  const h = auth()
  const first = (await fake.call('/open/app/sticker/upload', {
    name: '默认不收藏', tags: [], data: PNG.toString('base64'),
  }, h, '203.0.113.7')).json()
  assert.equal(first.ok, true)
  assert.equal(first.toQQ, false, '缺省 toQQ 必须是 false')

  const second = (await fake.call('/open/app/sticker/upload', {
    name: '显式收藏', tags: [], data: PNG.toString('base64'), toQQ: true,
  }, h, '203.0.113.7')).json()
  assert.equal(second.ok, true)
  assert.equal(second.toQQ, true, '显式传 true 要回显 true')
})

test('platforms 补上 qzone.report 与抖音保存/队列字段（缺值给 null）', async () => {
  const plat = (await fake.call('/open/app/platforms', null, auth())).json()
  assert.ok('report' in plat.qzone, 'qzone.report 字段要在')
  assert.equal(plat.qzone.report, null, '今天没跑过给 null，不给全 0')
  assert.ok('todaySaved' in plat.douyin)
  assert.equal(plat.douyin.todaySaved, null, '抖音扩展没装给 null')
  assert.equal(plat.douyin.queue, null)
  assert.equal(plat.douyin.queueAt, null)
})

test('open 切换人设：当前人格可切、不存在的人格报错', async () => {
  const h = { 'content-type': 'application/json', ...auth() }
  const current = api.getConfig().persona.current
  const same = (await fake.call('/open/app/persona/use', { id: current }, h, '203.0.113.7')).json()
  assert.equal(same.ok, true)
  assert.equal(same.current, current)
  const bad = (await fake.call('/open/app/persona/use', { id: 'no-such-persona' }, h, '203.0.113.7')).json()
  assert.equal(bad.ok, false)
  assert.match(bad.message, /没有这个人格/)
})

test('open 创建备份：POST 立刻返回（后台打包）', async () => {
  const r = (await fake.call('/open/app/backup/create', {}, auth(), '203.0.113.7')).json()
  assert.equal(r.ok, true)
  assert.match(r.message, /打包/)
})

test('open 生图：没配生图服务时给可读失败，不带 Bearer 是 401', async () => {
  const h = { 'content-type': 'application/json', ...auth() }
  const r = (await fake.call('/open/app/image/draw', { prompt: '一只猫' }, h, '203.0.113.7')).json()
  assert.equal(r.ok, false)
  assert.match(r.message, /画图服务|生图/)
  const noAuth = (await fake.call('/open/app/image/draw', { prompt: '一只猫' }, { 'content-type': 'application/json' }, '203.0.113.7')).json()
  assert.equal(noAuth.ok, false)
  assert.equal(noAuth.code, 401)
})

test('open 生图：配好服务后画一张，存进图库并回文件名（不往 QQ 发）', async () => {
  const prev = api.getConfig()
  const orig = globalThis.fetch
  globalThis.fetch = async () => ({ ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => ({ data: [{ b64_json: PNG.toString('base64') }] }) })
  try {
    api.setConfig({ ...prev, imageGen: { ...prev.imageGen, enabled: true, provider: 'openai', baseUrl: 'https://x.test/v1', model: 'gpt-image-1', apiKey: 'k' } })
    // 生图状态读的是实时配置，不走 overviewOnce 的 2s 缓存。
    const ex = (await fake.call('/open/app/expression', null, auth())).json()
    assert.equal(ex.image.enabled, true, '配好生图服务后 expression 要反映出来')
    assert.equal(ex.image.reason, '')
    const h = { 'content-type': 'application/json', ...auth() }
    const r = (await fake.call('/open/app/image/draw', { prompt: '一只猫' }, h, '198.51.100.11')).json()
    assert.equal(r.ok, true)
    assert.equal(r.count, 1)
    assert.equal(r.files.length, 1)
    assert.equal(r.items[0].file, r.files[0])
    assert.match(r.items[0].url, /\/open\/app\/gallery\/image\?file=/)
    assert.ok(existsSync(join(dataDir, 'imagegen', r.files[0])), '画作要落到图库目录')
  } finally {
    api.setConfig(prev)
    globalThis.fetch = orig
  }
})

test('open 写接口要求 POST JSON，GET 会被挡下', async () => {
  const r = (await fake.call('/open/app/persona/use', null, auth(), '203.0.113.7')).json()
  assert.equal(r.ok, false)
  assert.equal(r.code, 400)
})

test('open 写接口：同一 IP 超过每分钟上限返回 429', async () => {
  const h = { 'content-type': 'application/json', ...auth() }
  const current = api.getConfig().persona.current
  let last
  for (let i = 0; i < 7; i++) last = (await fake.call('/open/app/persona/use', { id: current }, h, '198.51.100.23')).json()
  assert.equal(last.ok, false)
  assert.equal(last.code, 429)
})

test('modules 关着时回空态而不是报错', async () => {
  // 先把 song 打开，让 status() 里 enabled 为 true，再关模块，才验得出「关掉后归一成空态」
  let cfg = api.getConfig()
  api.setConfig({ ...cfg, song: { ...cfg.song, enabled: true } })
  await new Promise((r) => setTimeout(r, 2100))
  let ex = (await fake.call('/open/app/expression', null, auth())).json()
  assert.equal(ex.song.enabled, true, '前置条件：song 模块在跑且开关打开')

  // 模块开关在 cfg.modules[id].enabled（src/core/modules.js:542），不是 cfg.ext，也不是 cfg.song.enabled
  cfg = api.getConfig()
  api.setConfig({ ...cfg, modules: { ...cfg.modules, song: { ...(cfg.modules?.song || {}), enabled: false } } })
  await new Promise((r) => setTimeout(r, 2100)) // 等 overviewOnce 的 2s 缓存过期 + 模块停止
  ex = (await fake.call('/open/app/expression', null, auth())).json()
  assert.equal(ex.ok, true, '模块关着也要 ok:true')
  assert.equal(ex.song.enabled, false)
  assert.equal(ex.song.ready, false)
  assert.equal(ex.song.current, null)
  assert.equal(ex.song.queue.length, 0)
})
