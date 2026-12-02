// 手机 App 的表情包接口：缩略图、原图长缓存、编辑（改名/删除/批量删除/上传）。
//
// 这些接口全部 access:'open' + Bearer 鉴权，和 /open/app/stickers 同一套口径；
// 锁死四类行为：鉴权失败、缩略图缓存头与 304、写接口幂等/默认不删 QQ 收藏、上传大小限制。
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventEmitter } from 'node:events'
import { createFakeDsh } from './helpers/fake-dsh.js'
import { buildStickerThumb } from '../src/features/stickers.js'
import { ffmpegSupportsWebp, thumbWithFfmpeg } from '../src/core/img.js'

const OWNER = '10000001'
const BOT = '20000002'
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jXioAAAAASUVORK5CYII=', 'base64')

let fake, api, dataDir, token, stickerMd5

const auth = () => ({ authorization: 'Bearer ' + token })
const pngWith = (n) => Buffer.concat([PNG, Buffer.from([n & 0xff])])

async function callRaw(path, { method, headers = {}, body } = {}) {
  const full = '/aurabot/api' + path.split('?')[0]
  const r = fake.routes.get(full) || [...fake.routes.values()]
    .filter((x) => x.kind === 'prefix' && (full === x.path || full.startsWith(x.path + '/')))
    .sort((a, b) => b.path.length - a.path.length)[0]
  assert.ok(r, `路由没注册：${path}`)
  let out = ''
  let status = 200
  const resHeaders = {}
  const req = {
    url: '/aurabot/api' + path,
    headers: { host: '127.0.0.1:5099', ...headers },
    method: method || (body != null ? 'POST' : 'GET'),
    async *[Symbol.asyncIterator]() { if (body) yield JSON.stringify(body) },
  }
  const res = {
    set statusCode(v) { status = v },
    get statusCode() { return status },
    setHeader(k, v) { resHeaders[k.toLowerCase()] = v },
    end(s) { out = s ?? '' },
  }
  await r.handler(req, res)
  return { status, headers: resHeaders, raw: () => out }
}

before(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'aurabot-sticker-app-'))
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
  api.setConfig({ ...api.getConfig(), bridge: { ...api.getConfig().bridge, http: true } })
  token = (await fake.call('/bridge/token', null, { host: '127.0.0.1:5099' })).json().token
  const r = await api.stickers.addFromBuffer(PNG, { name: '原表情', tags: ['开心'], from: 'test', toQQ: false })
  stickerMd5 = r.item.md5
})

after(async () => {
  try { fake.dispose() } catch (e) {}
})

test('缩略图：鉴权失败 401 空体，未知 md5 404', async () => {
  const noAuth = await callRaw(`/open/app/sticker/thumb?md5=${stickerMd5}&w=160`)
  assert.equal(noAuth.status, 401)
  assert.equal(noAuth.raw().length, 0)

  const missing = await callRaw('/open/app/sticker/thumb?md5=not-found&w=160', { headers: auth() })
  assert.equal(missing.status, 404)
})

test('缩略图：返回二进制，ETag 是 md5-w，If-None-Match 回 304', async () => {
  const r = await callRaw(`/open/app/sticker/thumb?md5=${stickerMd5}&w=160`, { headers: auth() })
  assert.equal(r.status, 200)
  assert.match(r.headers['content-type'], /^image\//)
  assert.ok(r.raw().length > 0, '缩略图要有二进制内容')
  // 宿主有 sharp/ffmpeg 时是长期缓存；都没有时按交接约定回退原图 + no-store。
  if (r.headers['cache-control'].includes('immutable')) {
    assert.equal(r.headers['cache-control'], 'public, max-age=31536000, immutable')
    assert.equal(r.headers.etag, `"${stickerMd5}-160"`)
  } else {
    assert.equal(r.headers['cache-control'], 'no-store')
  }

  const cached = await callRaw(`/open/app/sticker/thumb?md5=${stickerMd5}&w=160`, {
    headers: { ...auth(), 'if-none-match': `"${stickerMd5}-160"` },
  })
  assert.equal(cached.status, 304)
  assert.equal(cached.raw().length, 0)
  assert.equal(cached.headers['cache-control'], 'public, max-age=31536000, immutable')
})

test('缩略图：宽度只认 160/320/480，缺省 160', async () => {
  const fallback = await callRaw(`/open/app/sticker/thumb?md5=${stickerMd5}&w=999`, {
    headers: { ...auth(), 'if-none-match': `"${stickerMd5}-160"` },
  })
  assert.equal(fallback.status, 304, '非法宽度要落回 160')

  const w320 = await callRaw(`/open/app/sticker/thumb?md5=${stickerMd5}&w=320`, {
    headers: { ...auth(), 'if-none-match': `"${stickerMd5}-320"` },
  })
  assert.equal(w320.status, 304)
})

test('原图：带 immutable + ETag，If-None-Match 回 304', async () => {
  const r = await callRaw(`/open/app/sticker/image?md5=${stickerMd5}`, { headers: auth() })
  assert.equal(r.status, 200)
  assert.equal(r.headers['cache-control'], 'public, max-age=31536000, immutable')
  assert.equal(r.headers.etag, `"${stickerMd5}"`)
  assert.ok(r.raw().length > 0)

  const cached = await callRaw(`/open/app/sticker/image?md5=${stickerMd5}`, {
    headers: { ...auth(), 'if-none-match': `"${stickerMd5}"` },
  })
  assert.equal(cached.status, 304)
  assert.equal(cached.raw().length, 0)
})

test('buildStickerThumb：sharp 输出 WebP，两者都没有返回 null', async () => {
  const chain = {
    rotate: () => chain,
    resize: () => chain,
    webp: () => chain,
    toBuffer: async () => Buffer.from('fake-webp'),
  }
  const sharp = () => chain
  const out = await buildStickerThumb(PNG, 160, { sharp })
  assert.equal(out.type, 'image/webp')
  assert.equal(out.ext, 'webp')
  assert.equal(out.buf.toString(), 'fake-webp')
  assert.equal(await buildStickerThumb(PNG, 160, { sharp: null, ffmpeg: '' }), null)
})

function fakeFfmpeg({ stdout = '', onSpawn } = {}) {
  const proc = new EventEmitter()
  proc.stdout = new EventEmitter()
  proc.stderr = new EventEmitter()
  proc.kill = () => {}
  proc.stdin = { on() {}, end() { proc.stdout.emit('data', Buffer.from(stdout)); proc.emit('close', 0) } }
  if (onSpawn) onSpawn(proc)
  return proc
}

test('ffmpegSupportsWebp：探测 libwebp 编码器', async () => {
  const withWebp = (cmd, args) => {
    const p = fakeFfmpeg()
    p.args = args
    setImmediate(() => { p.stdout.emit('data', Buffer.from(' V....D libwebp             libwebp WebP image')); p.emit('close', 0) })
    return p
  }
  assert.equal(await ffmpegSupportsWebp('ffmpeg-webp-probe', { spawnImpl: withWebp }), true)

  const noWebp = () => {
    const p = fakeFfmpeg()
    setImmediate(() => { p.stdout.emit('data', Buffer.from(' V..... png                PNG image')); p.emit('close', 0) })
    return p
  }
  assert.equal(await ffmpegSupportsWebp('ffmpeg-png-probe', { spawnImpl: noWebp }), false)
})

test('thumbWithFfmpeg：webp 用 libwebp，png 用 image2pipe', async () => {
  let seen
  const out = await thumbWithFfmpeg(PNG, 160, 'ffmpeg.exe', {
    codec: 'webp',
    spawnImpl: (cmd, args) => {
      seen = args
      return fakeFfmpeg({ stdout: 'fake-webp' })
    },
  })
  assert.equal(out.toString(), 'fake-webp')
  assert.ok(seen.includes('libwebp'), '要带 libwebp 编码器')
  assert.ok(seen.includes('webp'), '要输出 webp 容器')

  const png = await thumbWithFfmpeg(PNG, 160, 'ffmpeg.exe', {
    codec: 'png',
    spawnImpl: (cmd, args) => {
      seen = args
      return fakeFfmpeg({ stdout: 'fake-png' })
    },
  })
  assert.equal(png.toString(), 'fake-png')
  assert.ok(seen.includes('image2pipe'))
  assert.ok(!seen.includes('libwebp'))
})

test('写接口：不带 Bearer 一律 code=401', async () => {
  const calls = [
    ['/open/app/sticker/rename', { md5: stickerMd5, name: 'x' }],
    ['/open/app/sticker/delete', { md5: stickerMd5 }],
    ['/open/app/sticker/delete-batch', { md5s: [stickerMd5] }],
    ['/open/app/sticker/upload', { data: PNG.toString('base64') }],
  ]
  for (const [path, body] of calls) {
    const r = await fake.call(path, body, {}, '203.0.113.7')
    assert.equal(r.status, 200, `${path} 鉴权失败仍是 HTTP 200`)
    assert.equal(r.json().ok, false)
    assert.equal(r.json().code, 401)
  }
})

test('rename：改名改标签、同值幂等、未知 md5 回 404、缺参数回 400', async () => {
  let r = await fake.call('/open/app/sticker/rename', { md5: stickerMd5, name: '委屈', tags: ['委屈', '哭'] }, auth(), '203.0.113.11')
  assert.equal(r.json().ok, true)
  assert.equal(r.json().item.name, '委屈')
  assert.deepEqual(r.json().item.tags, ['委屈', '哭'])

  r = await fake.call('/open/app/sticker/rename', { md5: stickerMd5, name: '委屈', tags: ['委屈', '哭'] }, auth(), '203.0.113.11')
  assert.equal(r.json().ok, true)
  assert.equal(r.json().item.name, '委屈')

  r = await fake.call('/open/app/sticker/rename', { md5: 'not-found', name: 'x' }, auth(), '203.0.113.11')
  assert.equal(r.json().ok, false)
  assert.equal(r.json().code, 404)

  r = await fake.call('/open/app/sticker/rename', { md5: stickerMd5 }, auth(), '203.0.113.11')
  assert.equal(r.json().ok, false)
  assert.equal(r.json().code, 400)
})

test('delete：默认不碰 QQ 收藏，fromQQ:true 才删；不存在的 md5 也回 ok', async () => {
  const indexFile = join(dataDir, 'stickers', 'index.json')
  const setEmoji = (md5, emojiId) => {
    const lib = JSON.parse(readFileSync(indexFile, 'utf8'))
    const it = lib.items.find((i) => i.md5 === md5)
    it.emojiId = emojiId
    writeFileSync(indexFile, JSON.stringify(lib))
  }
  const qqCalls = []
  const originalCall = api.onebot.call
  api.onebot.call = async (action, params) => { qqCalls.push({ action, params }); return {} }
  try {
    const a = (await api.stickers.addFromBuffer(pngWith(1), { name: '默认删', from: 'test', toQQ: false })).item
    setEmoji(a.md5, 'emoji-a')
    let r = await fake.call('/open/app/sticker/delete', { md5: a.md5 }, auth(), '203.0.113.12')
    assert.equal(r.json().ok, true)
    assert.equal(qqCalls.length, 0, '默认 fromQQ:false 不能动 QQ 收藏')

    const b = (await api.stickers.addFromBuffer(pngWith(2), { name: '连 QQ 删', from: 'test', toQQ: false })).item
    setEmoji(b.md5, 'emoji-b')
    r = await fake.call('/open/app/sticker/delete', { md5: b.md5, fromQQ: true }, auth(), '203.0.113.12')
    assert.equal(r.json().ok, true)
    assert.equal(qqCalls.length, 1)
    assert.equal(qqCalls[0].action, 'delete_custom_face')
    assert.equal(qqCalls[0].params.emoji_id, 'emoji-b')

    r = await fake.call('/open/app/sticker/delete', { md5: 'not-found' }, auth(), '203.0.113.12')
    assert.equal(r.json().ok, true, '客户端重试要安全')
  } finally {
    api.onebot.call = originalCall
  }
})

test('delete-batch：一次删多张，不存在的列表也回 ok', async () => {
  const a = (await api.stickers.addFromBuffer(pngWith(3), { name: '批删一', from: 'test', toQQ: false })).item
  const b = (await api.stickers.addFromBuffer(pngWith(4), { name: '批删二', from: 'test', toQQ: false })).item
  let r = await fake.call('/open/app/sticker/delete-batch', { md5s: [a.md5, b.md5] }, auth(), '203.0.113.13')
  assert.equal(r.json().ok, true)
  assert.equal(r.json().removed, 2)

  r = await fake.call('/open/app/sticker/delete-batch', { md5s: [a.md5] }, auth(), '203.0.113.13')
  assert.equal(r.json().ok, true)
  assert.equal(r.json().removed, 0)
})

test('upload：新增、重复 existed、空图 400、超 8MB 回 413', async () => {
  const data = 'data:image/png;base64,' + pngWith(5).toString('base64')
  let r = await fake.call('/open/app/sticker/upload', { data, name: '新表情', tags: ['开心'] }, auth(), '203.0.113.14')
  assert.equal(r.json().ok, true)
  assert.equal(r.json().existed, false)
  assert.equal(r.json().item.name, '新表情')

  r = await fake.call('/open/app/sticker/upload', { data, name: '新表情', tags: ['开心'] }, auth(), '203.0.113.14')
  assert.equal(r.json().ok, true)
  assert.equal(r.json().existed, true)

  r = await fake.call('/open/app/sticker/upload', { data: '' }, auth(), '203.0.113.14')
  assert.equal(r.json().ok, false)
  assert.equal(r.json().code, 400)

  const big = Buffer.alloc(8 * 1024 * 1024 + 1)
  PNG.copy(big)
  r = await fake.call('/open/app/sticker/upload', { data: big.toString('base64') }, auth(), '203.0.113.14')
  assert.equal(r.json().ok, false)
  assert.equal(r.json().code, 413)
})

test('upload：同一 IP 每分钟最多 5 次', async () => {
  const data = PNG.toString('base64')
  for (let i = 0; i < 5; i++) {
    const r = await fake.call('/open/app/sticker/upload', { data }, auth(), '198.51.100.20')
    assert.equal(r.json().ok, true, `第 ${i + 1} 次应放行`)
  }
  const r = await fake.call('/open/app/sticker/upload', { data }, auth(), '198.51.100.20')
  assert.equal(r.json().ok, false)
  assert.equal(r.json().code, 429)
})

test('列表带库级 rev；rename 带旧 rev 回 409 + 当前 item，带新 rev 成功且 rev 递增', async () => {
  const list = (await fake.call('/open/app/stickers?limit=200', null, auth())).json()
  assert.equal(typeof list.rev, 'number')
  assert.ok(list.items.length > 0)
  assert.equal(list.items[0].rev, list.rev, '列表项要带上库级 rev')

  const md5 = list.items[0].md5
  const stale = list.rev
  // 先做一次写入，让库级 rev 前进
  let r = await fake.call('/open/app/sticker/rename', { md5: stickerMd5, name: '推进版本' }, auth(), '203.0.113.21')
  assert.equal(r.json().ok, true)
  const bumped = r.json().rev
  assert.ok(bumped > stale)

  r = await fake.call('/open/app/sticker/rename', { md5, name: '旧版本', rev: stale }, auth(), '203.0.113.21')
  assert.equal(r.json().ok, false)
  assert.equal(r.json().code, 409)
  assert.equal(r.json().rev, bumped, '冲突要回当前 rev')
  assert.ok(r.json().item, '冲突要回当前 item')

  r = await fake.call('/open/app/sticker/rename', { md5, name: '新版本', rev: bumped }, auth(), '203.0.113.21')
  assert.equal(r.json().ok, true)
  assert.equal(r.json().rev, bumped + 1)
})

test('delete / delete-batch 带旧 rev 回 409；不带 rev 仍兼容成功', async () => {
  const list = (await fake.call('/open/app/stickers?limit=200', null, auth())).json()
  const md5 = list.items[0].md5
  const stale = list.rev
  let r = await fake.call('/open/app/sticker/rename', { md5: stickerMd5, name: '再推进版本' }, auth(), '203.0.113.22')
  assert.equal(r.json().ok, true)
  const now = r.json().rev

  r = await fake.call('/open/app/sticker/delete', { md5, rev: stale }, auth(), '203.0.113.22')
  assert.equal(r.json().ok, false)
  assert.equal(r.json().code, 409)
  assert.equal(r.json().rev, now)

  r = await fake.call('/open/app/sticker/delete-batch', { md5s: [md5], rev: stale }, auth(), '203.0.113.22')
  assert.equal(r.json().ok, false)
  assert.equal(r.json().code, 409)
  assert.deepEqual(r.json().conflicts, [md5])

  r = await fake.call('/open/app/sticker/delete', { md5 }, auth(), '203.0.113.22')
  assert.equal(r.json().ok, true, '不带 rev 要照常成功')
})
