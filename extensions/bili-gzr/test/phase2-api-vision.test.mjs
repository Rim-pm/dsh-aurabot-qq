// Phase 2 离线单元测试：纯观察者 B 站客户端（无公开写接口）与独立抽帧视觉层。
import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let apiMod, visionMod

before(async () => {
  process.env.AURABOT_DATA_DIR = mkdtempSync(join(tmpdir(), 'aurabot-bili-gzr-p2-'))
  apiMod = await import('../lib/bili-api.mjs')
  visionMod = await import('../lib/vision.mjs')
})

test('bili-api：WBI 签名、findVideoId、parseCookie 与标准例子一致', () => {
  const q = apiMod.wbiSign({ foo: '114', bar: '514', zab: 1919810 }, '7cd084941338484aae1ad9425b84077c', '4932caff0ff746eab6f01bf08b70ac45', 1702204169 * 1000)
  assert.equal(q, 'bar=514&foo=114&wts=1702204169&zab=1919810&w_rid=8f6f2b5b3d485fe1886cec6a0be8c5d4')
  assert.deepEqual(apiMod.findVideoId('https://www.bilibili.com/video/BV1GJ411x7h7/?p=1'), { bvid: 'BV1GJ411x7h7' })
  assert.deepEqual(apiMod.findVideoId('av170001'), { aid: '170001' })
  assert.deepEqual(apiMod.findVideoId('https://b23.tv/abc123'), { short: 'https://b23.tv/abc123' })
  assert.deepEqual(apiMod.parseCookie('SESSDATA=a; bili_jct=b; other=x'), { SESSDATA: 'a', bili_jct: 'b' })
})

test('bili-api：纯观察者内核不暴露评论、弹幕、改资料、回复流方法', async () => {
  const calls = []
  const client = apiMod.createBiliApi({
    getCookie: () => 'SESSDATA=a; bili_jct=tok',
    fetchImpl: async (url, opts = {}) => {
      calls.push({ url: String(url), method: opts.method || 'GET', body: opts.body })
      return { ok: true, status: 200, json: async () => ({ code: 0, data: {} }) }
    },
  })
  for (const dead of ['postComment', 'postDanmaku', 'setSign', 'setFace', 'replyFeed', 'sniffImageType']) {
    assert.equal(client[dead], undefined, `观察者不应再提供 ${dead}`)
  }
  assert.equal((await client.likeVideo(123)).ok, true)
  assert.equal((await client.favVideo(123, 456)).ok, true)
  assert.equal(calls.length, 2)
  assert.equal(new URLSearchParams(calls[0].body).get('aid'), '123')
  assert.equal(new URLSearchParams(calls[1].body).get('add_media_ids'), '456')

  const noCsrf = apiMod.createBiliApi({ getCookie: () => 'SESSDATA=a' })
  await assert.rejects(() => noCsrf.likeVideo(1), /没登录/)
  await assert.rejects(() => noCsrf.favVideo(1, 2), /bili_jct/)
})

test('bili-api：playurl 返回 DASH 与 durl、recommend 仅保留 goto=av', async () => {
  const client = apiMod.createBiliApi({
    getCookie: () => 'buvid3=test',
    fetchImpl: async (url) => {
      if (url.includes('/nav')) {
        return {
          json: async () => ({
            data: {
              wbi_img: {
                img_url: 'https://i.example/7cd084941338484aae1ad9425b84077c.png',
                sub_url: 'https://i.example/4932caff0ff746eab6f01bf08b70ac45.png',
              },
            },
          }),
        }
      }
      if (url.includes('/playurl')) {
        return {
          json: async () => ({
            code: 0,
            data: {
              dash: { video: [{ base_url: 'https://cdn.example/1', codecs: 'avc1', height: 480 }], audio: [{ baseUrl: 'https://cdn.example/a' }] },
              durl: [{ order: 1, url: 'https://cdn.example/p1.mp4', length: 60000, size: 123 }, { order: 2, url: '' }],
            },
          }),
        }
      }
      if (url.includes('/rcmd')) {
        return {
          json: async () => ({
            code: 0,
            data: {
              item: [
                { goto: 'ad', bvid: 'BV1badbadbad' },
                { goto: 'av', bvid: 'BV1goodgood1', id: 11, title: '<em>好</em>视频', owner: { name: 'UP' }, stat: { view: 99 } },
              ],
            },
          }),
        }
      }
      return { json: async () => ({ code: 0, data: {} }) }
    },
  })

  const pu = await client.playurl({ bvid: 'BV1aaaaaaaaa', cid: 9 })
  assert.equal(pu.video.length, 1)
  assert.equal(pu.durl.length, 1)

  const rec = await client.recommend()
  assert.equal(rec.length, 1)
  assert.equal(rec[0].title, '好视频')
})

test('bili-api：弹幕解压、实体解码、采样与动态解析', async () => {
  assert.equal(apiMod.decodeEntities('&amp;你好&#20320;&lt;3'), '&你好你<3')
  const xml = '<?xml version="1.0"?><i><d p="1">前排放着</d><d p="2">23333</d><d p="3">a&amp;b</d></i>'
  assert.deepEqual(apiMod.pickDanmaku(apiMod.parseDanmakuXml(Buffer.from(xml)), 10), ['前排放着', 'a&b'])

  const dyn = apiMod.parseDynamic({
    id_str: '111',
    type: 'DYNAMIC_TYPE_DRAW',
    modules: {
      module_author: { name: 'UP', mid: 42, pub_ts: 100 },
      module_dynamic: {
        desc: { text: '正文 &amp; 内容' },
        major: { draw: { items: [{ src: 'https://i/1.jpg' }] } },
        additional: { type: 'ADDITIONAL_TYPE_UPOWER_LOTTERY' },
      },
    },
  })
  assert.equal(dyn.kind, 'draw')
  assert.equal(dyn.text, '正文 & 内容')
  assert.equal(dyn.lottery, true)
})

test('vision：findFfmpeg / frameTimes / pickVideoStream / probeCanSee / describeFrames', async () => {
  assert.equal(visionMod.findFfmpeg('', { hostFfmpeg: 'D:\\host\\ffmpeg.exe', exists: (p) => p === 'D:\\host\\ffmpeg.exe' }), 'D:\\host\\ffmpeg.exe')
  assert.equal(visionMod.frameTimes(600, 6).length, 6)
  assert.equal(visionMod.pickVideoStream([{ baseUrl: 'a', codecs: 'hev1', height: 1080, bandwidth: 100 }, { baseUrl: 'b', codecs: 'avc1', height: 720, bandwidth: 300 }]).baseUrl, 'b')

  assert.equal(await visionMod.probeCanSee({ config: { model: { vision: 'off' } } }), false)
  assert.equal(await visionMod.probeCanSee({ config: { model: { visionModel: { provider: 'p', model: 'v' } } }, includeVisionModel: true }), true)
  assert.equal(await visionMod.probeCanSee({ listModels: async () => [{ provider: 'p', model: 'm', vision: false }], target: { provider: 'p', model: 'm' } }), false)
  assert.equal(await visionMod.probeCanSee({ target: { provider: 'p', model: 'm' } }), null, '缺少 listModels 时优雅降级为 null')

  let asked = null
  const desc = await visionMod.describeFrames({
    ask: async (o) => { asked = o; return '  一只猫  ' },
    info: { title: '猫视频', author: 'UP', duration: 60 },
    frames: [Buffer.from('jpg')],
    model: { provider: 'p', model: 'v' },
  })
  assert.equal(desc, '一只猫')
  assert.equal(asked.images[0].mediaType, 'image/jpeg')
  assert.deepEqual(asked.model, { provider: 'p', model: 'v' })
})

test('vision：grabFrame 代理失败时自动去掉代理直连重试', async () => {
  let runs = 0
  const fakeJpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(600, 1)])
  const spawnImpl = (_exe, _args, opts) => {
    runs++
    const proc = new EventEmitter()
    proc.stdout = new EventEmitter()
    proc.stderr = new EventEmitter()
    proc.kill = () => {}
    queueMicrotask(() => {
      if (opts.env?.HTTPS_PROXY) {
        proc.stderr.emit('data', 'proxy err')
        proc.emit('close', 1)
      } else {
        proc.stdout.emit('data', fakeJpg)
        proc.emit('close', 0)
      }
    })
    return proc
  }
  const buf = await visionMod.grabFrame('ffmpeg', 'https://cdn.example/a.m4s', 10, {
    env: { HTTPS_PROXY: 'http://127.0.0.1:7890', PATH: '/bin' },
    spawnImpl,
  })
  assert.equal(runs, 2)
  assert.equal(buf.length, fakeJpg.length)
})

test('vision：lookWithVision 完整管道与模型不支持时跳过', async () => {
  const calls = []
  const r = await visionMod.lookWithVision({
    ask: async () => '画面描述',
    api: { playurl: async () => { calls.push('playurl'); return { video: [{ baseUrl: 'https://cdn.example/v.m4s' }] } } },
    info: { bvid: 'BV1aaaaaaaaa', cid: 9, duration: 100, title: 'T' },
    getSettings: () => ({ vision: true, visionFrames: 3 }),
    deps: {
      findFfmpeg: () => 'ffmpeg',
      canSeeImages: async () => true,
      assertPublicUrl: async () => calls.push('validate'),
      grabFrame: async (_e, _u, t) => { calls.push(t); return Buffer.from('f') },
    },
  })
  assert.equal(r.text, '画面描述')
  assert.equal(r.frames.length, 3)
  assert.deepEqual(calls.slice(0, 2), ['playurl', 'validate'])

  const skipped = await visionMod.lookWithVision({
    api: { playurl: async () => { throw new Error('should not call') } },
    info: { bvid: 'BV1aaaaaaaaa', cid: 9, duration: 100, title: 'T' },
    getSettings: () => ({ vision: true }),
    deps: { findFfmpeg: () => 'ffmpeg', canSeeImages: async () => false },
  })
  assert.deepEqual(skipped, { text: '', frames: [] })
})

test('bili-api：dynamicFeed 自动补全 buvid3/buvid4/DedeUserID 并复用缓存，换号失效旧 mid', async () => {
  let rawCookie = 'SESSDATA=sessA; bili_jct=jctA'
  let spiCalls = 0
  let navCalls = 0
  const feedCalls = []
  const wbiImg = {
    img_url: 'https://i.example/7cd084941338484aae1ad9425b84077c.png',
    sub_url: 'https://i.example/4932caff0ff746eab6f01bf08b70ac45.png',
  }
  const client = apiMod.createBiliApi({
    getCookie: () => rawCookie,
    fetchImpl: async (url, opts = {}) => {
      const u = String(url)
      if (u.includes('/finger/spi')) {
        spiCalls++
        return { json: async () => ({ code: 0, data: { b_3: `b3_${spiCalls}`, b_4: `b4_${spiCalls}` } }) }
      }
      if (u.includes('/web-interface/nav')) {
        navCalls++
        if (String(opts.headers?.cookie || '').includes('SESSDATA=sessA')) {
          return { json: async () => ({ data: { isLogin: true, mid: 10001, uname: 'A', wbi_img: wbiImg } }) }
        }
        return { json: async () => ({ data: { isLogin: false, mid: 0, uname: '', wbi_img: wbiImg } }) }
      }
      if (u.includes('/feed/space')) {
        feedCalls.push({ url: u, headers: opts.headers || {} })
        return {
          json: async () => ({
            code: 0,
            data: { items: [{ id_str: '9001', type: 'DYNAMIC_TYPE_WORD', modules: { module_author: { name: 'UP', mid: 42 }, module_dynamic: { desc: { text: '你好' } } } }] },
          }),
        }
      }
      return { json: async () => ({ code: 0, data: {} }) }
    },
  })

  const first = await client.dynamicFeed('3537117026191454')
  assert.equal(first.length, 1)
  assert.equal(spiCalls, 1)
  assert.equal(navCalls, 1)
  const parsed1 = apiMod.parseCookie(feedCalls[0].headers.cookie)
  assert.deepEqual(parsed1, { SESSDATA: 'sessA', bili_jct: 'jctA', buvid3: 'b3_1', buvid4: 'b4_1', DedeUserID: '10001' })
  assert.equal(feedCalls[0].headers.referer, 'https://space.bilibili.com/3537117026191454/dynamic')

  await client.dynamicFeed('3537117026191454')
  assert.equal(spiCalls, 1)
  assert.equal(navCalls, 1)

  // 切换 SESSDATA 到未登录态：不能沿用旧账号的 DedeUserID，且只查一次 nav
  rawCookie = 'SESSDATA=sessB; bili_jct=jctB'
  await client.dynamicFeed('3537117026191454')
  assert.equal(navCalls, 2)
  const parsed3 = apiMod.parseCookie(feedCalls[2].headers.cookie)
  assert.equal(parsed3.SESSDATA, 'sessB')
  assert.equal(parsed3.DedeUserID, undefined)

  await client.dynamicFeed('3537117026191454')
  assert.equal(navCalls, 2, '同一未登录 SESSDATA 不应反复调 nav')
})

test('bili-api：dynamicFeed 遇到 HTTP 412 刷新指纹与登录态后重试一次（两次仍 412 则失败）', async () => {
  let spiCalls = 0
  let navCalls = 0
  let feedAttempts = 0
  let failBoth = false
  const wbiImg = {
    img_url: 'https://i.example/7cd084941338484aae1ad9425b84077c.png',
    sub_url: 'https://i.example/4932caff0ff746eab6f01bf08b70ac45.png',
  }
  const client = apiMod.createBiliApi({
    getCookie: () => 'SESSDATA=sess1; bili_jct=jct1',
    fetchImpl: async (url, opts = {}) => {
      const u = String(url)
      if (u.includes('/finger/spi')) {
        spiCalls++
        return { json: async () => ({ code: 0, data: { b_3: `b3_${spiCalls}`, b_4: `b4_${spiCalls}` } }) }
      }
      if (u.includes('/web-interface/nav')) {
        navCalls++
        return { json: async () => ({ data: { isLogin: true, mid: 20002, uname: 'B', wbi_img: wbiImg } }) }
      }
      if (u.includes('/feed/space')) {
        feedAttempts++
        if (failBoth || feedAttempts === 1) {
          return { ok: false, status: 412, json: async () => { throw new Error('not json') } }
        }
        const ck = apiMod.parseCookie(opts.headers?.cookie || '')
        assert.equal(ck.buvid3, 'b3_2')
        assert.equal(ck.buvid4, 'b4_2')
        assert.equal(ck.DedeUserID, '20002')
        return {
          json: async () => ({
            code: 0,
            data: { items: [{ id_str: '9002', type: 'DYNAMIC_TYPE_WORD', modules: { module_author: { name: 'UP', mid: 42 }, module_dynamic: { desc: { text: '重试成功' } } } }] },
          }),
        }
      }
      return { json: async () => ({ code: 0, data: {} }) }
    },
  })

  const items = await client.dynamicFeed('3537117026191454')
  assert.equal(items.length, 1)
  assert.equal(items[0].text, '重试成功')
  assert.equal(feedAttempts, 2)
  assert.equal(spiCalls, 2)
  assert.equal(navCalls, 2)

  feedAttempts = 0
  failBoth = true
  await assert.rejects(() => client.dynamicFeed('3537117026191454'), /412/)
  assert.equal(feedAttempts, 2)
})

test('bili-api：parseDynamic 读取 opus.title、hasMore、图片去重，parseOpusDetail 与 opusDetail 正常解析及 412 重试', async () => {
  const dyn = apiMod.parseDynamic({
    id_str: '1281990928384393219',
    type: 'DYNAMIC_TYPE_ARTICLE',
    modules: {
      module_author: { name: '嘟嘟脸恶作剧', mid: 3537117026191454, pub_ts: 1797325173 },
      module_dynamic: {
        major: {
          opus: {
            title: '《嘟嘟脸恶作剧》活动更新一览',
            summary: { text: '圣团长们大家好\n...', has_more: true },
            pics: [{ url: 'https://i/1.jpg' }, { url: 'https://i/1.jpg' }],
          },
        },
      },
    },
  })
  assert.equal(dyn.title, '《嘟嘟脸恶作剧》活动更新一览')
  assert.equal(dyn.hasMore, true)
  assert.deepEqual(dyn.images, ['https://i/1.jpg'])

  const parsed = apiMod.parseOpusDetail({
    item: {
      modules: [
        { module_type: 'MODULE_TYPE_TITLE', module_title: { text: '《更新一览》&amp; 福利' } },
        { module_type: 'MODULE_TYPE_TOP', module_top: { display: { album: { pics: [{ url: 'https://i/top.jpg' }] } } } },
        {
          module_type: 'MODULE_TYPE_CONTENT',
          module_content: {
            paragraphs: [
              { para_type: 1, text: { nodes: [{ word: { words: '第一段' } }] } },
              { para_type: 2, pic: { pics: [{ url: 'https://i/top.jpg' }, { url: 'https://i/body.jpg' }] } },
              { para_type: 1, heading: { nodes: [{ word: { words: '二、卡池' } }] } },
              { para_type: 1, list: { items: [{ nodes: [{ rich: { text: '角色A' } }] }] } },
            ],
          },
        },
      ],
    },
  })
  assert.equal(parsed.title, '《更新一览》& 福利')
  assert.equal(parsed.text, '第一段\n二、卡池\n角色A')
  assert.deepEqual(parsed.images, ['https://i/top.jpg', 'https://i/body.jpg'])

  let opusCalls = 0
  const wbiImg = {
    img_url: 'https://i.example/7cd084941338484aae1ad9425b84077c.png',
    sub_url: 'https://i.example/4932caff0ff746eab6f01bf08b70ac45.png',
  }
  const client = apiMod.createBiliApi({
    getCookie: () => 'SESSDATA=s; bili_jct=j',
    fetchImpl: async (url) => {
      const u = String(url)
      if (u.includes('/finger/spi')) return { json: async () => ({ code: 0, data: { b_3: 'b3', b_4: 'b4' } }) }
      if (u.includes('/web-interface/nav')) return { json: async () => ({ data: { isLogin: true, mid: 1, wbi_img: wbiImg } }) }
      if (u.includes('/opus/detail')) {
        opusCalls++
        if (opusCalls === 1) return { ok: false, status: 412, json: async () => { throw new Error('412') } }
        return {
          json: async () => ({
            code: 0,
            data: {
              item: {
                modules: [
                  { module_type: 'MODULE_TYPE_TITLE', module_title: { text: '完整标题' } },
                  { module_type: 'MODULE_TYPE_CONTENT', module_content: { paragraphs: [{ para_type: 1, text: { nodes: [{ word: { words: '完整正文' } }] } }] } },
                ],
              },
            },
          }),
        }
      }
      return { json: async () => ({ code: 0, data: {} }) }
    },
  })
  const detail = await client.opusDetail('1281990928384393219')
  assert.equal(opusCalls, 2)
  assert.equal(detail.title, '完整标题')
  assert.equal(detail.text, '完整正文')
})
