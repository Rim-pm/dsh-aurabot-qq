// Phase 2 离线单元测试：ffmpeg 多路径探测、图集 9 张截断、DASH 合并/预算、BGM 语音/文件降级、video-understand 桥接、历史与缓存。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  detectFfmpeg, grab, deliver, deliverBgm, formatPostMeta,
} from '../lib/media.mjs'
import {
  getVideoUnderstand, understandStatus, transcribePost,
} from '../lib/understand.mjs'
import { createHistoryStore, todayKey } from '../lib/history.mjs'

function makeMockApi({
  dataRoot,
  workspaceDir,
  config = {},
  vu = null,
  voiceErr = null,
  sendSegmentsImpl = null,
  sendImageImpl = null,
  sendFileImpl = null,
  onebotCallImpl = null,
} = {}) {
  const sent = []
  const images = []
  const files = []
  const voices = []
  const onebot = []
  return {
    sent,
    images,
    files,
    voices,
    onebot,
    api: {
      config: () => ({ ownerQQ: '1', workspaceDir: workspaceDir || dataRoot, ...config }),
      dataDir: (name) => join(dataRoot, name),
      use: (id) => (id === 'video-understand' ? vu : null),
      log: { info() {}, warn() {}, error() {}, debug() {} },
      sendText: async (chatId, text) => sent.push({ chatId, text }),
      sendImage: async (chatId, file) => {
        if (sendImageImpl) return await sendImageImpl(chatId, file)
        images.push({ chatId, file })
      },
      sendSegments: async (chatId, segs) => (sendSegmentsImpl ? await sendSegmentsImpl(chatId, segs) : undefined),
      sendFile: async (chatId, file, name) => {
        if (sendFileImpl) return await sendFileImpl(chatId, file, name)
        files.push({ chatId, file, name })
      },
      sendVoiceFile: async (chatId, file, note) => {
        if (voiceErr) throw voiceErr
        voices.push({ chatId, file, note })
      },
      core: {
        media: { ffmpegPath: () => '' },
        onebot: {
          call: async (action, params) => {
            onebot.push({ action, params })
            if (onebotCallImpl) return await onebotCallImpl(action, params)
            return {}
          },
        },
      },
    },
  }
}

// ---------- detectFfmpeg ----------

test('detectFfmpeg：按设置项 > 宿主 > PATH > 常见路径探测，默认 ffmpeg 不盲信', () => {
  assert.equal(detectFfmpeg('/custom/ffmpeg', null, { exists: (p) => p === '/custom/ffmpeg' }), '/custom/ffmpeg')
  assert.equal(detectFfmpeg('ffmpeg', { core: { media: { ffmpegPath: () => '/host/ffmpeg' } } }, { exists: (p) => p === '/host/ffmpeg' }), '/host/ffmpeg')
  assert.equal(detectFfmpeg('ffmpeg', null, {
    pathEnv: '/usr/local/bin:/opt/tools',
    platform: 'linux',
    exists: (p) => p === '/opt/tools/ffmpeg' || p === join('/opt/tools', 'ffmpeg'),
  }), join('/opt/tools', 'ffmpeg'))
  assert.equal(detectFfmpeg('', null, { pathEnv: '', platform: 'linux', exists: (p) => p === '/usr/bin/ffmpeg' }), '/usr/bin/ffmpeg')
  assert.equal(detectFfmpeg('', null, { pathEnv: '', exists: () => false }), '')
})

// ---------- media.mjs：grab / 图集 9 张截断 / DASH 合并 ----------

test('grab：超过 maxBytes 提前按 content-length 拦截', async () => {
    await assert.rejects(
    () => grab('https://cdn.example/big.mp4', {
      maxBytes: 1024,
      fetchImpl: async () => new Response('x', { status: 200, headers: { 'content-length': '2048000' } }),
    }),
    /媒体太大/,
  )
})

test('grab：流式读取中途断流卡死时按 stallTimeoutMs 快速中止', async () => {
  let streamCtrl
  const stalledStream = new ReadableStream({
    start(controller) {
      streamCtrl = controller
      controller.enqueue(new Uint8Array([1, 2, 3, 4]))
    },
  })
  await assert.rejects(
    () => grab('https://cdn.example/stall.mp4', {
      timeoutMs: 5000,
      stallTimeoutMs: 40,
      fetchImpl: async (_url, init) => {
        init.signal.addEventListener('abort', () => {
          try { streamCtrl?.error(new DOMException('Aborted', 'AbortError')) } catch {}
        })
        return new Response(stalledStream, { status: 200 })
      },
    }),
    /下载中途卡住/,
  )
})

test('grab：无 content-length 时流式累加超过 maxBytes 提前拦截', async () => {
  const bigStream = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(600))
      controller.enqueue(new Uint8Array(600))
      controller.close()
    },
  })
  await assert.rejects(
    () => grab('https://cdn.example/chunked.mp4', {
      maxBytes: 1024,
      fetchImpl: async () => new Response(bigStream, { status: 200 }),
    }),
    /媒体太大/,
  )
})

test('deliver：首条视频线路超时或失败时自动切换备选线路并发送成功', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dy-p2-fallback-'))
  const box = makeMockApi({ dataRoot: dir })
  const tried = []
  try {
    const r = await deliver(
      box.api,
      { chatId: 'private:1', kind: 'private', userId: '1' },
      {
        platform: 'douyin',
        kind: 'video',
        title: '双线容灾测试',
        media: {
          video: {
            url: 'https://cdn.example/bad.mp4',
            urls: ['https://cdn.example/bad.mp4', 'https://cdn.example/good.mp4'],
          },
        },
      },
      { videoMode: 'video', maxMB: 200 },
      {
        fetchImpl: async (url) => {
          tried.push(String(url))
          if (String(url).includes('bad.mp4')) throw new Error('下载中途卡住（长时间无数据）')
          return new Response(Buffer.from([0, 1, 2, 3]), { status: 200, headers: { 'content-type': 'video/mp4' } })
        },
      },
    )
    assert.equal(r.ok, true)
    assert.deepEqual(tried, ['https://cdn.example/bad.mp4', 'https://cdn.example/good.mp4'])
    assert.equal(box.onebot.length, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('deliver：图集超过 9 张时严守上限 <= 9 张', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dy-p2-album-'))
  const box = makeMockApi({ dataRoot: dir })
  try {
    const imgs = Array.from({ length: 15 }, (_, i) => ({ urls: [`https://cdn.example/${i + 1}.jpg`] }))
    const r = await deliver(
      box.api,
      { chatId: 'private:1', kind: 'private', userId: '1' },
      { platform: 'douyin', kind: 'image_album', title: '超长图集', media: { images: imgs } },
      { maxImages: 20 },
      { fetchImpl: async () => new Response(Buffer.from([0xff, 0xd8, 0xff, 1]), { status: 200, headers: { 'content-type': 'image/jpeg' } }) },
    )
    assert.equal(r.ok, true)
    assert.equal(box.images.length, 9, '硬截断在 9 张以内')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('deliver：B 站 DASH 分轨缺少 ffmpeg 时给清晰提示，有 ffmpeg 时合并发送', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dy-p2-dash-'))
  const box = makeMockApi({ dataRoot: dir })
  const fakePost = {
    platform: 'bilibili',
    kind: 'video',
    title: 'DASH 测试',
    parts: [{ page: 1 }, { page: 2 }],
    partIndex: 2,
    media: {
      video: {
        mode: 'dash',
        needMux: true,
        url: 'https://cdn.bili/v.m4s',
        audioUrl: 'https://cdn.bili/a.m4s',
        estimatedBytes: 1024,
      },
    },
  }
  try {
    const noFf = await deliver(
      box.api,
      { chatId: 'private:1', kind: 'private', userId: '1' },
      fakePost,
      { ffmpeg: '', maxMB: 200 },
      { fetchImpl: async () => new Response('x', { status: 200 }), detectFfmpegImpl: () => '' },
    )
    assert.equal(noFf.ok, false)
    assert.match(noFf.message, /ffmpeg/)

    const fakeFf = join(dir, 'ffmpeg-bin')
    writeFileSync(fakeFf, 'stub')
    const muxCalls = []
    const ok = await deliver(
      box.api,
      { chatId: 'private:1', kind: 'private', userId: '1' },
      fakePost,
      { ffmpeg: fakeFf, maxMB: 200, videoMode: 'video' },
      {
        fetchImpl: async () => new Response(Buffer.from([0, 0, 0, 1]), { status: 200 }),
        runImpl: async (bin, args) => {
          muxCalls.push({ bin, args })
          const outFile = args[args.length - 1]
          writeFileSync(outFile, Buffer.from([0, 1, 2, 3, 4]))
        },
      },
    )
    assert.equal(ok.ok, true)
    assert.equal(muxCalls.length, 1)
    assert.ok(muxCalls[0].args.includes('copy'))
    assert.match(ok.message, /第 2\/2 P/)
    assert.equal(box.onebot.length, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------- deliverBgm ----------

test('deliverBgm：短音频走语音条；语音条失败或 file 模式退回文件', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dy-p2-bgm-'))
  try {
    const post = {
      platform: 'douyin',
      kind: 'video',
      title: '背景音乐测试',
      durationMs: 30_000,
      media: {
        audio: { title: '好听BGM', author: '作者', url: 'https://cdn.example/bgm.mp3', durationMs: 30_000 },
      },
    }
    const fetchStub = async () => new Response(Buffer.from([1, 2, 3, 4]), { status: 200, headers: { 'content-type': 'audio/mpeg' } })

    const box1 = makeMockApi({ dataRoot: dir })
    const r1 = await deliverBgm(box1.api, { chatId: 'private:1' }, post, { bgmMode: 'auto' }, { fetchImpl: fetchStub })
    assert.equal(r1.ok, true)
    assert.equal(r1.via, 'voice')
    assert.equal(box1.voices.length, 1)

    const box2 = makeMockApi({ dataRoot: dir, voiceErr: new Error('gateway no silk') })
    const r2 = await deliverBgm(box2.api, { chatId: 'private:1' }, post, { bgmMode: 'auto' }, { fetchImpl: fetchStub })
    assert.equal(r2.ok, true)
    assert.equal(r2.via, 'file')
    assert.equal(box2.files.length, 1)

    const box3 = makeMockApi({ dataRoot: dir })
    const r3 = await deliverBgm(box3.api, { chatId: 'private:1' }, post, { bgmMode: 'file' }, { fetchImpl: fetchStub })
    assert.equal(r3.via, 'file')
    assert.equal(box3.voices.length, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('formatPostMeta：视频、直播、主页均可格式化', () => {
  const v = formatPostMeta({
    platform: 'bilibili', kind: 'video', author: { name: 'UP' },
    stats: { views: 12500, likes: 300, comments: 20, favorites: 50 },
    tags: ['科普'], parts: [{}, {}], partIndex: 2,
  })
  assert.match(v, /1\.3万/)
  assert.match(v, /#科普/)
  assert.match(v, /第 2\/2 P/)

  const lv = formatPostMeta({ kind: 'live', author: { name: '主播' }, live: { status: 1, viewers: 88 } })
  assert.match(lv, /直播中/)
  assert.match(lv, /主播/)

  const pf = formatPostMeta({ kind: 'profile', profile: { name: '大V', followers: 20000, works: 12, bio: '你好' } })
  assert.match(pf, /粉丝 2万/)
  assert.match(pf, /作品 12/)
})

// ---------- understand.mjs ----------

test('understand：B 站免费字幕无需 video-understand 即可直出', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dy-p2-vu-'))
  const box = makeMockApi({ dataRoot: dir, vu: null })
  try {
    assert.equal(getVideoUnderstand(box.api), null)
    assert.equal(understandStatus(box.api).available, false)

    const r = await transcribePost({
      api: box.api,
      post: { platform: 'bilibili', kind: 'video', url: 'https://www.bilibili.com/video/BV1xx', durationMs: 65000 },
      resolver: { subtitle: async () => '这是免费字幕正文。' },
      settings: {},
    })
    assert.equal(r.ok, true)
    assert.equal(r.source, 'subtitle')
    assert.equal(r.body, '这是免费字幕正文。')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('understand：未启用 video-understand 给清晰提示；启用后抖音走临时文件并清理', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dy-p2-vu2-'))
  try {
    const off = makeMockApi({ dataRoot: dir, vu: null })
    const rOff = await transcribePost({
      api: off.api,
      post: { platform: 'douyin', kind: 'video', media: { video: { url: 'https://cdn/v.mp4' } } },
      settings: {},
    })
    assert.equal(rOff.ok, false)
    assert.equal(rOff.missingModule, true)
    assert.match(rOff.message, /video-understand/)

    const inputs = []
    const on = makeMockApi({
      dataRoot: dir,
      vu: {
        status: () => ({ enabled: true }),
        understand: async (inp) => {
          inputs.push(inp)
          return { transcript: { text: '' }, visual: { description: '画面里有一只猫在睡觉。' } }
        },
      },
    })
    assert.equal(understandStatus(on.api).available, true)
    const rOn = await transcribePost({
      api: on.api,
      post: { platform: 'douyin', kind: 'video', durationMs: 12000, media: { video: { url: 'https://cdn/v.mp4' } } },
      settings: { maxMB: 50 },
      fetchImpl: async () => new Response(Buffer.from([0, 1, 2]), { status: 200 }),
    })
    assert.equal(rOn.ok, true)
    assert.equal(rOn.source, 'frames')
    assert.match(rOn.body, /一只猫/)
    assert.ok(inputs[0].path)
    assert.deepEqual(readdirSync(join(dir, '_tmp_asr')), [], '临时视频文件必须在 finally 清理掉')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------- history.mjs ----------

test('history：最近 50 条淘汰、跨天计数与短时缓存 TTL', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dy-p2-hist-'))
  const box = makeMockApi({ dataRoot: dir })
  try {
    const store = createHistoryStore({ api: box.api, maxEntries: 50, cacheTtlMs: 30 })
    assert.equal(store.savedToday(), 0)
    assert.equal(store.bumpSaved(), 1)
    assert.equal(store.savedToday(), 1)

    // 模拟昨天数据应归零
    writeFileSync(join(dir, 'douyin-saved.json'), JSON.stringify({ day: '1999-12-31', saved: 99 }))
    assert.equal(store.savedToday(), 0)
    assert.equal(todayKey().length, 10)

    for (let i = 1; i <= 55; i++) {
      store.record({ action: 'save', platform: 'douyin', kind: 'video', title: `第${i}条`, url: `https://v.douyin.com/${i}/` })
    }
    const items = store.list()
    assert.equal(items.length, 50)
    assert.equal(items[0].title, '第55条')
    assert.ok(store.get(items[0].id))

    store.setCached('https://v.douyin.com/1/', { title: 'cached' })
    assert.equal(store.getCached('https://v.douyin.com/1/')?.title, 'cached')
    await new Promise((resolve) => setTimeout(resolve, 45))
    assert.equal(store.getCached('https://v.douyin.com/1/'), null, '超过 TTL 后缓存过期')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------- 群聊多图 & 视频路径/base64 兜底 ----------

test('deliver：群聊多图按路径 sendSegments 返回 null 时自动改用 base64 重试合并发送', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dy-p2-grp-b64-'))
  const segCalls = []
  const box = makeMockApi({
    dataRoot: dir,
    sendSegmentsImpl: async (_chatId, segs) => {
      segCalls.push(segs)
      return segCalls.length === 1 ? null : { message_id: 'ok-1' }
    },
  })
  try {
    const imgs = [{ urls: ['https://cdn.example/1.jpg'] }, { urls: ['https://cdn.example/2.jpg'] }]
    const r = await deliver(
      box.api,
      { chatId: 'group:9', kind: 'group', groupId: '9' },
      { platform: 'douyin', kind: 'image_album', title: '双图测试', media: { images: imgs } },
      { maxImages: 9 },
      { fetchImpl: async () => new Response(Buffer.from([0xff, 0xd8, 0xff, 1]), { status: 200, headers: { 'content-type': 'image/jpeg' } }) },
    )
    assert.equal(r.ok, true)
    assert.equal(segCalls.length, 2)
    assert.ok(segCalls[0].every((s) => s.data.file.startsWith('file://')))
    assert.ok(segCalls[1].every((s) => s.data.file.startsWith('base64://')))
    assert.equal(box.images.length, 0, 'base64 合并重试成功后不降级逐张刷屏')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('deliver：files.imageByPath=false 时群聊多图直接用 base64 合并发送', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dy-p2-grp-nobypath-'))
  const segCalls = []
  const box = makeMockApi({
    dataRoot: dir,
    config: { files: { imageByPath: false } },
    sendSegmentsImpl: async (_chatId, segs) => {
      segCalls.push(segs)
      return { message_id: 'ok-2' }
    },
  })
  try {
    const imgs = [{ urls: ['https://cdn.example/1.jpg'] }, { urls: ['https://cdn.example/2.jpg'] }]
    const r = await deliver(
      box.api,
      { chatId: 'group:9', kind: 'group', groupId: '9' },
      { platform: 'douyin', kind: 'image_album', title: '直发base64', media: { images: imgs } },
      { maxImages: 9 },
      { fetchImpl: async () => new Response(Buffer.from([0xff, 0xd8, 0xff, 2]), { status: 200, headers: { 'content-type': 'image/jpeg' } }) },
    )
    assert.equal(r.ok, true)
    assert.equal(segCalls.length, 1)
    assert.ok(segCalls[0].every((s) => s.data.file.startsWith('base64://')))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('deliver：群聊多图合并与逐张均返回 null 时返回 ok:false，不静默吞错', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dy-p2-grp-fail-'))
  const segCalls = []
  const imgCalls = []
  const box = makeMockApi({
    dataRoot: dir,
    sendSegmentsImpl: async (_chatId, segs) => { segCalls.push(segs); return null },
    sendImageImpl: async (chatId, file) => { imgCalls.push({ chatId, file }); return null },
  })
  try {
    const imgs = [{ urls: ['https://cdn.example/1.jpg'] }, { urls: ['https://cdn.example/2.jpg'] }]
    const r = await deliver(
      box.api,
      { chatId: 'group:9', kind: 'group', groupId: '9' },
      { platform: 'douyin', kind: 'image_album', title: '全失败', media: { images: imgs } },
      { maxImages: 9 },
      { fetchImpl: async () => new Response(Buffer.from([0xff, 0xd8, 0xff, 3]), { status: 200, headers: { 'content-type': 'image/jpeg' } }) },
    )
    assert.equal(segCalls.length, 2)
    assert.equal(imgCalls.length, 2)
    assert.equal(r.ok, false)
    assert.match(r.message, /失败/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('deliver：视频路径发送 ENOENT 时改用 base64 发视频消息；超时类错误不重复发 base64', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dy-p2-vid-b64-'))
  try {
    const box1 = makeMockApi({
      dataRoot: dir,
      onebotCallImpl: async (_action, params) => {
        if (String(params.message?.[0]?.data?.file || '').startsWith('file://')) {
          throw new Error('ENOENT: no such file or directory')
        }
        return { message_id: 'v-ok' }
      },
    })
    const post = {
      platform: 'douyin',
      kind: 'video',
      title: '视频兜底',
      media: { video: { url: 'https://cdn.example/v.mp4' } },
    }
    const r1 = await deliver(
      box1.api,
      { chatId: 'group:9', kind: 'group', groupId: '9' },
      post,
      { videoMode: 'video', maxMB: 200 },
      { fetchImpl: async () => new Response(Buffer.from([0, 1, 2, 3]), { status: 200, headers: { 'content-type': 'video/mp4' } }) },
    )
    assert.equal(r1.ok, true)
    assert.match(r1.message, /视频发出去了/)
    assert.equal(box1.onebot.length, 2)
    assert.match(box1.onebot[0].params.message[0].data.file, /^file:\/\/\/(?!\/)/)
    assert.match(box1.onebot[1].params.message[0].data.file, /^base64:\/\//)
    assert.equal(box1.files.length, 0, 'base64 视频成功后不退回文件')

    const box2 = makeMockApi({
      dataRoot: dir,
      onebotCallImpl: async () => { throw new Error('OneBot 请求超时（180000ms）') },
    })
    const r2 = await deliver(
      box2.api,
      { chatId: 'private:1', kind: 'private', userId: '1' },
      post,
      { videoMode: 'video', maxMB: 200 },
      { fetchImpl: async () => new Response(Buffer.from([0, 1, 2, 3]), { status: 200, headers: { 'content-type': 'video/mp4' } }) },
    )
    assert.equal(r2.ok, true)
    assert.equal(box2.onebot.length, 1, '超时类错误不再用 base64 重试 send_private_msg')
    assert.equal(box2.files.length, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
