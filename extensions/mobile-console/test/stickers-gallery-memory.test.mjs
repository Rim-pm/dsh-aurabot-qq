// 表情包、画廊生图与记忆开放接口单测。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import mod from '../index.mjs'

function fakePng(byte = 1) {
  const b = Buffer.alloc(80, byte)
  b[0] = 0x89; b[1] = 0x50; b[2] = 0x4e; b[3] = 0x47
  b.writeUInt32BE(240, 16)
  b.writeUInt32BE(240, 20)
  return b
}

function makeEnv(t) {
  const dir = mkdtempSync(join(tmpdir(), 'mc-sgm-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const extDir = join(dir, 'modules-data', 'mobile-console')
  mkdirSync(extDir, { recursive: true })
  mkdirSync(join(dir, 'stickers'), { recursive: true })
  mkdirSync(join(dir, 'imagegen'), { recursive: true })

  const buf1 = fakePng(1)
  const md51 = createHash('md5').update(buf1).digest('hex')
  writeFileSync(join(dir, 'stickers', `${md51}.png`), buf1)
  const libItems = [{ md5: md51, file: `${md51}.png`, name: '开心猫', tags: ['开心'], emojiId: '' }]

  const imgBuf = fakePng(2)
  writeFileSync(join(dir, 'imagegen', '20261212-120000-橘猫.png'), imgBuf)

  const memItems = [
    { id: 'm1', text: '喜欢喝乌龙茶', about: '10001', importance: 0.9, at: Date.now() },
    { id: 'm2', text: '昨天逛了公园', about: '', source: 'event', importance: 0.5, at: Date.now() },
  ]
  mkdirSync(join(dir, 'modules-data', 'memory'), { recursive: true })
  writeFileSync(join(dir, 'modules-data', 'memory', 'graph-state.json'), JSON.stringify({ at: 1700000005000, layout: { groups: [{ id: 'g1' }, { id: 'g2' }] } }))

  const routes = new Map()
  let lastToQQ = null

  const stickersStore = {
    library: () => ({ items: libItems }),
    rename: (md5, name, tags) => {
      const it = libItems.find((i) => i.md5 === md5)
      if (!it) return { ok: false }
      if (name !== undefined) it.name = name
      if (tags !== undefined) it.tags = tags
      return { ok: true, item: it }
    },
    remove: async (md5) => {
      const idx = libItems.findIndex((i) => i.md5 === md5)
      if (idx < 0) return { ok: false }
      libItems.splice(idx, 1)
      return { ok: true }
    },
    removeMany: async (list) => {
      let removed = 0
      for (const m of list) {
        const idx = libItems.findIndex((i) => i.md5 === m)
        if (idx >= 0) { libItems.splice(idx, 1); removed++ }
      }
      return { ok: removed > 0, removed }
    },
    addFromBuffer: async (buf, { name = '', tags = [], toQQ = true } = {}) => {
      lastToQQ = toQQ
      const md5 = createHash('md5').update(buf).digest('hex')
      const exist = libItems.find((i) => i.md5 === md5)
      if (exist) return { ok: true, item: exist, existed: true }
      const item = { md5, file: `${md5}.png`, name, tags, emojiId: '' }
      writeFileSync(join(dir, 'stickers', `${md5}.png`), buf)
      libItems.push(item)
      return { ok: true, item, existed: false }
    },
  }

  const imagegenMod = {
    enabled: () => true,
    notReadyReason: () => '',
    generate: async () => [fakePng(5)],
  }

  const memoryMod = {
    page: (q, { limit, offset }) => {
      const hit = q ? memItems.filter((x) => x.text.includes(q)) : memItems
      return { items: hit.slice(offset, offset + limit), total: hit.length, hasMore: offset + limit < hit.length }
    },
    stats: () => ({ count: memItems.length }),
    vectorHits: async () => [],
    list: () => memItems,
    archived: () => [],
    metaAll: () => [],
    personaOverview: () => [{ id: 'rim', name: '琳', count: 2 }],
  }

  const modsMap = { stickers: stickersStore, imagegen: imagegenMod, memory: memoryMod }

  const api = {
    id: 'mobile-console',
    version: '1.3.2',
    apiVersion: 1,
    dataDir: (...p) => { mkdirSync(extDir, { recursive: true }); return join(extDir, ...p) },
    config: () => ({ bridge: { http: true }, imageGen: { galleryShown: 20, allowGif: false }, memory: { recallMode: 'auto' } }),
    settings: () => ({ token: 't1' }),
    log: { info() {}, warn() {}, error() {}, debug() {} },
    use: (id) => modsMap[id] || null,
    has: (id) => Boolean(modsMap[id]),
    on: () => () => {},
    onDispose: () => () => {},
    route: (path, handler) => { routes.set(path, handler); return () => routes.delete(path) },
    core: {
      media: {
        sticker: (md5) => {
          const it = libItems.find((i) => i.md5 === md5)
          if (!it) return null
          return { bytes: fakePng(1), type: 'image/png' }
        },
        mimeOf: () => 'image/png',
      },
      http: {
        body: async (req) => req.body || {},
        query: (req) => Object.fromEntries(new URL(req.url || '/', 'http://127.0.0.1').searchParams.entries()),
        send: (res, status, body, type) => { res.statusCode = status; res.type = type; res.body = body },
      },
    },
  }

  mod.setup(api, { dataRoot: dir, modulesDataRoot: join(dir, 'modules-data') })

  const call = async (path, { method = 'GET', body, url, headers = {} } = {}) => {
    const res = {
      statusCode: 0,
      headers: {},
      body: null,
      setHeader(k, v) { this.headers[k.toLowerCase()] = v },
      end(b) { this.body = b },
    }
    const json = await routes.get(path)({
      method,
      url: url || path,
      headers: { authorization: 'Bearer t1', ...(method === 'POST' ? { 'content-type': 'application/json' } : {}), ...headers },
      socket: { remoteAddress: '203.0.113.10' },
      body,
    }, res)
    return { json, res }
  }

  return { call, md51, getLastToQQ: () => lastToQQ }
}

test('表情库：分页、SHA1 乐观锁 409、ETag 304、缩略图回退、上传与批量删除', async (t) => {
  const { call, md51, getLastToQQ } = makeEnv(t)

  const page1 = (await call('/stickers')).json
  assert.equal(page1.ok, true)
  assert.equal(page1.items.length, 1)
  assert.match(page1.rev, /^sha1:[0-9a-f]{16}$/)
  const rev1 = page1.rev

  // 原图 ETag 304
  const img = await call('/sticker/image', { url: `/sticker/image?md5=${md51}` })
  assert.equal(img.res.statusCode, 200)
  assert.equal(img.res.headers['cache-control'], 'public, max-age=31536000, immutable')
  const img304 = await call('/sticker/image', { url: `/sticker/image?md5=${md51}`, headers: { 'if-none-match': `"${md51}"` } })
  assert.equal(img304.res.statusCode, 304)

  // 缩略图 ETag 304 与无编码器回退 no-store
  const thumb304 = await call('/sticker/thumb', { url: `/sticker/thumb?md5=${md51}&w=160`, headers: { 'if-none-match': `"${md51}-160"` } })
  assert.equal(thumb304.res.statusCode, 304)

  // 错误 rev 触发 409
  const badRename = (await call('/sticker/rename', { method: 'POST', body: { md5: md51, name: '新名', rev: 'sha1:0000000000000000' } })).json
  assert.equal(badRename.code, 409)

  // 正确 rev 改名后 rev 变化
  const okRename = (await call('/sticker/rename', { method: 'POST', body: { md5: md51, name: '改名猫', rev: rev1 } })).json
  assert.equal(okRename.ok, true)
  assert.notEqual(okRename.rev, rev1)

  // 上传默认 toQQ=false
  const up = (await call('/sticker/upload', { method: 'POST', body: { data: fakePng(9).toString('base64'), name: '新图' } })).json
  assert.equal(up.ok, true)
  assert.equal(up.toQQ, false)
  assert.equal(getLastToQQ(), false)

  // 批量删除
  const delBatch = (await call('/sticker/delete-batch', { method: 'POST', body: { md5s: [md51, up.item.md5], rev: up.rev } })).json
  assert.equal(delBatch.ok, true)
  assert.equal(delBatch.removed, 2)
})

test('画廊与记忆：返回 /ext/mobile-console/gallery/image 路径、记忆分页与星图统计', async (t) => {
  const { call } = makeEnv(t)

  const gal = (await call('/gallery')).json
  assert.equal(gal.ok, true)
  assert.equal(gal.items.length, 1)

  const galImg = await call('/gallery/image', { url: `/gallery/image?file=${encodeURIComponent(gal.items[0].file)}` })
  assert.equal(galImg.res.statusCode, 200)
  assert.equal(galImg.res.headers['cache-control'], 'public, max-age=86400')

  const draw = (await call('/image/draw', { method: 'POST', body: { prompt: '蓝色小鱼' } })).json
  assert.equal(draw.ok, true)
  assert.equal(draw.count, 1)
  assert.match(draw.items[0].url, /^\/ext\/mobile-console\/gallery\/image\?file=/)

  const mems = (await call('/memories', { url: '/memories?q=乌龙茶' })).json
  assert.equal(mems.ok, true)
  assert.equal(mems.total, 1)

  const gs = (await call('/memory/graph-state')).json
  assert.equal(gs.ok, true)
  assert.equal(gs.stats.live, 2)
  assert.equal(gs.stats.clusters, 2)
  assert.equal(gs.stats.lastSync, 1700000005000)

  const po = (await call('/persona/overview')).json
  assert.equal(po.ok, true)
  assert.equal(po.list[0].id, 'rim')
})
