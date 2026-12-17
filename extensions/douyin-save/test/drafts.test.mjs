// 抖音 / B 站服务端草稿箱单测：流式落盘与内存/卡死护栏、大图集与缩图、本地转写/BGM 抽轨、串行队列、配额与 TTL 清理、Range 下载与脱敏。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
  rmSync, statSync, utimesSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  grabToFile, grabAnyToFile, materializeMedia, extractBgmToFile, deliver,
} from '../lib/media.mjs'
import { transcribePost } from '../lib/understand.mjs'
import { createDraftStore } from '../lib/drafts.mjs'
import { createDouyinAppRouteDefs, mountDouyinAppRoutes } from '../lib/app-routes.mjs'

function makeTestApi(t, { settings = {}, vu = null, imgLib = null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dy-drafts-test-'))
  process.env.AURABOT_DATA_DIR = dir
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const dataRoot = join(dir, 'modules-data', 'douyin-save')
  mkdirSync(dataRoot, { recursive: true })
  const disposers = []
  const listeners = new Map()
  const registeredNs = new Map()
  let curSettings = {
    maxImages: 9,
    maxMB: 200,
    ffmpeg: '',
    douyinCookie: 'SECRET_DY_COOKIE=12345',
    biliCookie: 'SESSDATA=SECRET_BILI',
    draftTtlHours: 72,
    draftMaxItems: 30,
    draftMaxMB: 1024,
    draftMaxImages: 30,
    ...settings,
  }

  const mc = {
    registerNamespace: (ns, defs, meta) => {
      registeredNs.set(ns, { defs, meta })
      return () => registeredNs.delete(ns)
    },
    unregisterNamespace: (ns) => registeredNs.delete(ns),
  }

  const api = {
    id: 'douyin-save',
    config: () => ({ ownerQQ: '10001', workspaceDir: dir }),
    settings: () => curSettings,
    setSettings: (patch) => { curSettings = { ...curSettings, ...patch } },
    dataDir: (...parts) => join(dataRoot, ...parts),
    use: (id) => {
      if (id === 'video-understand') return vu
      if (id === 'mobile-console') return mc
      return null
    },
    has: (id) => (id === 'video-understand' && Boolean(vu)) || id === 'mobile-console',
    on: (ev, fn) => {
      const list = listeners.get(ev) || []
      list.push(fn)
      listeners.set(ev, list)
      return () => {}
    },
    onDispose: (fn) => { disposers.push(fn); return () => {} },
    lib: (key) => {
      if (key !== 'core/img.js') throw new Error('no lib ' + key)
      return imgLib || {
        shrinkImage: async (buf) => Buffer.from([0xff, 0xd8, 0xff, 0xe0, buf.length & 0xff]),
      }
    },
    log: { info() {}, warn() {}, error() {}, debug() {} },
    core: {
      media: { ffmpegPath: () => '' },
      http: {
        body: async (req) => req.body,
        query: (req) => {
          const u = new URL(String(req.url || '/'), 'http://127.0.0.1')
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

  t.after(() => {
    for (const fn of disposers) {
      try { fn() } catch {}
    }
  })

  const emit = (ev, ...args) => {
    for (const fn of listeners.get(ev) || []) fn(...args)
  }

  return { dir, dataRoot, api, mc, registeredNs, emit, setSettings: (p) => { curSettings = { ...curSettings, ...p } } }
}

// ---------- 1. 流式落盘与内存/卡死保护 ----------

test('grabToFile：分块流式写盘并原子重命名，不保留 .part 残留', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dy-grab-ok-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const dest = join(dir, 'sub', 'video.mp4')

  const stream = new ReadableStream({
    start(ctrl) {
      ctrl.enqueue(new Uint8Array([1, 2, 3]))
      ctrl.enqueue(new Uint8Array([4, 5, 6, 7]))
      ctrl.close()
    },
  })

  const origConcat = Buffer.concat
  let concatCalled = false
  Buffer.concat = (...args) => {
    concatCalled = true
    return origConcat(...args)
  }
  try {
    const r = await grabToFile('https://cdn.example/v.mp4', dest, {
      maxBytes: 1024,
      fetchImpl: async () => new Response(stream, { status: 200, headers: { 'content-type': 'video/mp4' } }),
    })
    assert.equal(concatCalled, false, 'grabToFile 严禁使用 Buffer.concat 整块攒内存')
    assert.equal(r.bytes, 7)
    assert.equal(r.type, 'video/mp4')
    assert.deepEqual(readFileSync(dest), Buffer.from([1, 2, 3, 4, 5, 6, 7]))
    assert.equal(existsSync(`${dest}.part`), false)
  } finally {
    Buffer.concat = origConcat
  }
})

test('grabToFile：超过 maxBytes 与 15s 空闲断流时立即中止并清理 .part', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dy-grab-guard-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  // 1) Content-Length 超限提前拒收
  const dest1 = join(dir, 'big-cl.mp4')
  await assert.rejects(
    () => grabToFile('https://cdn.example/big.mp4', dest1, {
      maxBytes: 1024,
      fetchImpl: async () => new Response('x', { status: 200, headers: { 'content-length': '2048000' } }),
    }),
    /媒体太大/,
  )
  assert.equal(existsSync(`${dest1}.part`), false)

  // 2) 无 Content-Length 时流式写盘累加超限中止
  const dest2 = join(dir, 'big-stream.mp4')
  const bigStream = new ReadableStream({
    start(ctrl) {
      ctrl.enqueue(new Uint8Array(600))
      ctrl.enqueue(new Uint8Array(600))
      ctrl.close()
    },
  })
  await assert.rejects(
    () => grabToFile('https://cdn.example/stream.mp4', dest2, {
      maxBytes: 1024,
      fetchImpl: async () => new Response(bigStream, { status: 200 }),
    }),
    /媒体太大/,
  )
  assert.equal(existsSync(dest2), false)
  assert.equal(existsSync(`${dest2}.part`), false)

  // 3) stallTimeoutMs 空闲断流中止并清理 .part
  const dest3 = join(dir, 'stall.mp4')
  let streamCtrl
  const stalled = new ReadableStream({
    start(ctrl) {
      streamCtrl = ctrl
      ctrl.enqueue(new Uint8Array([9, 8, 7]))
    },
  })
  await assert.rejects(
    () => grabToFile('https://cdn.example/stall.mp4', dest3, {
      timeoutMs: 5000,
      stallTimeoutMs: 40,
      fetchImpl: async (_url, init) => {
        init.signal.addEventListener('abort', () => {
          try { streamCtrl?.error(new DOMException('Aborted', 'AbortError')) } catch {}
        })
        return new Response(stalled, { status: 200 })
      },
    }),
    /下载中途卡住/,
  )
  assert.equal(existsSync(dest3), false)
  assert.equal(existsSync(`${dest3}.part`), false)

  // 4) grabAnyToFile 线路容灾
  const dest4 = join(dir, 'fallback.mp4')
  const tried = []
  const r4 = await grabAnyToFile(['https://cdn/bad.mp4', 'https://cdn/good.mp4'], dest4, {
    fetchImpl: async (u) => {
      tried.push(String(u))
      if (String(u).includes('bad')) throw new Error('network error')
      return new Response(Buffer.from([1, 2, 3, 4]), { status: 200, headers: { 'content-type': 'video/mp4' } })
    },
  })
  assert.deepEqual(tried, ['https://cdn/bad.mp4', 'https://cdn/good.mp4'])
  assert.equal(r4.bytes, 4)
  assert.equal(existsSync(`${dest4}.part`), false)
})

// ---------- 2. materializeMedia 图集 30 张放宽 + 360px 缩略图 + QQ 路径 9 张零破坏 ----------

test('materializeMedia：草稿图集放宽至 30 张并产出 360px 缩略图，原 QQ deliver 仍硬限 9 张', async (t) => {
  const { api, dir } = makeTestApi(t)
  const imgs = Array.from({ length: 15 }, (_, i) => ({
    url: `https://cdn.example/${i + 1}.jpg`,
    urls: [`https://cdn.example/${i + 1}.jpg`],
    width: 1080,
    height: 1440,
  }))
  const post = {
    platform: 'douyin',
    kind: 'image_album',
    contentId: 'alb1',
    title: '十五张风景图',
    media: { images: imgs },
  }
  const jpgBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4])
  const fetchStub = async () => new Response(jpgBytes, { status: 200, headers: { 'content-type': 'image/jpeg' } })

  const targetDir = join(dir, 'mat-album')
  const mat = await materializeMedia(api, post, targetDir, api.settings(), { fetchImpl: fetchStub })
  assert.equal(mat.kind, 'image_album')
  assert.equal(mat.imageCount, 15)
  assert.equal(mat.assets.images.length, 15)
  assert.equal(mat.assets.images[0].key, 'img-01')
  assert.equal(mat.assets.images[0].thumbKey, 'thumb-01')
  assert.equal(mat.assets.images[14].key, 'img-15')
  assert.equal(mat.assets.images[14].thumbKey, 'thumb-15')
  assert.equal(mat.coverAsset, 'thumb-01')
  assert.ok(existsSync(join(targetDir, 'img-15.jpg')))
  assert.ok(existsSync(join(targetDir, 'thumb-15.jpg')))

  // 原 QQ deliver 仍严守 9 张上限
  const sentImgs = []
  const qqApi = {
    ...api,
    sendImage: async (_c, f) => { sentImgs.push(f) },
    sendSegments: async () => {},
  }
  const qqRes = await deliver(qqApi, { chatId: 'private:1', kind: 'private', userId: '1' }, post, { maxImages: 30 }, { fetchImpl: fetchStub })
  assert.equal(qqRes.ok, true)
  assert.equal(sentImgs.length, 9)
})

// ---------- 3. 本地视频复用转写与 BGM 抽轨 ----------

test('understand & extractBgmToFile：已有本地 video.mp4 时零重复网络下载', async (t) => {
  const vuInputs = []
  const { api, dir } = makeTestApi(t, {
    vu: {
      status: () => ({ enabled: true }),
      understand: async (inp) => {
        vuInputs.push(inp)
        return { transcript: { text: '本地转写结果', source: 'asr' }, meta: { durationSec: 12 } }
      },
    },
  })
  const localVideo = join(dir, 'video.mp4')
  writeFileSync(localVideo, Buffer.from([0, 0, 0, 1, 0x66, 0x74, 0x79, 0x70]))

  let fetchCalls = 0
  const tr = await transcribePost({
    api,
    post: {
      platform: 'douyin',
      kind: 'video',
      url: 'https://www.douyin.com/video/123',
      durationMs: 12000,
      media: { video: { url: 'https://cdn.example/expired.mp4' } },
    },
    settings: api.settings(),
    localVideoPath: localVideo,
    fetchImpl: async () => { fetchCalls++; throw new Error('should not fetch video CDN') },
  })
  assert.equal(tr.ok, true)
  assert.equal(tr.body, '本地转写结果')
  assert.equal(fetchCalls, 0)
  assert.deepEqual(vuInputs[0], { path: localVideo })

  // 无独立音频直链时直接从 localVideo 用 ffmpeg 抽音轨，零网络下载
  const fakeFf = join(dir, 'ffmpeg-stub')
  writeFileSync(fakeFf, 'stub')
  const ffArgs = []
  const bgm = await extractBgmToFile(
    api,
    { platform: 'douyin', kind: 'video', title: '测试原声', durationMs: 12000, media: {} },
    join(dir, 'bgm-out'),
    { ...api.settings(), ffmpeg: fakeFf },
    {
      localVideoPath: localVideo,
      detectFfmpegImpl: () => fakeFf,
      fetchImpl: async () => { fetchCalls++; throw new Error('should not fetch video CDN') },
      runImpl: async (_bin, args) => {
        ffArgs.push(args)
        writeFileSync(args[args.length - 1], Buffer.from([0x49, 0x44, 0x33, 1, 2, 3]))
      },
    },
  )
  assert.equal(bgm.ok, true)
  assert.equal(bgm.fileName, 'bgm.mp3')
  assert.equal(fetchCalls, 0)
  assert.ok(ffArgs[0].includes(localVideo))
})

// ---------- 4. 串行队列、去重复用、子任务、幂等与脱敏 ----------

test('draftStore：串行抓取队列(并发1)、同作品复用、requestId 幂等、子任务状态机与零敏感信息泄露', async (t) => {
  let vuCalls = 0
  const { api, dataRoot } = makeTestApi(t, {
    vu: {
      status: () => ({ enabled: true }),
      understand: async (inp) => {
        vuCalls++
        assert.ok(inp.path && existsSync(inp.path), '应直接传本地 video.mp4 路径给 video-understand')
        return { transcript: { text: '这是视频文字稿。', source: 'asr' } }
      },
    },
  })

  let curClock = 1_700_000_000_000
  let inFlightResolve = 0
  let maxConcurrent = 0
  let fetchVideoCount = 0

  const resolver = {
    resolve: async (text) => {
      inFlightResolve++
      maxConcurrent = Math.max(maxConcurrent, inFlightResolve)
      await new Promise((r) => setTimeout(r, 20))
      inFlightResolve--
      if (text.includes('fail')) throw new Error('抓取失败 token=abc https://cdn.signed/secret?auth=1 C:\\secret\\path')
      if (text.includes('live')) {
        return {
          link: 'https://live.douyin.com/9988',
          expandedUrl: 'https://live.douyin.com/9988',
          post: {
            platform: 'douyin',
            kind: 'live',
            contentId: '9988',
            url: 'https://live.douyin.com/9988',
            title: '深夜直播',
            author: { name: '主播甲' },
            cover: 'https://cdn.example/live-cover.jpg',
            live: { title: '深夜直播', status: 1, roomId: '9988', viewers: 320, cover: 'https://cdn.example/signed-live-cover.jpg?sign=secret' },
            notes: ['直播间仅卡片'],
          },
        }
      }
      const id = text.includes('222') ? '222' : '111'
      return {
        link: `https://www.douyin.com/video/${id}`,
        expandedUrl: `https://www.douyin.com/video/${id}`,
        post: {
          platform: 'douyin',
          kind: 'video',
          contentId: id,
          url: `https://www.douyin.com/video/${id}`,
          title: `视频 ${id}`,
          description: '描述 #标签',
          tags: ['标签'],
          author: { name: '作者A' },
          durationMs: 15000,
          stats: { views: 1000, likes: 50, comments: 5, favorites: 10, shares: 2 },
          cover: 'https://cdn.example/cover.jpg',
          media: {
            video: { url: `https://cdn.signed.example/${id}.mp4?sign=TOPSECRET`, urls: [`https://cdn.signed.example/${id}.mp4?sign=TOPSECRET`], width: 1080, height: 1920 },
            images: [],
            audio: { title: '原声曲', author: '作者A', url: 'https://cdn.signed.example/bgm.mp3?sign=TOPSECRET', durationMs: 15000 },
          },
        },
      }
    },
    comments: async () => ({
      ok: true,
      items: [{ author: { nickname: '评论员' }, text: '好赞', digg_count: 18, reply_count: 2, is_pinned: true }],
    }),
    subtitle: async () => '',
  }

  const fakeFetch = async (url) => {
    const u = String(url)
    if (u.endsWith('.mp4?sign=TOPSECRET') || u.includes('.mp4')) {
      fetchVideoCount++
      return new Response(Buffer.from([0, 0, 0, 1, 2, 3, 4, 5]), { status: 200, headers: { 'content-type': 'video/mp4' } })
    }
    if (u.includes('bgm.mp3')) {
      return new Response(Buffer.from([0x49, 0x44, 0x33, 1, 2, 3]), { status: 200, headers: { 'content-type': 'audio/mpeg' } })
    }
    return new Response(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2]), { status: 200, headers: { 'content-type': 'image/jpeg' } })
  }

  const store = createDraftStore({
    api,
    settings: () => api.settings(),
    resolver,
    history: { savedToday: () => 2, bumpSaved: () => 3, getCached: () => null },
    fetchImpl: fakeFetch,
    now: () => curClock,
    disableTimer: true,
  })

  // 并发提交两个不同视频，队列应严格串行（并发 = 1）
  const [c1, c2, cLive] = await Promise.all([
    store.createDraft({ text: '看 https://www.douyin.com/video/111', requestId: 'req-1' }),
    store.createDraft({ text: '看 https://www.douyin.com/video/222', requestId: 'req-2' }),
    store.createDraft({ text: '直播 https://live.douyin.com/9988' }),
  ])
  assert.equal(c1.ok, true)
  assert.equal(c1.reused, false)
  assert.equal(c1.draft.status, 'queued')

  // requestId 60 秒幂等
  const replay = await store.createDraft({ text: '看 https://www.douyin.com/video/111', requestId: 'req-1' })
  assert.equal(replay.draft.id, c1.draft.id)
  const badReplay = await store.createDraft({ text: '看 https://www.douyin.com/video/222', requestId: 'req-1' })
  assert.equal(badReplay.code, 400)

  await store.whenIdle()
  assert.equal(maxConcurrent, 1, '队列并发必须严格为 1')
  assert.equal(fetchVideoCount, 2)

  // 同作品不带 force 时直接复用
  const reused = await store.createDraft({ text: '再存 https://www.douyin.com/video/111' })
  assert.equal(reused.ok, true)
  assert.equal(reused.reused, true)
  assert.equal(reused.draft.id, c1.draft.id)

  // 对 ready 视频触发转写、BGM、热评
  const trAct = await store.runAction({ id: c1.draft.id, action: 'transcribe', requestId: 'act-tr-1' })
  assert.equal(trAct.ok, true)
  assert.equal(trAct.queued, true)
  await store.runAction({ id: c1.draft.id, action: 'bgm' })
  await store.runAction({ id: c1.draft.id, action: 'comments', count: 5 })
  await store.whenIdle()

  assert.equal(fetchVideoCount, 2, '转写不应再次下载视频 CDN')
  assert.equal(vuCalls, 1)

  const detail = store.getDraftDetail(c1.draft.id)
  assert.equal(detail.ok, true)
  assert.equal(detail.draft.status, 'ready')
  assert.equal(detail.draft.hasTranscript, true)
  assert.equal(detail.draft.transcript.text, '这是视频文字稿。')
  assert.equal(detail.draft.hasBgm, true)
  assert.equal(detail.draft.bgmMeta.assetKey, 'bgm')
  assert.equal(detail.draft.hasComments, true)
  assert.equal(detail.draft.comments.items[0].pinned, true)

  // 直播卡片：只读、无 CDN URL 泄露、禁止 transcribe/bgm/comments
  const liveDet = store.getDraftDetail(cLive.draft.id)
  assert.equal(liveDet.draft.kind, 'live')
  assert.equal(liveDet.draft.live.roomId, '9988')
  assert.equal(liveDet.draft.live.cover, undefined, 'live 响应不得带原始第三方 CDN URL')
  const liveTr = await store.runAction({ id: cLive.draft.id, action: 'transcribe' })
  assert.equal(liveTr.code, 400)

  // 失败错误脱敏检查
  const failRes = await store.createDraft({ text: 'https://www.douyin.com/video/fail999' })
  await store.whenIdle()
  const failDet = store.getDraftDetail(failRes.draft.id)
  assert.equal(failDet.draft.status, 'failed')
  assert.doesNotMatch(failDet.draft.error, /TOPSECRET|SECRET_DY_COOKIE|C:\\secret/)

  // 全量 JSON 不得含 Cookie、本地绝对路径或签名 CDN URL
  const dump = JSON.stringify([store.getOverview(), store.listDrafts(), detail, liveDet, failDet])
  assert.doesNotMatch(dump, /SECRET_DY_COOKIE|SECRET_BILI|TOPSECRET|sign=secret/)
  assert.equal(dump.includes(dataRoot), false, '响应不得包含服务器本地绝对路径')

  // pin / unpin 更新 expiresAt
  const pinned = await store.runAction({ id: c2.draft.id, action: 'pin' })
  assert.equal(pinned.queued, false)
  assert.equal(pinned.draft.pinned, true)
  assert.equal(pinned.draft.expiresAt, null)

  const unpinned = await store.runAction({ id: c2.draft.id, action: 'unpin' })
  assert.equal(unpinned.draft.pinned, false)
  assert.ok(unpinned.draft.expiresAt > curClock)

  // 无链接校验
  assert.equal((await store.createDraft({ text: '纯聊天没链接' })).code, 400)
})

// ---------- 5. 定期清理、配额淘汰、pinned 豁免、507 硬顶拦截与孤儿清扫 ----------

test('draftStore：TTL 过期、pinned 免淘汰、maxItems/maxMB 淘汰、507 硬顶与孤儿清理', async (t) => {
  const { api, dataRoot, setSettings } = makeTestApi(t, {
    settings: {
      draftTtlHours: 1,
      draftMaxItems: 3,
      draftMaxMB: 1, // soft 1 MB, hard 1.5 MB
    },
  })

  let curClock = 1_700_000_000_000
  let seq = 0
  let blobSize = 100
  const resolver = {
    resolve: async (text) => {
      const m = text.match(/video\/(\d+)/)
      const id = m ? m[1] : String(++seq)
      return {
        link: `https://www.douyin.com/video/${id}`,
        post: {
          platform: 'douyin',
          kind: 'video',
          contentId: id,
          url: `https://www.douyin.com/video/${id}`,
          title: `草稿 ${id}`,
          media: { video: { url: `https://cdn/${id}.mp4` } },
        },
      }
    },
    comments: async () => ({ ok: false, message: 'none' }),
    subtitle: async () => '',
  }
  const fakeFetch = async () => new Response(Buffer.alloc(blobSize, 7), { status: 200, headers: { 'content-type': 'video/mp4' } })

  const store = createDraftStore({
    api,
    settings: () => api.settings(),
    resolver,
    history: { savedToday: () => 0, bumpSaved: () => 1, getCached: () => null },
    fetchImpl: fakeFetch,
    now: () => curClock,
    disableTimer: true,
  })

  // 1) 创建 d1 (pinned) 与 d2 (unpinned)
  const d1 = await store.createDraft({ text: 'https://www.douyin.com/video/1' })
  await store.whenIdle()
  await store.runAction({ id: d1.draft.id, action: 'pin' })

  curClock += 1000
  const d2 = await store.createDraft({ text: 'https://www.douyin.com/video/2' })
  await store.whenIdle()

  // 前进 2 小时 -> TTL 清理掉 d2，但保留 pinned 的 d1
  curClock += 2 * 3600_000
  const pRes = store.prune({ mode: 'expired' })
  assert.equal(pRes.removedCount, 1)
  assert.equal(store.getDraftDetail(d2.draft.id).code, 404)
  assert.equal(store.getDraftDetail(d1.draft.id).ok, true)

  // 2) maxItems = 3：连续创建 4 条未固定，总数应控制在 <= 3（pinned + 最新 2 条）
  for (const n of [3, 4, 5, 6]) {
    curClock += 1000
    await store.createDraft({ text: `https://www.douyin.com/video/${n}` })
    await store.whenIdle()
  }
  const listAfterItems = store.listDrafts({ limit: 20 })
  assert.equal(listAfterItems.total, 3)
  assert.ok(listAfterItems.items.some((x) => x.id === d1.draft.id), 'pinned 条目不得被 maxItems 淘汰')

  // 3) 软上限淘汰：draftMaxMB = 1 (1MB)，创建 700KB + 700KB -> 淘汰较旧的未固定条目
  store.prune({ mode: 'unpinned' })
  blobSize = 700 * 1024
  curClock += 1000
  const s1 = await store.createDraft({ text: 'https://www.douyin.com/video/701' })
  await store.whenIdle()
  curClock += 1000
  const s2 = await store.createDraft({ text: 'https://www.douyin.com/video/702' })
  await store.whenIdle()
  assert.equal(store.getDraftDetail(s1.draft.id).code, 404, '超出软上限后最旧未固定条目应被淘汰')
  assert.equal(store.getDraftDetail(s2.draft.id).ok, true)

  // 4) 硬顶 507 拦截：将超过 1.5MB 的条目固定，使其无法淘汰，新建必须返回 507
  store.prune({ mode: 'unpinned' })
  setSettings({ draftMaxMB: 0.5 }) // soft 512KB, hard 768KB
  blobSize = 800 * 1024 // 800KB > 768KB hardMaxBytes
  const pBig = await store.createDraft({ text: 'https://www.douyin.com/video/801' })
  await store.whenIdle()
  await store.runAction({ id: pBig.draft.id, action: 'pin' })
  const blocked = await store.createDraft({ text: 'https://www.douyin.com/video/802' })
  assert.equal(blocked.ok, false)
  assert.equal(blocked.code, 507)

  // 5) 孤儿 .part 文件与游离目录（超过 1 小时）在重启/清理时被清扫
  const draftsRoot = join(dataRoot, 'drafts')
  const strayDir = join(draftsRoot, 'd-stray-old')
  const strayPart = join(draftsRoot, 'orphan.part')
  mkdirSync(strayDir, { recursive: true })
  writeFileSync(join(strayDir, 'x.bin'), 'stale')
  writeFileSync(strayPart, 'half')
  const twoHoursAgo = new Date(curClock - 2 * 3600_000)
  utimesSync(strayDir, twoHoursAgo, twoHoursAgo)
  utimesSync(strayPart, twoHoursAgo, twoHoursAgo)

  store.prune({ mode: 'expired', nowMs: curClock })
  assert.equal(existsSync(strayDir), false)
  assert.equal(existsSync(strayPart), false)
})

// ---------- 6. 路径安全校验 & Range 流式下载 (HEAD / 206 / 416) ----------

test('app-routes：路径安全校验(400/404)与真实 HTTP HEAD / Range(206/416) 流式传输', async (t) => {
  const { api } = makeTestApi(t)
  const payload = Buffer.from('0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz')
  const resolver = {
    resolve: async () => ({
      link: 'https://www.douyin.com/video/555',
      post: {
        platform: 'douyin',
        kind: 'video',
        contentId: '555',
        url: 'https://www.douyin.com/video/555',
        title: '中文标题测试',
        media: { video: { url: 'https://cdn/555.mp4' } },
      },
    }),
    comments: async () => ({ ok: false, message: 'none' }),
    subtitle: async () => '',
  }
  const store = createDraftStore({
    api,
    settings: () => api.settings(),
    resolver,
    history: { savedToday: () => 0, bumpSaved: () => 1, getCached: () => null },
    fetchImpl: async () => new Response(payload, { status: 200, headers: { 'content-type': 'video/mp4' } }),
    disableTimer: true,
  })

  const created = await store.createDraft({ text: 'https://www.douyin.com/video/555' })
  await store.whenIdle()
  const draftId = created.draft.id

  const { defs } = createDouyinAppRouteDefs({ api, drafts: store })
  const fileDef = defs.find((d) => d.path === '/drafts/file')
  assert.equal(fileDef.opts.binary, true)

  const srv = createServer((req, res) => {
    void fileDef.handler(req, res)
  })
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => srv.close(resolve)))
  const baseUrl = `http://127.0.0.1:${srv.address().port}`

  // 非法 id / asset -> 真实 HTTP 400
  const badId = await fetch(`${baseUrl}/drafts/file?id=../etc/passwd&asset=video`)
  assert.equal(badId.status, 400)
  assert.equal((await badId.json()).code, 400)

  const badAsset = await fetch(`${baseUrl}/drafts/file?id=${draftId}&asset=img-31`)
  assert.equal(badAsset.status, 400)

  const badTraversal = await fetch(`${baseUrl}/drafts/file?id=${draftId}&asset=../../index.json`)
  assert.equal(badTraversal.status, 400)

  const missingAsset = await fetch(`${baseUrl}/drafts/file?id=${draftId}&asset=bgm`)
  assert.equal(missingAsset.status, 404)

  // 完整 GET 200
  const full = await fetch(`${baseUrl}/drafts/file?id=${draftId}&asset=video`)
  assert.equal(full.status, 200)
  assert.equal(full.headers.get('content-type'), 'video/mp4')
  assert.equal(full.headers.get('accept-ranges'), 'bytes')
  assert.equal(full.headers.get('x-content-type-options'), 'nosniff')
  assert.equal(full.headers.get('cache-control'), 'private, max-age=3600')
  assert.match(full.headers.get('content-disposition'), /filename\*=UTF-8''/)
  assert.deepEqual(Buffer.from(await full.arrayBuffer()), payload)

  // HEAD 200 空体
  const head = await fetch(`${baseUrl}/drafts/file?id=${draftId}&asset=video`, { method: 'HEAD' })
  assert.equal(head.status, 200)
  assert.equal(head.headers.get('content-length'), String(payload.length))
  assert.equal((await head.arrayBuffer()).byteLength, 0)

  // Range 206
  const r206 = await fetch(`${baseUrl}/drafts/file?id=${draftId}&asset=video`, {
    headers: { range: 'bytes=5-14' },
  })
  assert.equal(r206.status, 206)
  assert.equal(r206.headers.get('content-range'), `bytes 5-14/${payload.length}`)
  assert.deepEqual(Buffer.from(await r206.arrayBuffer()), payload.subarray(5, 15))

  // 越界 Range 416
  const r416 = await fetch(`${baseUrl}/drafts/file?id=${draftId}&asset=video`, {
    headers: { range: `bytes=${payload.length + 50}-` },
  })
  assert.equal(r416.status, 416)
  assert.equal(r416.headers.get('content-range'), `bytes */${payload.length}`)
})

// ---------- 7. mountDouyinAppRoutes 乱序注册与卸载注销 ----------

test('mountDouyinAppRoutes：支持乱序启动重挂与 onDispose 注销', async (t) => {
  const { api, registeredNs, emit } = makeTestApi(t)
  const store = createDraftStore({
    api,
    settings: () => api.settings(),
    resolver: { resolve: async () => ({}), comments: async () => ({ ok: false }), subtitle: async () => '' },
    history: { savedToday: () => 1, bumpSaved: () => 1, getCached: () => null },
    disableTimer: true,
  })

  const mounted = mountDouyinAppRoutes(api, { drafts: store })
  assert.equal(mounted.mounted, true)
  assert.equal(registeredNs.get('douyin').defs.length, 8)
  assert.equal(registeredNs.get('douyin').meta.moduleId, 'douyin-save')

  registeredNs.delete('douyin')
  emit('module/start', 'mobile-console')
  assert.equal(registeredNs.has('douyin'), true)
  assert.equal(mounted.getMobileSummary().todaySaved, 1)
})

// ---------- 8. B 站 DASH 合并、免费字幕转写、本地抽轨、retry / delete 与复用补跑转写 ----------

test('draftStore：B 站多 P DASH 合并、免费字幕直出、复用补跑转写、retry 与批量 delete', async (t) => {
  const { api, dir, dataRoot, setSettings } = makeTestApi(t)
  const fakeFf = join(dir, 'ffmpeg-bili')
  writeFileSync(fakeFf, 'stub')
  setSettings({ ffmpeg: fakeFf })

  let resolveFail = true
  let audioFetchCalls = 0
  let muxCalled = 0

  const resolver = {
    resolve: async () => {
      if (resolveFail) throw new Error('临时网络抖动')
      return {
        link: 'https://www.bilibili.com/video/BV17x411w7KC?p=2',
        post: {
          platform: 'bilibili',
          kind: 'video',
          contentId: 'BV17x411w7KC',
          aid: '170001',
          bvid: 'BV17x411w7KC',
          cid: '1002',
          url: 'https://www.bilibili.com/video/BV17x411w7KC?p=2',
          title: '合集课程 - P2 进阶',
          author: { name: '老师A' },
          durationMs: 65000,
          parts: [{ page: 1 }, { page: 2 }],
          partIndex: 2,
          partTitle: '进阶',
          cover: 'https://i0.hdslb.com/cover.jpg',
          media: {
            video: {
              mode: 'dash',
              needMux: true,
              url: 'https://cdn.bili/v.m4s',
              urls: ['https://cdn.bili/v.m4s'],
              audioUrl: 'https://cdn.bili/a.m4s',
              audioUrls: ['https://cdn.bili/a.m4s'],
              estimatedBytes: 1024,
            },
            audio: {
              title: '合集课程',
              author: '老师A',
              url: 'https://cdn.bili/a.m4s',
              urls: ['https://cdn.bili/a.m4s'],
              durationMs: 65000,
            },
          },
        },
      }
    },
    comments: async () => ({ ok: false, riskControl: true, message: '风控拦截' }),
    subtitle: async () => 'B 站免费字幕正文。',
  }

  // 直接验证 DASH materializeMedia + 本地 B 站 extractBgmToFile 不再访问音频 CDN
  const matDir = join(dir, 'bili-dash-mat')
  const { post } = await (async () => {
    resolveFail = false
    const r = await resolver.resolve()
    resolveFail = true
    return r
  })()
  const mat = await materializeMedia(api, post, matDir, api.settings(), {
    detectFfmpegImpl: () => fakeFf,
    fetchImpl: async () => new Response(Buffer.from([0, 0, 0, 1]), { status: 200 }),
    runImpl: async (_bin, args) => {
      muxCalled++
      writeFileSync(args[args.length - 1], Buffer.from([0, 1, 2, 3, 4, 5]))
    },
  })
  assert.equal(muxCalled, 1)
  assert.equal(mat.assets.video.key, 'video')
  assert.equal(existsSync(join(matDir, 'v.m4s')), false)
  assert.equal(existsSync(join(matDir, 'a.m4s')), false)

  const bgmLocal = await extractBgmToFile(api, post, matDir, api.settings(), {
    localVideoPath: join(matDir, 'video.mp4'),
    detectFfmpegImpl: () => fakeFf,
    fetchImpl: async () => { audioFetchCalls++; throw new Error('不应再次请求 B 站 CDN') },
    runImpl: async (_bin, args) => {
      writeFileSync(args[args.length - 1], Buffer.from([0x49, 0x44, 0x33, 1]))
    },
  })
  assert.equal(bgmLocal.ok, true)
  assert.equal(audioFetchCalls, 0)

  // 非 DASH B 站草稿：失败后 retry 恢复，复用到已有草稿且带 withTranscript:true 触发免费字幕转写，最后批量 delete
  const store = createDraftStore({
    api,
    settings: () => api.settings(),
    resolver: {
      ...resolver,
      resolve: async (text) => {
        const r = await resolver.resolve(text)
        r.post.media.video = { mode: 'durl', needMux: false, url: 'https://cdn.bili/p2.mp4', urls: ['https://cdn.bili/p2.mp4'] }
        return r
      },
    },
    history: { savedToday: () => 0, bumpSaved: () => 1, getCached: () => null },
    fetchImpl: async () => new Response(Buffer.from([1, 2, 3, 4]), { status: 200, headers: { 'content-type': 'video/mp4' } }),
    disableTimer: true,
  })

  resolveFail = true
  const dFail = await store.createDraft({ text: 'https://www.bilibili.com/video/BV17x411w7KC?p=2' })
  await store.whenIdle()
  assert.equal(store.getDraftDetail(dFail.draft.id).draft.status, 'failed')

  resolveFail = false
  const retried = await store.runAction({ id: dFail.draft.id, action: 'retry' })
  assert.equal(retried.ok, true)
  assert.equal(retried.queued, true)
  await store.whenIdle()
  assert.equal(store.getDraftDetail(dFail.draft.id).draft.status, 'ready')

  // 同一链接不带 force 复用，且顺手触发免费字幕转写（无需 video-understand）
  const reusedWithTr = await store.createDraft({
    text: 'https://www.bilibili.com/video/BV17x411w7KC?p=2',
    withTranscript: true,
  })
  assert.equal(reusedWithTr.reused, true)
  await store.whenIdle()
  const detTr = store.getDraftDetail(dFail.draft.id)
  assert.equal(detTr.draft.hasTranscript, true)
  assert.equal(detTr.draft.transcript.source, 'subtitle')
  assert.equal(detTr.draft.transcript.text, 'B 站免费字幕正文。')

  // 风控评论标记 riskControl: true
  await store.runAction({ id: dFail.draft.id, action: 'comments', count: 10 })
  await store.whenIdle()
  const detCm = store.getDraftDetail(dFail.draft.id)
  assert.equal(detCm.draft.subjobs.comments.state, 'failed')
  assert.equal(detCm.draft.comments.riskControl, true)

  // 删除立即释放磁盘
  const del = store.deleteDrafts({ ids: [dFail.draft.id] })
  assert.equal(del.ok, true)
  assert.deepEqual(del.removedIds, [dFail.draft.id])
  assert.equal(existsSync(join(dataRoot, 'drafts', dFail.draft.id)), false)
  assert.equal(store.getStorageStats().count, 0)
})

test('drafts：抓取过程暴露实时 progress、sourceUrl 规范化、短链去重与失败日志', async (t) => {
  const { api } = makeTestApi(t)
  const warnLogs = []
  api.log.warn = (...args) => warnLogs.push(args.join(' '))

  let releaseVideo = null
  let shouldFail = false
  const resolver = {
    resolve: async () => {
      if (shouldFail) throw new Error('模拟解析失败')
      return {
        expandedUrl: 'https://www.iesdouyin.com/share/video/7720175476714928249/?did=track123&share_sign=abc',
        post: {
          platform: 'douyin',
          kind: 'video',
          contentId: '7720175476714928249',
          url: 'https://www.iesdouyin.com/share/video/7720175476714928249/?did=track123&share_sign=abc',
          title: '进度与短链去重测试',
          author: { name: '测试作者' },
          durationMs: 5000,
          media: {
            video: { url: 'https://cdn.example/v.mp4', urls: ['https://cdn.example/v.mp4'] },
            images: [],
            audio: null,
          },
        },
      }
    },
    comments: async () => ({ ok: true, items: [] }),
    subtitle: async () => '',
  }

  const stream = new ReadableStream({
    async start(ctrl) {
      ctrl.enqueue(new Uint8Array(1024))
      await new Promise((r) => { releaseVideo = r })
      ctrl.enqueue(new Uint8Array(1024))
      ctrl.close()
    },
  })

  const store = createDraftStore({
    api,
    settings: () => api.settings(),
    resolver,
    history: { savedToday: () => 0, bumpSaved: () => 1, getCached: () => null },
    fetchImpl: async () => new Response(stream, {
      status: 200,
      headers: { 'content-type': 'video/mp4', 'content-length': '2048' },
    }),
    disableTimer: true,
  })

  const created = await store.createDraft({ text: 'https://v.douyin.com/shortKey123/' })
  assert.equal(created.ok, true)
  assert.equal(created.draft.progress.stage, 'queued')

  // 等待抓取进入下载流并产生字节进度
  let during = null
  for (let i = 0; i < 40; i++) {
    during = store.listDrafts().items.find((x) => x.id === created.draft.id)
    if (during?.progress?.stage === 'downloading' && during.progress.doneBytes === 1024) break
    await new Promise((r) => setTimeout(r, 10))
  }
  assert.ok(releaseVideo, '应当已进入视频下载流')
  assert.equal(during.status, 'fetching')
  assert.equal(during.progress.stage, 'downloading')
  assert.equal(during.progress.doneBytes, 1024)
  assert.equal(during.progress.totalBytes, 2048)

  releaseVideo()
  await store.whenIdle()

  const done = store.getDraftDetail(created.draft.id).draft
  assert.equal(done.status, 'ready')
  assert.equal(done.progress, undefined)
  assert.equal(done.sourceUrl, 'https://www.douyin.com/video/7720175476714928249')

  // 再次提交同一条短链应当命中复用
  const reused = await store.createDraft({ text: 'https://v.douyin.com/shortKey123/' })
  assert.equal(reused.reused, true)
  assert.equal(reused.draft.id, created.draft.id)

  // 失败时记录 warn 日志
  shouldFail = true
  await store.createDraft({ text: 'https://www.douyin.com/video/999000111' })
  await store.whenIdle()
  assert.ok(warnLogs.some((line) => line.includes('草稿抓取失败') && line.includes('模拟解析失败')))
})
