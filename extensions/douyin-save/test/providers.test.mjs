// Phase 1 离线单元测试：链接提取/分类/短链展开、抖音 _ROUTER_DATA 解析、B 站 WBI/多P/选流/字幕/评论/直播/主页。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  pickLink, platformOf, isShortLink, expandShortUrl, classifyLink, parseBlacklist, inBlacklist,
} from '../lib/links.mjs'
import {
  toNoWatermarkUrl, expandDouyinPlayUrls, extractRouterData, normalizeDouyinItem, parseDouyin, fetchDouyinComments, resetTtwidCache,
} from '../lib/providers/douyin.mjs'
import {
  parseBiliCookie, wbiSign, pickBiliStream, createBiliProvider,
} from '../lib/providers/bilibili.mjs'
import { createMediaResolver } from '../lib/providers/index.mjs'

function makeRouterHtml(loaderData) {
  return `<!doctype html><html><head><title>分享页</title></head><body><script>window._ROUTER_DATA = ${JSON.stringify({ loaderData })};</script></body></html>`
}

// ---------- links.mjs ----------

test('links：提取链接、去掉末尾标点、屏蔽冒名域名', () => {
  assert.equal(pickLink('2.51 复制打开抖音 https://v.douyin.com/51etr3NbKwA/ bAT:/'), 'https://v.douyin.com/51etr3NbKwA/')
  assert.equal(pickLink('看这个 https://www.bilibili.com/video/BV15taP6pES7?p=2），'), 'https://www.bilibili.com/video/BV15taP6pES7?p=2')
  assert.equal(pickLink('https://notbilibili.com/video/BV1'), '')
  assert.equal(pickLink('https://fake-b23.tv.example.com/x'), '')
  assert.equal(pickLink('https://www.tiktok.com/@a/video/1'), '')
  assert.equal(platformOf('https://b23.tv/abc'), 'bilibili')
  assert.equal(platformOf('https://v.douyin.com/abc/'), 'douyin')
  assert.equal(isShortLink('https://v.douyin.com/abc/'), true)
  assert.equal(isShortLink('https://b23.tv/abc'), true)
  assert.equal(isShortLink('https://www.bilibili.com/video/BV1xx411c7mD'), false)
})

test('links：expandShortUrl 支持多跳 3xx 与相对 Location', async () => {
  const hops = []
  const fakeFetch = async (url) => {
    hops.push(String(url))
    if (hops.length === 1) return new Response('', { status: 302, headers: { location: '/step2' } })
    if (hops.length === 2) return new Response('', { status: 301, headers: { location: 'https://www.iesdouyin.com/share/video/7321899835906657577/?region=CN' } })
    return new Response('ok', { status: 200 })
  }
  const out = await expandShortUrl('https://v.douyin.com/abc/', { fetchImpl: fakeFetch })
  assert.equal(hops[1], 'https://v.douyin.com/step2')
  assert.equal(out, 'https://www.iesdouyin.com/share/video/7321899835906657577/?region=CN')
})

test('links：classifyLink 识别抖音和 B 站全部目标形态', () => {
  assert.deepEqual(classifyLink('https://www.douyin.com/video/123456'), {
    platform: 'douyin', targetKind: 'video', id: '123456', aid: '', bvid: '', page: 1, url: 'https://www.douyin.com/video/123456',
  })
  assert.equal(classifyLink('https://www.douyin.com/discover?modal_id=998877').targetKind, 'video')
  assert.equal(classifyLink('https://www.douyin.com/discover?modal_id=998877').id, '998877')
  assert.equal(classifyLink('https://www.iesdouyin.com/share/note/556677/').targetKind, 'image_album')
  assert.equal(classifyLink('https://www.douyin.com/slides/556677').targetKind, 'image_album')
  assert.equal(classifyLink('https://live.douyin.com/12345').targetKind, 'live')
  assert.equal(classifyLink('https://www.iesdouyin.com/webcast/reflow/889900').targetKind, 'live')
  assert.equal(classifyLink('https://www.douyin.com/user/MS4wLjABAAAA123').targetKind, 'profile')

  const bMulti = classifyLink('https://www.bilibili.com/video/BV1GJ411x7h7?p=3')
  assert.equal(bMulti.platform, 'bilibili')
  assert.equal(bMulti.targetKind, 'video')
  assert.equal(bMulti.bvid, 'BV1GJ411x7h7')
  assert.equal(bMulti.page, 3)

  assert.equal(classifyLink('https://www.bilibili.com/video/av170001').aid, '170001')
  assert.equal(classifyLink('https://live.bilibili.com/6').targetKind, 'live')
  assert.equal(classifyLink('https://space.bilibili.com/2').targetKind, 'profile')
  assert.deepEqual(parseBlacklist(' 100, 200；300 '), ['100', '200', '300'])
  assert.equal(inBlacklist(['100'], { groupId: '100', userId: '9' }), true)
})

// ---------- providers/douyin.mjs ----------

test('douyin：视频去水印、标签提取与统计归一化', async () => {
  const html = makeRouterHtml({
    'video_(id)/page': {
      videoInfoRes: {
        item_list: [{
          aweme_id: '7321899835906657577',
          aweme_type: 0,
          desc: '猫咪日常 #萌宠 #治愈',
          create_time: 1700000000,
          author: { nickname: '橘猫', uid: 'u1', avatar_thumb: { url_list: ['https://p3.douyinpic.com/a.jpg'] } },
          statistics: { digg_count: 120, comment_count: 15, collect_count: 30, share_count: 8, play_count: 5000 },
          text_extra: [{ hashtag_name: '萌宠' }, { hashtag_name: '日常' }],
          video: {
            duration: 18500,
            width: 1080,
            height: 1920,
            cover: { url_list: ['https://p3.douyinpic.com/cover.jpg'] },
            play_addr: { url_list: ['https://aweme.snssdk.com/aweme/v1/playwm/?video_id=abc'], data_size: 2048000 },
          },
          music: {
            title: '原声 - 橘猫',
            author: '橘猫',
            duration: 19,
            play_url: { url_list: ['https://sf3.music.com/bgm.mp3'] },
          },
        }],
      },
    },
  })
  assert.equal(toNoWatermarkUrl('https://aweme.snssdk.com/aweme/v1/playwm/?video_id=a'), 'https://aweme.snssdk.com/aweme/v1/play/?video_id=a')
  assert.ok(extractRouterData(html)?.loaderData)

  const post = await parseDouyin(classifyLink('https://www.douyin.com/video/7321899835906657577'), {
    fetchImpl: async () => new Response(html, { status: 200 }),
  })
  assert.equal(post.platform, 'douyin')
  assert.equal(post.kind, 'video')
  assert.equal(post.contentId, '7321899835906657577')
  assert.equal(post.durationMs, 18500)
  assert.deepEqual(post.tags, ['萌宠', '日常', '治愈'])
  assert.equal(post.media.video.url, 'https://aweme.snssdk.com/aweme/v1/play/?video_id=abc')
  assert.equal(post.media.audio.url, 'https://sf3.music.com/bgm.mp3')
  assert.equal(post.stats.likes, 120)
})

test('douyin：图集归一化与 RENDER_DATA 兜底', async () => {
  const payload = {
    loaderData: {
      'note_(id)/page': {
        noteInfoRes: {
          item_list: [{
            aweme_id: '7399001122',
            aweme_type: 68,
            desc: '三张风景图',
            images: [
              { url_list: ['https://p3.douyinpic.com/1.webp'], width: 1080, height: 1440 },
              { url_list: ['https://p3.douyinpic.com/2.webp'], width: 1080, height: 1440 },
            ],
            music: { title: '纯音乐', author: 'A', play_url: { url_list: ['https://sf3.music.com/n.mp3'] } },
          }],
        },
      },
    },
  }
  const renderHtml = `<script id="RENDER_DATA" type="application/json">${encodeURIComponent(JSON.stringify(payload))}</script>`
  const post = await parseDouyin(classifyLink('https://www.iesdouyin.com/share/note/7399001122/'), {
    fetchImpl: async () => new Response(renderHtml, { status: 200 }),
  })
  assert.equal(post.kind, 'image_album')
  assert.equal(post.media.images.length, 2)
  assert.equal(post.media.video, null)
  assert.equal(post.media.audio.title, '纯音乐')
})

test('douyin：直播间与作者主页友好识别及风控降级', async () => {
  const livePost = await parseDouyin(classifyLink('https://live.douyin.com/778899'), {
    fetchImpl: async () => new Response(JSON.stringify({
      data: {
        data: [{ id_str: '778899', title: '深夜聊天室', status: 2, user_count: 320, cover: { url_list: ['https://p3.douyinpic.com/live.jpg'] }, owner: { nickname: '主播A' } }],
      },
    }), { status: 200 }),
  })
  assert.equal(livePost.kind, 'live')
  assert.equal(livePost.live.status, 1)
  assert.equal(livePost.live.viewers, 320)

  const profileHtml = makeRouterHtml({
    'user_(id)/page': {
      userInfoRes: {
        user_info: { nickname: '摄影师小王', signature: '分享光影', follower_count: 12000, aweme_count: 85, total_favorited: 99000 },
      },
    },
  })
  const profilePost = await parseDouyin(classifyLink('https://www.douyin.com/user/MS4wLjAB_test'), {
    fetchImpl: async () => new Response(profileHtml, { status: 200 }),
  })
  assert.equal(profilePost.kind, 'profile')
  assert.equal(profilePost.profile.name, '摄影师小王')
  assert.equal(profilePost.profile.followers, 12000)

  const captchaHtml = '<html><head><title>验证码</title></head><body>请完成安全验证滑块 verifycenter</body></html>'
  await assert.rejects(
    () => parseDouyin(classifyLink('https://www.douyin.com/video/111'), {
      fetchImpl: async () => new Response(captchaHtml, { status: 200 }),
    }),
    /安全验证|douyinCookie/,
  )
})

test('douyin：自动申请并缓存匿名 ttwid，不覆盖用户自带 ttwid', async () => {
  resetTtwidCache()
  let ttwidReq = 0
  const seenCookies = []
  const html = makeRouterHtml({
    'video_(id)/page': {
      videoInfoRes: {
        item_list: [{ aweme_id: '777', desc: '自动ttwid测试', video: { duration: 4000, play_addr: { url_list: ['https://cdn/play/v.mp4'] } } }],
      },
    },
  })
  const fakeFetch = async (url, init) => {
    const u = String(url)
    if (u.includes('ttwid.bytedance.com/ttwid/union/register/')) {
      ttwidReq++
      return new Response('{"status_code":0}', { status: 200, headers: { 'set-cookie': 'ttwid=anon_123; Path=/; HttpOnly' } })
    }
    seenCookies.push(init?.headers?.cookie || '')
    return new Response(html, { status: 200 })
  }

  const p1 = await parseDouyin(classifyLink('https://www.douyin.com/video/777'), { fetchImpl: fakeFetch })
  const p2 = await parseDouyin(classifyLink('https://www.douyin.com/video/778'), { fetchImpl: fakeFetch })
  assert.equal(p1.contentId, '777')
  assert.equal(p2.contentId, '777')
  assert.equal(ttwidReq, 1, 'ttwid 应缓存复用，不每次重复申请')
  assert.deepEqual(seenCookies, ['ttwid=anon_123', 'ttwid=anon_123'])

  await parseDouyin(classifyLink('https://www.douyin.com/video/779'), { cookie: 'ttwid=user_999; sessionid=abc', fetchImpl: fakeFetch })
  assert.equal(ttwidReq, 1)
  assert.equal(seenCookies[2], 'ttwid=user_999; sessionid=abc', '用户自带 ttwid 时不覆盖')
  resetTtwidCache()
})

test('douyin：识别 filter_list 过滤原因，不被正常页面 SDK 中的 captcha 字样误判', async () => {
  resetTtwidCache()
  const filteredHtml = '<!doctype html><html><script>var sdk = { captcha: true };</script>'
    + `<script>window._ROUTER_DATA = ${JSON.stringify({
      loaderData: {
        'note_(id)/page': {
          videoInfoRes: {
            filter_list: [{ aweme_id: '999', filter_reason: 'author_invalid&status_audit_self_see' }],
            item_list: [],
          },
        },
      },
    })};</script></html>`
  await assert.rejects(
    () => parseDouyin(classifyLink('https://www.iesdouyin.com/share/note/999/'), {
      cookie: 'ttwid=user_1',
      fetchImpl: async () => new Response(filteredHtml, { status: 200 }),
    }),
    /已删除、设为私密或暂不可访问（author_invalid&status_audit_self_see）/,
  )
})

test('douyin：热评接口成功与风控拦截降级', async () => {
  const post = normalizeDouyinItem({ aweme_id: '9001', desc: '测试' })
  const ok = await fetchDouyinComments(post, {
    fetchImpl: async () => new Response(JSON.stringify({
      status_code: 0,
      comments: [{ cid: 'c1', text: '真不错', digg_count: 42, reply_comment_total: 3, stick_position: 1, user: { nickname: '网友A', uid: '1' } }],
    }), { status: 200 }),
  })
  assert.equal(ok.ok, true)
  assert.equal(ok.items[0].is_pinned, true)
  assert.equal(ok.items[0].digg_count, 42)

  const blocked = await fetchDouyinComments(post, {
    fetchImpl: async () => new Response(JSON.stringify({ status_code: 2154 }), { status: 200 }),
  })
  assert.equal(blocked.ok, false)
  assert.equal(blocked.riskControl, true)
  assert.match(blocked.message, /douyinCookie/)
})

// ---------- providers/bilibili.mjs ----------

test('bilibili：Cookie 过滤与 WBI 签名稳定一致', () => {
  assert.deepEqual(parseBiliCookie('SESSDATA=abc; evil=1; buvid3=b3'), { SESSDATA: 'abc', buvid3: 'b3' })
  const q1 = wbiSign({ bvid: 'BV1GJ411x7h7' }, '7cd084941338484aae1ad9425b84077c', '4932caff0ff746eab6f01bf08b70ac45', 1700000000000)
  const q2 = wbiSign({ bvid: 'BV1GJ411x7h7' }, '7cd084941338484aae1ad9425b84077c', '4932caff0ff746eab6f01bf08b70ac45', 1700000000000)
  assert.equal(q1, q2)
  assert.match(q1, /w_rid=[0-9a-f]{32}$/)
})

test('bilibili：pickBiliStream 按 maxMB 预算自动选流', () => {
  const playData = {
    quality: 80,
    dash: {
      video: [
        { id: 80, width: 1920, height: 1080, codecs: 'avc1.640028', bandwidth: 4_000_000, baseUrl: 'https://cdn/1080.m4s' },
        { id: 64, width: 1280, height: 720, codecs: 'avc1.64001f', bandwidth: 1_800_000, baseUrl: 'https://cdn/720.m4s' },
        { id: 32, width: 852, height: 480, codecs: 'avc1.64001e', bandwidth: 700_000, baseUrl: 'https://cdn/480.m4s' },
      ],
      audio: [
        { id: 30280, bandwidth: 192_000, codecs: 'mp4a.40.2', baseUrl: 'https://cdn/audio.m4s' },
      ],
    },
  }
  // 100 秒视频：1080p ~ 52MB，720p ~ 25MB，480p ~ 11MB
  const pick30 = pickBiliStream(playData, { maxMB: 30, durationSec: 100 })
  assert.equal(pick30.video.mode, 'dash')
  assert.equal(pick30.video.quality, 64)
  assert.equal(pick30.video.overLimit, false)

  const pick5 = pickBiliStream(playData, { maxMB: 5, durationSec: 100 })
  assert.equal(pick5.video.quality, 32)
  assert.equal(pick5.video.overLimit, true)

  const durlPick = pickBiliStream({
    quality: 64,
    durl: [{ url: 'https://cdn/prog.mp4', size: 12 * 1024 * 1024 }],
    dash: playData.dash,
  }, { maxMB: 200, durationSec: 100 })
  assert.equal(durlPick.video.mode, 'durl')
  assert.equal(durlPick.video.needMux, false)
})

test('bilibili：多 P 视频 (?p=2)、字幕、热评、直播间与 UP 主主页', async () => {
  const fakeFetch = async (url) => {
    const u = String(url)
    const ok = (data) => new Response(JSON.stringify({ code: 0, data }), { status: 200 })
    if (u.includes('/x/frontend/finger/spi')) return ok({ b_3: 'B3_TEST' })
    if (u.includes('/x/web-interface/nav')) return ok({ wbi_img: { img_url: 'https://i0.hdslb.com/7cd084941338484aae1ad9425b84077c.png', sub_url: 'https://i0.hdslb.com/4932caff0ff746eab6f01bf08b70ac45.png' } })
    if (u.includes('/x/web-interface/wbi/view')) {
      return ok({
        bvid: 'BV17x411w7KC', aid: 170001, cid: 1001, title: '合集课程', desc: '课程简介',
        duration: 300, pubdate: 1700000000, tname: '科技', pic: 'https://i0.hdslb.com/cover.jpg',
        owner: { name: '老师A', mid: 99, face: 'https://i0.hdslb.com/face.jpg' },
        stat: { view: 9000, like: 500, reply: 30, favorite: 200, share: 10 },
        pages: [
          { page: 1, cid: 1001, part: '导学', duration: 100 },
          { page: 2, cid: 1002, part: '进阶实战', duration: 200 },
        ],
      })
    }
    if (u.includes('/x/player/playurl') || u.includes('/x/player/wbi/playurl')) {
      assert.match(u, /cid=1002/, '多 P 链接 ?p=2 必须请求 P2 的 cid')
      return ok({ quality: 64, durl: [{ url: 'https://cdn.bili/p2.mp4', size: 15_000_000 }] })
    }
    if (u.includes('/x/player/wbi/v2')) {
      return ok({ subtitle: { subtitles: [{ lan: 'zh-CN', lan_doc: '中文', subtitle_url: '//aisub.hdslb.com/sub.json' }] } })
    }
    if (u.includes('aisub.hdslb.com/sub.json')) {
      return new Response(JSON.stringify({ body: [{ content: '第一句字幕' }, { content: '第二句字幕' }] }), { status: 200 })
    }
    if (u.includes('/x/v2/reply/wbi/main')) {
      return ok({ top_replies: [{ rpid: 1, like: 99, rcount: 2, mid: 10, member: { uname: '置顶君' }, content: { message: '课代表来了' } }], replies: [] })
    }
    if (u.includes('api.live.bilibili.com/room/v1/Room/get_info')) {
      return ok({ room_id: 6, uid: 2, title: 'B站测试直播', live_status: 1, online: 520, area_name: '聊天', user_cover: 'https://i0.hdslb.com/live.jpg' })
    }
    if (u.includes('api.live.bilibili.com/live_user/v1/Master/info')) {
      return ok({ info: { uname: '碧诗', face: 'https://i0.hdslb.com/face2.jpg' } })
    }
    if (u.includes('/x/web-interface/card')) {
      return ok({ follower: 100000, archive_count: 42, like_num: 50000, card: { mid: 2, name: '碧诗', sign: 'B站二号员工', face: 'https://i0.hdslb.com/face2.jpg' } })
    }
    return new Response('not found', { status: 404 })
  }

  const bili = createBiliProvider({ fetchImpl: fakeFetch })
  const post = await bili.parseVideo(classifyLink('https://www.bilibili.com/video/BV17x411w7KC?p=2'))
  assert.equal(post.cid, '1002')
  assert.equal(post.partIndex, 2)
  assert.match(post.title, /P2 进阶实战/)
  assert.equal(post.media.video.url, 'https://cdn.bili/p2.mp4')

  assert.equal(await bili.fetchSubtitle(post), '第一句字幕 第二句字幕')
  const cm = await bili.fetchComments(post)
  assert.equal(cm.ok, true)
  assert.equal(cm.items[0].is_pinned, true)
  assert.equal(cm.items[0].text, '课代表来了')

  const live = await bili.parseLive(classifyLink('https://live.bilibili.com/6'))
  assert.equal(live.kind, 'live')
  assert.equal(live.live.status, 1)
  assert.equal(live.author.name, '碧诗')

  const prof = await bili.parseProfile(classifyLink('https://space.bilibili.com/2'))
  assert.equal(prof.kind, 'profile')
  assert.equal(prof.profile.followers, 100000)
})

// ---------- providers/index.mjs ----------

test('resolver：短链跳转重试 + Hybrid 路由 + 直播/主页评论提示', async () => {
  let shortAttempts = 0
  const html = makeRouterHtml({
    'video_(id)/page': {
      videoInfoRes: {
        item_list: [{ aweme_id: '888', desc: '短链视频', video: { duration: 5000, play_addr: { url_list: ['https://cdn/playwm/v.mp4'] } } }],
      },
    },
  })
  const resolver = createMediaResolver({
    settings: () => ({ maxMB: 200 }),
    fetchImpl: async (url) => {
      const u = String(url)
      if (u.startsWith('https://v.douyin.com/')) {
        shortAttempts++
        if (shortAttempts === 1) throw new Error('network reset')
        return new Response('', { status: 302, headers: { location: 'https://www.iesdouyin.com/share/video/888/' } })
      }
      if (u.includes('iesdouyin.com/share/video/888')) return new Response(html, { status: 200 })
      return new Response('{}', { status: 404 })
    },
  })

  const res = await resolver.resolve('快看 https://v.douyin.com/retryMe/')
  assert.equal(shortAttempts, 2)
  assert.equal(res.post.contentId, '888')
  assert.equal(res.post.media.video.url, 'https://cdn/play/v.mp4')

  const noComments = await resolver.comments({ platform: 'douyin', kind: 'live' })
  assert.equal(noComments.ok, false)
  assert.match(noComments.message, /直播间/)
})

test('douyin：expandDouyinPlayUrls 为 line=0 优先补 line=1，无 line 参数保留原序补备选并去重', () => {
  assert.deepEqual(
    expandDouyinPlayUrls([
      'https://aweme.snssdk.com/aweme/v1/playwm/?video_id=v1&ratio=720p&line=0',
      'https://aweme.snssdk.com/aweme/v1/play/?video_id=v1&ratio=720p&line=0',
    ]),
    [
      'https://aweme.snssdk.com/aweme/v1/play/?video_id=v1&ratio=720p&line=1',
      'https://aweme.snssdk.com/aweme/v1/play/?video_id=v1&ratio=720p&line=0',
    ],
  )
  assert.deepEqual(
    expandDouyinPlayUrls(['https://aweme.snssdk.com/aweme/v1/play/?video_id=v2&ratio=720p&line=1']),
    [
      'https://aweme.snssdk.com/aweme/v1/play/?video_id=v2&ratio=720p&line=1',
      'https://aweme.snssdk.com/aweme/v1/play/?video_id=v2&ratio=720p&line=0',
    ],
  )
  assert.deepEqual(
    expandDouyinPlayUrls(['https://aweme.snssdk.com/aweme/v1/playwm/?video_id=abc']),
    [
      'https://aweme.snssdk.com/aweme/v1/play/?video_id=abc',
      'https://aweme.snssdk.com/aweme/v1/play/?video_id=abc&line=1',
    ],
  )
  assert.deepEqual(
    expandDouyinPlayUrls(['https://cdn.example/video.mp4?line=0']),
    ['https://cdn.example/video.mp4?line=0'],
  )
})

test('douyin：fetchSharePage 遇到 502 瞬时错误自动重试 1 次并成功', async () => {
  resetTtwidCache()
  const html = makeRouterHtml({
    'video_(id)/page': {
      videoInfoRes: {
        item_list: [{
          aweme_id: '7321899835906657599',
          desc: '重试成功',
          video: { duration: 4000, play_addr: { url_list: ['https://cdn/play/ok.mp4'] } },
        }],
      },
    },
  })
  let pageCalls = 0
  const post = await parseDouyin(classifyLink('https://www.douyin.com/video/7321899835906657599'), {
    fetchImpl: async (url) => {
      if (String(url).includes('ttwid.bytedance.com')) {
        return new Response('{}', { status: 200, headers: { 'set-cookie': 'ttwid=mock-ttwid; Path=/' } })
      }
      pageCalls++
      if (pageCalls === 1) return new Response('bad gateway', { status: 502 })
      return new Response(html, { status: 200 })
    },
  })
  assert.equal(pageCalls, 2)
  assert.equal(post.title, '重试成功')
})
