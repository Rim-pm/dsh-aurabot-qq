// 抖音转存扩展的纯逻辑测试：不联网、不碰 QQ。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, rmSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

/** 独立内联工具定义替身（与宿主 defineTool 同形），使本扩展可在社区市场仓库独立跑测试。 */
function defineTool({ name, description, properties = {}, required = [], execute, render, slow }) {
  const parameters = { type: 'object', properties, required, additionalProperties: false }
  return {
    name,
    description,
    ...(slow ? { slow } : {}),
    parameters,
    output: {
      schema: { type: 'object', additionalProperties: true, properties: {} },
      render: render || ((_args, value) => [{ type: 'text', text: value && value.ok === false ? '✗ ' + (value.message || '没成功') : (value && value.message) || '✓' }]),
    },
    async execute(args, exec) {
      try {
        const r = await execute(args || {}, exec)
        return JSON.parse(JSON.stringify(r ?? { ok: true }))
      } catch (error) {
        return { ok: false, message: String(error && error.message ? error.message : error) }
      }
    },
  }
}
import mod, {
  pickLink, platformOf,
  splitText, parseCommand, formatComments, transcriptText, wantsRead, chatIntent,
  cutText, lookResultBlocks, parseIdList, inGroupList, parseBlacklist, inBlacklist, parseOnebotGroupMsg,
} from './index.mjs'
import { extractLinkFromOnebotMsg } from './lib/handlers.mjs'

test('pickLink：从分享文案里挑出链接', () => {
  assert.equal(pickLink('2.51 复制打开抖音 https://v.douyin.com/51etr3NbKwA/ bAT:/ 10/09'), 'https://v.douyin.com/51etr3NbKwA/')
  assert.equal(pickLink('看看这个 https://www.douyin.com/video/7700621592283368746'), 'https://www.douyin.com/video/7700621592283368746')
  assert.equal(pickLink('没有链接'), '')
  assert.equal(pickLink('https://www.tiktok.com/@x/video/123'), '')
})

test('pickLink：B站 各种链接都认（含短链和手机版）', () => {
  assert.equal(pickLink('看这个 https://www.bilibili.com/video/BV15taP6pES7'), 'https://www.bilibili.com/video/BV15taP6pES7')
  assert.equal(pickLink('https://www.bilibili.com/video/av170001'), 'https://www.bilibili.com/video/av170001')
  assert.equal(pickLink('【标题】 https://b23.tv/AbCdEf1 复制链接'), 'https://b23.tv/AbCdEf1')
  assert.equal(pickLink('https://m.bilibili.com/video/BV15taP6pES7?p=2'), 'https://m.bilibili.com/video/BV15taP6pES7?p=2')
  assert.equal(pickLink('https://bili2233.cn/xyz'), 'https://bili2233.cn/xyz')
  assert.equal(pickLink('https://space.bilibili.com/2'), 'https://space.bilibili.com/2')
})

test('pickLink：不会把冒名域名当成 B站', () => {
  assert.equal(pickLink('https://notbilibili.com/video/BV1'), '')
  assert.equal(pickLink('https://fake-b23.tv.example.com/x'), '')
})

test('platformOf：按链接认平台（下载时决定 Referer）', () => {
  assert.equal(platformOf('https://www.bilibili.com/video/BV1'), 'bilibili')
  assert.equal(platformOf('https://b23.tv/abc'), 'bilibili')
  assert.equal(platformOf('https://v.douyin.com/abc/'), 'douyin')
  assert.equal(platformOf('https://www.douyin.com/video/1'), 'douyin')
  assert.equal(platformOf(''), 'douyin')
})

test('pickLink：去掉链接末尾的标点', () => {
  assert.equal(pickLink('看这个 https://v.douyin.com/abc/。'), 'https://v.douyin.com/abc/')
  assert.equal(pickLink('看这个 https://b23.tv/abc），'), 'https://b23.tv/abc')
})

// ---------- 文字稿怎么发 ----------

test('splitText：短的不切；长的按句子断，拼回来还是原文', () => {
  assert.deepEqual(splitText('一句话。'), ['一句话。'])
  const long = '第一句话讲的是开头。'.repeat(200)
  const parts = splitText(long, 500)
  assert.ok(parts.length > 1)
  for (const p of parts) assert.ok(p.length <= 500, `分段太长：${p.length}`)
  assert.equal(parts.join(''), long.replace(/\s+/g, ''))
})

test('splitText：一句都断不开也硬切，不会无限循环', () => {
  const parts = splitText('啊'.repeat(1200), 500)
  assert.equal(parts.length, 3)
  assert.equal(parts.join(''), '啊'.repeat(1200))
})

test('splitText：空文本返回空数组', () => {
  assert.deepEqual(splitText('   '), [])
  assert.deepEqual(splitText(null), [])
})

test('transcriptText：认 data.text，也认扁平的 text；没有就是空串', () => {
  assert.equal(transcriptText({ status: 'ok', data: { text: ' 正文 ' } }), '正文')
  assert.equal(transcriptText({ text: '扁平' }), '扁平')
  assert.equal(transcriptText({ status: 'pending' }), '')
  assert.equal(transcriptText(null), '')
})

test('formatComments：带昵称、点赞、回复数；只取前 N 条', () => {
  const payload = { status: 'ok', data: { items: [
    { text: '这个真有用\n第二行', author: { nickname: '知榆.' }, digg_count: 9, reply_count: 2 },
    { text: '学到了', author: { nickname: '木子李' }, digg_count: 0, reply_count: 0, is_pinned: true },
  ] } }
  const text = formatComments(payload, { max: 1, title: 'AI 知识库' })
  assert.match(text, /《AI 知识库》的评论（1 条）/)
  assert.match(text, /1\. 知榆\.：这个真有用 第二行（赞 9 · 2 条回复）/)
  assert.doesNotMatch(text, /木子李/)
})

test('formatComments：没评论返回空串，匿名也有兜底', () => {
  assert.equal(formatComments({ data: { items: [] } }), '')
  assert.equal(formatComments({}), '')
  assert.match(formatComments({ data: { items: [{ text: 'hi' }] } }), /匿名：hi/)
})

// ---------- 命令怎么分流 ----------

test('parseCommand：默认转存，前缀词换成功作', () => {
  assert.deepEqual(parseCommand('https://v.douyin.com/abc/'), { mode: 'save', text: 'https://v.douyin.com/abc/' })
  assert.deepEqual(parseCommand('转写 https://v.douyin.com/abc/'), { mode: 'transcript', text: 'https://v.douyin.com/abc/' })
  assert.deepEqual(parseCommand('转写：https://v.douyin.com/abc/'), { mode: 'transcript', text: 'https://v.douyin.com/abc/' })
  assert.deepEqual(parseCommand('评论 https://v.douyin.com/abc/'), { mode: 'comments', text: 'https://v.douyin.com/abc/' })
  assert.deepEqual(parseCommand('总结一下 https://v.douyin.com/abc/'), { mode: 'transcript', text: '一下 https://v.douyin.com/abc/' })
  assert.deepEqual(parseCommand(''), { mode: 'save', text: '' })
})

test('parseCommand：只给个动词、没链接，也要认成那个动作（好回一句「没链接」）', () => {
  assert.deepEqual(parseCommand('转写'), { mode: 'transcript', text: '' })
})

test('wantsRead：正常说话里要文字稿 / 评论也认得出', () => {
  assert.equal(wantsRead('帮我转写一下这个'), true)
  assert.equal(wantsRead('这条讲了什么'), true)
  assert.equal(wantsRead('看看评论区怎么说'), true)
  assert.equal(wantsRead('发我一份文字稿'), true)
  assert.equal(wantsRead('下载发我'), false)
  assert.equal(wantsRead('存一下'), false)
  assert.equal(wantsRead(''), false)
})

test('chatIntent：抖音分享文案自带的「看看」不算想聊天', () => {
  const share = '9.28 复制打开抖音，看看【从未有人善待我的图文作品】 https://v.douyin.com/VmHpd7y0p9E/ 10/19 fBg:/ :7pm t@E.UL'
  assert.equal(chatIntent(share), false)
  assert.equal(chatIntent('https://v.douyin.com/abc/'), false)
  assert.equal(chatIntent('下载发我'), false)
  assert.equal(chatIntent('你看看这个'), true)
  assert.equal(chatIntent('看看这个 https://v.douyin.com/abc/'), true)
  assert.equal(chatIntent('你觉得怎么样'), true)
  assert.equal(chatIntent('这条好看吗'), true)
  assert.equal(chatIntent(''), false)
})

test('「收到链接就自动发」开着时，要转写 / 评论的消息要让路（不能被吞掉）', async () => {
  const box = fakeApi({ settings: { auto: true } })
  const owner = (text) => ({ chatId: 'private:1', kind: 'private', userId: '1', text })
  assert.equal(await box.onMessage(owner('转写一下 https://v.douyin.com/abc/')), false, '要转写：交给她')
  assert.equal(await box.onMessage(owner('看看评论 https://v.douyin.com/abc/')), false, '要评论：交给她')
  assert.equal(await box.onMessage(owner('这个链接讲了什么 https://v.douyin.com/abc/')), false)
  assert.equal(await box.onMessage({ ...owner('转写 https://v.douyin.com/abc/'), chatId: 'private:2' }), false, '不是主人私聊')
  assert.equal(await box.onMessage(owner('转写一下，没链接')), false, '没链接本来也不接管')
})

test('auto 开着：转存失败要告诉主人，不能悄悄吞掉', async () => {
  const original = globalThis.fetch
  globalThis.fetch = async () => { throw new Error('ECONNREFUSED') }
  try {
    const box = fakeApi({ settings: { auto: true } })
    const handled = await box.onMessage({ chatId: 'private:1', kind: 'private', userId: '1', text: 'https://v.douyin.com/abc/' })
    assert.equal(handled, true)
    assert.equal(box.sent.length, 1)
    assert.match(box.sent[0], /没转成/)
    assert.match(box.sent[0], /短链展开失败/)
  } finally {
    globalThis.fetch = original
  }
})

test('「收到链接就自动发」关着时一律不接管', async () => {
  const box = fakeApi({ settings: { auto: false } })
  assert.equal(await box.onMessage({ chatId: 'private:1', kind: 'private', userId: '1', text: 'https://v.douyin.com/abc/' }), false)
})

/** 假的一整套：模拟短链跳转、抖音分享页 _ROUTER_DATA、评论接口与媒体下载。 */
function fakeService({ title = '测试视频', kind = 'video', images = 0, transcript = '大家好，今天讲三件事。', comments = [], imageBytes = null } = {}) {
  const original = globalThis.fetch
  const calls = []
  const item = kind === 'image_album'
    ? {
      aweme_id: '1',
      aweme_type: 68,
      desc: title,
      images: Array.from({ length: images }, (_, i) => ({ url_list: [`http://127.0.0.1:1/image-${i + 1}.jpg`] })),
    }
    : {
      aweme_id: '1',
      aweme_type: 0,
      desc: title,
      video: { duration: 125000, play_addr: { url_list: ['http://127.0.0.1:1/media.mp4'] } },
      music: { title: '测试原声', author: '作者', duration: 30, play_url: { url_list: ['http://127.0.0.1:1/bgm.mp3'] } },
    }
  const html = `<html><script>window._ROUTER_DATA=${JSON.stringify({ loaderData: { 'video_(id)/page': { videoInfoRes: { item_list: [item] } } } })}</script></html>`
  globalThis.fetch = async (url) => {
    const u = String(url)
    if (u.startsWith('https://v.douyin.com/')) {
      calls.push('short')
      return new Response('', { status: 302, headers: { location: `https://www.iesdouyin.com/share/${kind === 'image_album' ? 'note' : 'video'}/1/` } })
    }
    if (u.includes('iesdouyin.com/share/')) {
      calls.push('parse_url')
      return new Response(html, { status: 200, headers: { 'content-type': 'text/html' } })
    }
    if (u.includes('/aweme/v1/web/comment/list/')) {
      calls.push('list_comments')
      return new Response(JSON.stringify({
        status_code: 0,
        comments: comments.map((c) => ({
          text: c.text,
          digg_count: c.digg_count || 0,
          reply_comment_total: c.reply_count || 0,
          user: { nickname: c.author?.nickname || '匿名' },
        })),
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    const image = /\.(jpg|jpeg|png|webp)(\?|$)/i.test(u)
    const audio = /\.(mp3|m4a)(\?|$)/i.test(u)
    const body = image && imageBytes ? imageBytes : new Uint8Array([1, 2, 3])
    return new Response(body, { status: 200, headers: { 'content-type': image ? 'image/jpeg' : audio ? 'audio/mpeg' : 'video/mp4' } })
  }
  return { calls, transcript, restore: () => { globalThis.fetch = original } }
}

test('auto 开着：链接 +「你看看这个」先转存，再把话交给她（上下文带这条）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dy-auto-'))
  const f = fakeService()
  try {
    const box = fakeApi({ settings: { auto: true, mcpUrl: 'http://127.0.0.1:1/mcp/', apiKey: 'k' }, config: { workspaceDir: dir } })
    const handled = await box.onMessage({ chatId: 'private:1', kind: 'private', userId: '1', text: '你看看这个 https://v.douyin.com/abc/' })
    assert.equal(handled, false, '想聊：交给她')
    assert.ok(f.calls.includes('parse_url'), '得先转存')
    const ctx = box.context({ chat: { chatId: 'private:1', kind: 'private' } })
    assert.match(ctx, /自动转存/)
    assert.match(ctx, /测试视频/)
    assert.match(ctx, /douyin_look/)
  } finally {
    f.restore()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('auto 开着：光发链接就自己转存完，不惊动模型', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dy-auto-'))
  const f = fakeService()
  try {
    const box = fakeApi({ settings: { auto: true, mcpUrl: 'http://127.0.0.1:1/mcp/', apiKey: 'k' }, config: { workspaceDir: dir } })
    const handled = await box.onMessage({ chatId: 'private:1', kind: 'private', userId: '1', text: 'https://v.douyin.com/abc/' })
    assert.equal(handled, true)
    assert.match(box.context({ chat: { chatId: 'private:1', kind: 'private' } }), /测试视频/)
    assert.equal(box.context({ chat: { chatId: 'private:2', kind: 'private' } }), '', '别的聊天不掺和')
  } finally {
    f.restore()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('auto 转存「哪触发发哪」：投放群开着也仍发触发私聊，不改投群', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dy-auto-'))
  const f = fakeService()
  try {
    // feed 开着（config 里有），但 douyin-save 是请求-响应工具：媒体回触发的那条私聊
    const box = fakeApi({
      settings: { auto: true, mcpUrl: 'http://127.0.0.1:1/mcp/', apiKey: 'k' },
      config: { workspaceDir: dir, feed: { enabled: true, groupId: '1128591624' } },
    })
    const handled = await box.onMessage({ chatId: 'private:1', kind: 'private', userId: '1', text: 'https://v.douyin.com/abc/' })
    assert.equal(handled, true)
    assert.ok(box.onebot.length, '媒体发出去了')
    assert.ok(box.onebot.every((c) => c.action === 'send_private_msg'), '全部发回触发的私聊，不走投放群')
    assert.ok(box.onebot.every((c) => Number(c.params.user_id) === 1), '发给触发消息的 userId')
  } finally {
    f.restore()
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------- 群聊：先发链接，再 @ 它说下载 ----------

const groupMsg = (over = {}) => ({ chatId: 'group:9', kind: 'group', groupId: '9', userId: '5', mentioned: false, text: '', ...over })

test('parseBlacklist：空格 / 逗号 / 顿号都能分，去空', () => {
  assert.deepEqual(parseBlacklist(' 9, 5，6、7 '), ['9', '5', '6', '7'])
  assert.deepEqual(parseBlacklist(''), [])
})

test('inBlacklist：群号或 QQ 任一命中就拦', () => {
  assert.equal(inBlacklist(['9'], groupMsg()), true)
  assert.equal(inBlacklist(['5'], groupMsg()), true)
  assert.equal(inBlacklist(['6'], groupMsg()), false)
  assert.equal(inBlacklist([], groupMsg()), false)
})

test('群聊开关关着：@它说下载也不接管', async () => {
  const box = fakeApi({ settings: { groupAuto: false } })
  assert.equal(await box.onMessage(groupMsg({ text: 'https://v.douyin.com/abc/' })), false)
  assert.equal(await box.onMessage(groupMsg({ text: '下载', mentioned: true })), false)
})

test('群聊：只发链接不接管，同一个人 @它说下载才发到群里', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dy-group-'))
  const f = fakeService()
  try {
    const box = fakeApi({ settings: { groupAuto: true, mcpUrl: 'http://127.0.0.1:1/mcp/', apiKey: 'k' }, config: { workspaceDir: dir } })
    assert.equal(await box.onMessage(groupMsg({ text: '看看 https://v.douyin.com/abc/' })), false, '只发链接不接管')
    assert.equal(await box.onMessage(groupMsg({ text: '下载', mentioned: true })), true, '@ + 下载才接管')
    assert.ok(f.calls.includes('parse_url'))
    assert.ok(box.onebot.length, '视频发到群里')
    assert.ok(box.onebot.every((c) => c.action === 'send_group_msg'), '群消息走 send_group_msg')
    assert.ok(box.onebot.every((c) => Number(c.params.group_id) === 9), '发到触发的群')
  } finally {
    f.restore()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('群聊：不是同一个人，@它说下载调不动别人发的链接', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dy-group-'))
  const f = fakeService()
  try {
    const box = fakeApi({ settings: { groupAuto: true, mcpUrl: 'http://127.0.0.1:1/mcp/', apiKey: 'k' }, config: { workspaceDir: dir } })
    await box.onMessage(groupMsg({ userId: '5', text: 'https://v.douyin.com/abc/' }))
    assert.equal(await box.onMessage(groupMsg({ userId: '6', text: '下载', mentioned: true })), false)
    assert.equal(f.calls.filter((n) => n === 'parse_url').length, 0, '没有解析别人发的链接')
  } finally {
    f.restore()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('群聊：只 @ 不说下载，不接管', async () => {
  const box = fakeApi({ settings: { groupAuto: true, mcpUrl: 'http://127.0.0.1:1/mcp/', apiKey: 'k' } })
  await box.onMessage(groupMsg({ text: 'https://v.douyin.com/abc/' }))
  assert.equal(await box.onMessage(groupMsg({ text: '你看看', mentioned: true })), false)
})

test('群聊黑名单：群号或发信人命中都不触发', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dy-group-'))
  const f = fakeService()
  try {
    const byGroup = fakeApi({ settings: { groupAuto: true, groupBlacklist: '9', mcpUrl: 'http://127.0.0.1:1/mcp/', apiKey: 'k' }, config: { workspaceDir: dir } })
    await byGroup.onMessage(groupMsg({ text: 'https://v.douyin.com/abc/' }))
    assert.equal(await byGroup.onMessage(groupMsg({ text: '下载', mentioned: true })), false)
    const byUser = fakeApi({ settings: { groupAuto: true, groupBlacklist: '5', mcpUrl: 'http://127.0.0.1:1/mcp/', apiKey: 'k' }, config: { workspaceDir: dir } })
    await byUser.onMessage(groupMsg({ text: 'https://v.douyin.com/abc/' }))
    assert.equal(await byUser.onMessage(groupMsg({ text: '下载', mentioned: true })), false)
    assert.equal(f.calls.filter((n) => n === 'parse_url').length, 0)
  } finally {
    f.restore()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('群聊图集：多张图塞进同一条消息（sendSegments 一次）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dy-group-'))
  const f = fakeService({ kind: 'image_album', images: 3 })
  try {
    const box = fakeApi({ settings: { groupAuto: true, mcpUrl: 'http://127.0.0.1:1/mcp/', apiKey: 'k' }, config: { workspaceDir: dir } })
    await box.onMessage(groupMsg({ text: 'https://v.douyin.com/abc/' }))
    assert.equal(await box.onMessage(groupMsg({ text: '存一下', mentioned: true })), true)
    assert.equal(box.segments.length, 1, '一次发完')
    assert.equal(box.segments[0].length, 3)
    assert.ok(box.segments[0].every((s) => s.type === 'image'))
  } finally {
    f.restore()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('群聊下载失败要回一句，不悄悄吞掉', async () => {
  const original = globalThis.fetch
  globalThis.fetch = async () => { throw new Error('ECONNREFUSED') }
  try {
    const box = fakeApi({ settings: { groupAuto: true, autoStart: false, mcpUrl: 'http://127.0.0.1:1/mcp/', apiKey: 'k' } })
    await box.onMessage(groupMsg({ text: 'https://v.douyin.com/abc/' }))
    assert.equal(await box.onMessage(groupMsg({ text: '下载', mentioned: true })), true)
    assert.equal(box.sent.length, 1)
    assert.match(box.sent[0], /没转成/)
  } finally {
    globalThis.fetch = original
  }
})

test('群聊多图：网关发送全返回 null 时必须报失败并回复群聊，不记历史', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dy-group-fail-'))
  const data = mkdtempSync(join(tmpdir(), 'dy-group-fail-data-'))
  const f = fakeService({ kind: 'image_album', images: 2 })
  try {
    const box = fakeApi({ settings: { groupAuto: true }, config: { workspaceDir: dir }, dataDir: data })
    box.api.sendSegments = async () => null
    box.api.sendImage = async () => null
    await box.onMessage(groupMsg({ text: 'https://v.douyin.com/abc/' }))
    assert.equal(await box.onMessage(groupMsg({ text: '下载', mentioned: true })), true)
    assert.equal(box.sent.length, 1)
    assert.match(box.sent[0], /没转成/)
    const hist = await box.routes['/history']()
    assert.equal(hist.items.length, 0)
  } finally {
    f.restore()
    rmSync(dir, { recursive: true, force: true })
    rmSync(data, { recursive: true, force: true })
  }
})

test('extractLinkFromOnebotMsg：从文本段、JSON 分享卡片和 raw_message 提取链接', () => {
  assert.equal(
    extractLinkFromOnebotMsg({ message: [{ type: 'text', data: { text: '快看 https://v.douyin.com/HjAA9vbAwZM/' } }] }),
    'https://v.douyin.com/HjAA9vbAwZM/',
  )
  assert.equal(
    extractLinkFromOnebotMsg({
      data: {
        message: [{
          type: 'json',
          data: {
            data: JSON.stringify({
              meta: { detail_1: { desc: '好视频', qqdocurl: 'https:\\/\\/b23.tv\\/AbCd123' } },
            }).replace(/\\\\/g, '\\'),
          },
        }],
      },
    }),
    'https://b23.tv/AbCd123',
  )
  assert.equal(
    extractLinkFromOnebotMsg({ raw_message: '分享 https://www.bilibili.com/video/BV15taP6pES7' }),
    'https://www.bilibili.com/video/BV15taP6pES7',
  )
  assert.equal(extractLinkFromOnebotMsg({ message: [{ type: 'text', data: { text: '纯文字没链接' } }] }), '')
})

test('群聊：引用带链接的历史/他人消息再 @它说下载，通过 get_msg 取链并发送到群里', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dy-group-reply-'))
  const f = fakeService()
  try {
    const box = fakeApi({
      settings: { groupAuto: true },
      config: { workspaceDir: dir },
      getMsg: async ({ message_id }) => (String(message_id) === '7788'
        ? { message: [{ type: 'text', data: { text: '看看这个 https://v.douyin.com/abc/' } }] }
        : { message: [] }),
    })
    assert.equal(await box.onMessage(groupMsg({ userId: '6', text: '下载这个', mentioned: true, replyId: '7788' })), true)
    assert.ok(f.calls.includes('parse_url'))
    assert.equal(box.onebot[0].action, 'get_msg')
    assert.equal(box.onebot[1].action, 'send_group_msg')
  } finally {
    f.restore()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('群聊：引用无链接消息或 get_msg 失败时不接管', async () => {
  const boxEmpty = fakeApi({
    settings: { groupAuto: true },
    getMsg: { message: [{ type: 'text', data: { text: '这句话里没有链接' } }] },
  })
  assert.equal(await boxEmpty.onMessage(groupMsg({ text: '下载', mentioned: true, replyId: '101' })), false)

  const boxErr = fakeApi({
    settings: { groupAuto: true },
    getMsg: async () => { throw new Error('msg expired') },
  })
  assert.equal(await boxErr.onMessage(groupMsg({ text: '下载', mentioned: true, replyId: '102' })), false)
})

test('群聊开关不影响私聊：groupAuto 开着、auto 关着，主人私聊发链接仍不接管', async () => {
  const box = fakeApi({ settings: { groupAuto: true, auto: false } })
  assert.equal(await box.onMessage({ chatId: 'private:1', kind: 'private', userId: '1', text: 'https://v.douyin.com/abc/' }), false)
})

test('纯下载群：groupAuto 关着时，命中群静默且不记流水，其他群不接管', async () => {
  const box = fakeApi({ settings: { groupAuto: false, groupDirectGroups: '9, 10' } })
  assert.deepEqual(await box.onMessage(groupMsg({ groupId: '9', chatId: 'group:9', text: '大家今天吃啥' })), { handled: true, noMemory: true })
  assert.deepEqual(await box.onMessage(groupMsg({ groupId: '10', chatId: 'group:10', text: '随便聊聊' })), { handled: true, noMemory: true })
  assert.equal(await box.onMessage(groupMsg({ groupId: '11', chatId: 'group:11', text: '普通群消息' })), false)
  assert.equal(parseIdList('9, 10；11\n12').join(','), '9,10,11,12')
  assert.equal(inGroupList(['9', '10'], groupMsg({ groupId: '9' })), true)
  assert.equal(inGroupList(['9', '10'], groupMsg({ groupId: '11' })), false)
})

test('纯下载群：任何人 @她 带链接无需关键词即可下载发群', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dy-direct-'))
  const f = fakeService()
  try {
    const box = fakeApi({ settings: { groupAuto: false, groupDirectGroups: '9' }, config: { workspaceDir: dir } })
    const r = await box.onMessage(groupMsg({ userId: '888', text: 'https://v.douyin.com/abc/', mentioned: true }))
    assert.deepEqual(r, { handled: true, noMemory: true })
    assert.ok(f.calls.includes('parse_url'))
    assert.equal(box.onebot[0].action, 'send_group_msg')
    assert.equal(Number(box.onebot[0].params.group_id), 9)
  } finally {
    f.restore()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('纯下载群：引用带链接或分享卡片消息并裸 @她 可下载发群', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dy-direct-reply-'))
  const f = fakeService()
  try {
    const box = fakeApi({
      settings: { groupAuto: false, groupDirectGroups: '9' },
      config: { workspaceDir: dir },
      getMsg: async ({ message_id }) => (String(message_id) === '9900'
        ? {
          message: [{
            type: 'json',
            data: {
              data: JSON.stringify({
                meta: { detail_1: { desc: '分享视频', qqdocurl: 'https://v.douyin.com/abc/' } },
              }),
            },
          }],
        }
        : { message: [] }),
    })
    const r = await box.onMessage(groupMsg({ userId: '6', text: '', mentioned: true, replyId: '9900' }))
    assert.deepEqual(r, { handled: true, noMemory: true })
    assert.ok(f.calls.includes('parse_url'))
    assert.equal(box.onebot[0].action, 'get_msg')
    assert.equal(box.onebot[1].action, 'send_group_msg')
  } finally {
    f.restore()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('纯下载群：先发链接保持静默，紧接着裸 @她 下载并清除缓存避免重复', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dy-direct-recent-'))
  const f = fakeService()
  try {
    const box = fakeApi({ settings: { groupAuto: false, groupDirectGroups: '9' }, config: { workspaceDir: dir } })
    assert.deepEqual(await box.onMessage(groupMsg({ userId: '5', text: 'https://v.douyin.com/abc/', mentioned: false })), { handled: true, noMemory: true })
    assert.equal(f.calls.filter((n) => n === 'parse_url').length, 0)
    assert.deepEqual(await box.onMessage(groupMsg({ userId: '5', text: '', mentioned: true })), { handled: true, noMemory: true })
    assert.equal(f.calls.filter((n) => n === 'parse_url').length, 1)
    assert.deepEqual(await box.onMessage(groupMsg({ userId: '5', text: '', mentioned: true })), { handled: true, noMemory: true })
    assert.equal(f.calls.filter((n) => n === 'parse_url').length, 1, '已消费的最近链接不重复下载')
  } finally {
    f.restore()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('纯下载群：@她 发无链接闲聊 / 未知命令 / 非支持域名保持静默且不误触缓存', async () => {
  const f = fakeService()
  try {
    const box = fakeApi({ settings: { groupAuto: false, groupDirectGroups: '9' } })
    await box.onMessage(groupMsg({ userId: '5', text: 'https://v.douyin.com/abc/', mentioned: false }))
    assert.deepEqual(await box.onMessage(groupMsg({ userId: '5', text: '在吗', mentioned: true })), { handled: true, noMemory: true })
    assert.deepEqual(await box.onMessage(groupMsg({ userId: '5', text: '/unknown', mentioned: true })), { handled: true, noMemory: true })
    assert.deepEqual(await box.onMessage(groupMsg({ userId: '5', text: 'https://example.com/file.zip', mentioned: true })), { handled: true, noMemory: true })
    assert.equal(f.calls.filter((n) => n === 'parse_url').length, 0)
    assert.equal(box.sent.length, 0)
  } finally {
    f.restore()
  }
})

test('纯下载群：命中黑名单的成员保持静默且不下载', async () => {
  const f = fakeService()
  try {
    const box = fakeApi({ settings: { groupAuto: false, groupDirectGroups: '9', groupBlacklist: '5' } })
    const r = await box.onMessage(groupMsg({ userId: '5', text: 'https://v.douyin.com/abc/', mentioned: true }))
    assert.deepEqual(r, { handled: true, noMemory: true })
    assert.equal(f.calls.filter((n) => n === 'parse_url').length, 0)
  } finally {
    f.restore()
  }
})

test('纯下载群：下载失败或抛错时仍返回静默接管，不漏给 AI 聊天', async () => {
  const original = globalThis.fetch
  globalThis.fetch = async () => { throw new Error('ECONNREFUSED') }
  try {
    const box = fakeApi({ settings: { groupAuto: false, groupDirectGroups: '9' } })
    const rFail = await box.onMessage(groupMsg({ text: 'https://v.douyin.com/abc/', mentioned: true }))
    assert.deepEqual(rFail, { handled: true, noMemory: true })
    assert.equal(box.sent.length, 1)
    assert.match(box.sent[0], /没转成/)
  } finally {
    globalThis.fetch = original
  }

  const boxThrow = fakeApi({ settings: { groupAuto: false, groupDirectGroups: '9' } })
  boxThrow.api.sendText = async () => { throw new Error('send boom') }
  const origFetch2 = globalThis.fetch
  globalThis.fetch = async () => { throw new Error('ECONNREFUSED') }
  try {
    const rThrow = await boxThrow.onMessage(groupMsg({ text: 'https://v.douyin.com/abc/', mentioned: true }))
    assert.deepEqual(rThrow, { handled: true, noMemory: true })
  } finally {
    globalThis.fetch = origFetch2
  }
})

// ---------- 方案 A：非白名单群默认纯下载 + 并发/频控/去重/提醒/拉黑 ----------

const rawGroupEv = (over = {}) => ({
  post_type: 'message',
  message_type: 'group',
  self_id: 999,
  group_id: 88888,
  user_id: 55555,
  message_id: 1001,
  sender: { card: '群友A', nickname: 'A' },
  message: [{ type: 'at', data: { qq: '999' } }, { type: 'text', data: { text: ' https://v.douyin.com/abc/' } }],
  ...over,
})

test('parseOnebotGroupMsg：支持数组段、JSON 卡片、CQ 码并过滤机器人自身消息', () => {
  const arr = parseOnebotGroupMsg(rawGroupEv({
    message: [
      { type: 'reply', data: { id: '77' } },
      { type: 'at', data: { qq: '999' } },
      { type: 'json', data: { data: JSON.stringify({ meta: { detail_1: { desc: '标题', qqdocurl: 'https://b23.tv/xyz' } } }) } },
    ],
  }), '999')
  assert.equal(arr.chatId, 'group:88888')
  assert.equal(arr.mentioned, true)
  assert.equal(arr.replyId, '77')
  assert.match(arr.text, /https:\/\/b23\.tv\/xyz/)

  const cq = parseOnebotGroupMsg(rawGroupEv({
    message: '[CQ:reply,id=88][CQ:at,qq=999] https://v.douyin.com/cq/',
  }), '999')
  assert.equal(cq.mentioned, true)
  assert.equal(cq.replyId, '88')
  assert.equal(cq.text, 'https://v.douyin.com/cq/')

  assert.equal(parseOnebotGroupMsg(rawGroupEv({ user_id: 999 }), '999'), null)
  assert.equal(parseOnebotGroupMsg({ post_type: 'message', message_type: 'private', user_id: 1 }, '999'), null)
})

test('默认群：开关关闭不响应；开启后免关键词直下、不记 50 条历史、首次私聊提醒主人且不重复', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dy-def-'))
  const data = mkdtempSync(join(tmpdir(), 'dy-def-data-'))
  const f = fakeService()
  try {
    const off = fakeApi({ settings: { groupDefaultDirect: false }, config: { workspaceDir: dir, allow: { groups: ['111'] } }, dataDir: data })
    await off.onOnebot(rawGroupEv())
    assert.equal(f.calls.filter((n) => n === 'parse_url').length, 0)

    const on = fakeApi({ settings: { groupDefaultDirect: true }, config: { workspaceDir: dir, allow: { groups: ['111'] } }, dataDir: data })
    await on.onOnebot(rawGroupEv())
    assert.equal(f.calls.filter((n) => n === 'parse_url').length, 1)
    assert.ok(on.onebot.some((c) => c.action === 'send_group_msg' && Number(c.params.group_id) === 88888))
    const hist = await on.routes['/history']()
    assert.equal(hist.items.length, 0, '非白名单默认群不污染最近 50 条历史')
    const ownerNotes = on.chatIds.filter((id) => id === 'private:1')
    assert.equal(ownerNotes.length, 1, '首次触发私聊提醒主人')
    assert.match(on.sent[0], /\/dy ban 88888/)

    // 换另一条链接再次触发，不应重复提醒主人
    await on.onOnebot(rawGroupEv({ message: [{ type: 'at', data: { qq: '999' } }, { type: 'text', data: { text: ' https://v.douyin.com/def/' } }] }))
    assert.equal(f.calls.filter((n) => n === 'parse_url').length, 2)
    assert.equal(on.chatIds.filter((id) => id === 'private:1').length, 1, '已见群不重复提醒')
  } finally {
    f.restore()
    rmSync(dir, { recursive: true, force: true })
    rmSync(data, { recursive: true, force: true })
  }
})

test('默认群：跳过白名单群、总开关关闭、调试模式与黑名单', async () => {
  const f = fakeService()
  try {
    const wl = fakeApi({ settings: { groupDefaultDirect: true }, config: { allow: { groups: ['88888'] } } })
    await wl.onOnebot(rawGroupEv())
    const disabled = fakeApi({ settings: { groupDefaultDirect: true }, config: { enabled: false, allow: { groups: [] } } })
    await disabled.onOnebot(rawGroupEv())
    const dbg = fakeApi({ settings: { groupDefaultDirect: true }, config: { debug: true, allow: { groups: [] } } })
    await dbg.onOnebot(rawGroupEv())
    const banned = fakeApi({ settings: { groupDefaultDirect: true, groupBlacklist: '88888' }, config: { allow: { groups: [] } } })
    await banned.onOnebot(rawGroupEv())
    assert.equal(f.calls.filter((n) => n === 'parse_url').length, 0)
  } finally {
    f.restore()
  }
})

test('默认群：60 秒同链去重（说再发放行）与单群每小时上限', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dy-def-rate-'))
  const f = fakeService()
  try {
    const box = fakeApi({
      settings: { groupDefaultDirect: true, groupDefaultMaxPerHour: 2, groupDefaultNotifyOwner: false },
      config: { workspaceDir: dir, allow: { groups: [] } },
    })
    const sentCount = () => box.onebot.filter((c) => c.action === 'send_group_msg').length
    await box.onOnebot(rawGroupEv())
    assert.equal(sentCount(), 1)
    await box.onOnebot(rawGroupEv())
    assert.equal(sentCount(), 1, '60 秒内同链去重')
    await box.onOnebot(rawGroupEv({ message: [{ type: 'at', data: { qq: '999' } }, { type: 'text', data: { text: ' 再发一遍 https://v.douyin.com/abc/' } }] }))
    assert.equal(sentCount(), 2, '明说再发一遍放行（命中解析缓存仍重新发群）')
    await box.onOnebot(rawGroupEv({ message: [{ type: 'at', data: { qq: '999' } }, { type: 'text', data: { text: ' https://v.douyin.com/third/' } }] }))
    assert.equal(sentCount(), 2, '超过每小时上限静默拦截')
  } finally {
    f.restore()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('默认群：并发闸按 groupMaxConcurrent=1 串行排队，队满时静默跳过', async () => {
  const { createGroupGuard } = await import('./lib/group-guard.mjs')
  const guard = createGroupGuard({
    api: { config: () => ({}), dataDir: () => join(tmpdir(), 'g.json'), log: { warn() {} } },
    settings: () => ({ groupMaxConcurrent: 1 }),
    maxQueue: 1,
  })
  const order = []
  let releaseFirst
  const p1 = guard.runWithSlot(async () => {
    order.push('start-1')
    await new Promise((r) => { releaseFirst = r })
    order.push('end-1')
    return 'ok-1'
  })
  const p2 = guard.runWithSlot(async () => {
    order.push('start-2')
    order.push('end-2')
    return 'ok-2'
  })
  const p3 = guard.runWithSlot(async () => {
    order.push('start-3')
    return 'ok-3'
  })
  const r3 = await p3
  assert.deepEqual(r3, { skipped: true, reason: 'busy' })
  releaseFirst()
  assert.equal(await p1, 'ok-1')
  assert.equal(await p2, 'ok-2')
  assert.deepEqual(order, ['start-1', 'end-1', 'start-2', 'end-2'])
})

test('默认群：收到机器人入群事件提醒主人并标记已见，后续首条下载不重复提醒', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dy-def-join-'))
  const data = mkdtempSync(join(tmpdir(), 'dy-def-join-data-'))
  const f = fakeService()
  try {
    const box = fakeApi({ settings: { groupDefaultDirect: true }, config: { workspaceDir: dir, allow: { groups: [] } }, dataDir: data })
    await box.onOnebot({ post_type: 'notice', notice_type: 'group_increase', self_id: 999, group_id: 77777, user_id: 999 })
    assert.equal(box.chatIds.filter((id) => id === 'private:1').length, 1)
    assert.match(box.sent[0], /已加入非白名单群 77777/)
    await box.onOnebot(rawGroupEv({ group_id: 77777 }))
    assert.equal(box.chatIds.filter((id) => id === 'private:1').length, 1, '已因入群提醒过，首次下载不重复提醒')
  } finally {
    f.restore()
    rmSync(dir, { recursive: true, force: true })
    rmSync(data, { recursive: true, force: true })
  }
})

test('/dy ban / bans / unban 管理群聊下载黑名单并校验格式', async () => {
  const box = fakeApi({ settings: { groupBlacklist: '' } })
  assert.match(await box.command.run('bans', ownerChat), /空的/)
  assert.match(await box.command.run('ban abc', ownerChat), /5～12 位数字/)
  assert.match(await box.command.run('ban 88888 99999', ownerChat), /已加入/)
  assert.equal(box.currentSettings().groupBlacklist, '88888 99999')
  assert.match(await box.command.run('bans', ownerChat), /88888 99999/)
  assert.match(await box.command.run('unban 88888', ownerChat), /已移出/)
  assert.equal(box.currentSettings().groupBlacklist, '99999')
})

test('auto 转存完，模型再调 douyin_save 不会重复发；说「再发一遍」才放行', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dy-auto-'))
  const f = fakeService()
  try {
    const box = fakeApi({ settings: { auto: true, mcpUrl: 'http://127.0.0.1:1/mcp/', apiKey: 'k' }, config: { workspaceDir: dir } })
    const chat = { chatId: 'private:1', kind: 'private' }
    await box.onMessage({ ...chat, userId: '1', text: 'https://v.douyin.com/abc/' })
    const tool = box.factory({ chat: ownerChat, level: 'full' })[0]
    const again = await tool.execute({ url: 'https://v.douyin.com/abc/' }, {})
    assert.equal(again.ok, true)
    assert.match(again.message, /没重复发/)
    assert.equal(f.calls.filter((n) => n === 'parse_url').length, 1, '没有第二次解析 / 发送')

    const forced = await tool.execute({ url: 'https://v.douyin.com/abc/ 再发一遍' }, {})
    assert.match(forced.message, /视频发出去了/)
  } finally {
    f.restore()
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------- quiet / douyin_look：读内容但不往聊天里刷屏 ----------

test('cutText：不超长原样返回；超长断在句子处并报还剩多少字', () => {
  assert.deepEqual(cutText('短句。', 100), { text: '短句。', more: 0 })
  const long = '这是一句话。'.repeat(100)
  const cut = cutText(long, 200)
  assert.ok(cut.text.length <= 200)
  assert.ok(cut.text.endsWith('。'))
  assert.equal(cut.text.length + cut.more, long.length)
})

test('douyin_transcript quiet：不发聊天，文字稿进返回值', async () => {
  const f = fakeService({ transcript: '第一句。第二句。' })
  try {
    const box = fakeApi({ transcript: f.transcript })
    const tool = box.factory({ chat: ownerChat, level: 'full' }).find((t) => t.name === 'douyin_transcript')
    const r = await tool.execute({ url: 'https://v.douyin.com/abc/', quiet: true }, {})
    assert.equal(r.ok, true)
    assert.match(r.message, /第一句。第二句。/)
    assert.equal(box.sent.length, 0, 'quiet 时一句话都不该发进聊天')
    assert.equal(box.files.length, 0)
  } finally {
    f.restore()
  }
})

test('douyin_transcript 默认（quiet 没给）还是发聊天', async () => {
  const f = fakeService({ transcript: '第一句。' })
  try {
    const box = fakeApi({ transcript: f.transcript })
    const tool = box.factory({ chat: ownerChat, level: 'full' }).find((t) => t.name === 'douyin_transcript')
    const r = await tool.execute({ url: 'https://v.douyin.com/abc/' }, {})
    assert.equal(r.ok, true)
    assert.match(box.sent.join('\n'), /第一句。/)
  } finally {
    f.restore()
  }
})

test('douyin_comments quiet：评论进返回值，不刷进聊天', async () => {
  const f = fakeService({ comments: [{ text: '好家伙', author: { nickname: '甲' }, digg_count: 3 }] })
  try {
    const box = fakeApi()
    const tool = box.factory({ chat: ownerChat, level: 'full' }).find((t) => t.name === 'douyin_comments')
    const r = await tool.execute({ url: 'https://v.douyin.com/abc/', quiet: true }, {})
    assert.equal(r.ok, true)
    assert.match(r.message, /好家伙/)
    assert.equal(box.sent.length, 0)
  } finally {
    f.restore()
  }
})

test('douyin_look 视频：一次给标题、时长、文字稿、热评，且不发聊天', async () => {
  const f = fakeService({ transcript: '讲了三件事。', comments: [{ text: '说到心坎里了', author: { nickname: '乙' }, digg_count: 8 }] })
  try {
    const box = fakeApi({ transcript: f.transcript })
    const tool = box.factory({ chat: ownerChat, level: 'full' }).find((t) => t.name === 'douyin_look')
    const r = await tool.execute({ url: 'https://v.douyin.com/abc/', comments: 5 }, {})
    assert.equal(r.ok, true)
    assert.match(r.message, /《测试视频》/)
    assert.match(r.message, /视频，2:05/)
    assert.match(r.message, /讲了三件事。/)
    assert.match(r.message, /说到心坎里了/)
    assert.equal(box.sent.length, 0, '看内容时不许往聊天里刷')
    assert.equal(box.files.length, 0)
  } finally {
    f.restore()
  }
})

test('douyin_look 视频：comments 默认 0 就不去读评论', async () => {
  const f = fakeService({ transcript: '只有口播。' })
  try {
    const box = fakeApi({ transcript: f.transcript })
    const tool = box.factory({ chat: ownerChat, level: 'full' }).find((t) => t.name === 'douyin_look')
    const r = await tool.execute({ url: 'https://v.douyin.com/abc/' }, {})
    assert.equal(r.ok, true)
    assert.ok(!f.calls.includes('list_comments'))
  } finally {
    f.restore()
  }
})

test('douyin_look 图集：能看图时返回 image 块，不调转写', async () => {
  const f = fakeService({ kind: 'image_album', images: 5 })
  try {
    const box = fakeApi({
      visual: true,
      imageLib: { imageToolBlock: async (_dsh, buf) => ({ type: 'image', attachment: 'a-' + buf.length, mediaType: 'image/jpeg' }) },
    })
    const tool = box.factory({ chat: ownerChat, level: 'full' }).find((t) => t.name === 'douyin_look')
    const r = await tool.execute({ url: 'https://v.douyin.com/abc/' }, {})
    assert.equal(r.ok, true)
    assert.equal(r.images.length, 3, '最多给三张，别把上下文塞满')
    assert.equal(box.vuCalls.length, 0, '图集没声音，不该去转写')
    const blocks = tool.output.render({}, r)
    assert.equal(blocks.filter((b) => b.type === 'image').length, 3)
    assert.match(blocks[0].text, /图集共 5 张/)
    assert.equal(box.sent.length, 0)
  } finally {
    f.restore()
  }
})

test('douyin_look 图集：模型看不了图就如实说，不硬塞图片块', async () => {
  const f = fakeService({ kind: 'image_album', images: 2 })
  try {
    const box = fakeApi({ visual: false })
    const tool = box.factory({ chat: ownerChat, level: 'full' }).find((t) => t.name === 'douyin_look')
    const r = await tool.execute({ url: 'https://v.douyin.com/abc/' }, {})
    assert.equal(r.ok, true)
    assert.deepEqual(r.images, [])
    assert.match(r.message, /看不了图/)
  } finally {
    f.restore()
  }
})

test('douyin_look 图集：webp 先转成 jpeg 再交给模型（模型接口不认 webp）', async () => {
  const webp = Buffer.from([0x52, 0x49, 0x46, 0x46, 1, 2, 3, 4, 0x57, 0x45, 0x42, 0x50, 5, 6, 7, 8])
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 9, 9, 9, 9])
  const f = fakeService({ kind: 'image_album', images: 2, imageBytes: webp })
  try {
    const seen = []
    const box = fakeApi({
      visual: true,
      imageLib: {
        findFfmpeg: () => 'ffmpeg',
        shrinkImage: async (buf) => { seen.push('shrink'); return buf[0] === 0x52 ? jpeg : null },
        imageToolBlock: async (_dsh, buf) => { seen.push(buf[0] === 0xff ? 'jpeg' : 'raw'); return { type: 'image', attachment: 'a' + seen.length, mediaType: 'image/jpeg' } },
      },
    })
    const tool = box.factory({ chat: ownerChat, level: 'full' }).find((t) => t.name === 'douyin_look')
    const r = await tool.execute({ url: 'https://v.douyin.com/abc/' }, {})
    assert.equal(r.ok, true)
    assert.equal(r.images.length, 2)
    assert.deepEqual(seen, ['shrink', 'jpeg', 'shrink', 'jpeg'], '每张 webp 都要先转 jpeg 再登记')
  } finally {
    f.restore()
  }
})

test('douyin_look 图集：转不了 jpeg 时退回原图，别一张都不给', async () => {
  const webp = Buffer.from([0x52, 0x49, 0x46, 0x46, 1, 2, 3, 4, 0x57, 0x45, 0x42, 0x50, 5, 6, 7, 8])
  const f = fakeService({ kind: 'image_album', images: 1, imageBytes: webp })
  try {
    const box = fakeApi({
      visual: true,
      imageLib: {
        findFfmpeg: () => '',
        shrinkImage: async () => null,
        imageToolBlock: async (_dsh, buf) => ({ type: 'image', attachment: 'a-' + buf.length, mediaType: 'image/webp' }),
      },
    })
    const tool = box.factory({ chat: ownerChat, level: 'full' }).find((t) => t.name === 'douyin_look')
    const r = await tool.execute({ url: 'https://v.douyin.com/abc/' }, {})
    assert.equal(r.images.length, 1)
  } finally {
    f.restore()
  }
})

test('lookResultBlocks：没图只回文字；失败加 ✗', () => {
  assert.deepEqual(lookResultBlocks({}, { ok: true, message: '看到了' }), [{ type: 'text', text: '看到了' }])
  assert.match(lookResultBlocks({}, { ok: false, message: '没取到' })[0].text, /✗ 没取到/)
})

// ---------- 默认值设置项 ----------

test('设置项：看图 / 读稿 / 评论的默认值都有，且兜底值合理', () => {
  assert.equal(mod.defaults.lookComments, 0)
  assert.equal(mod.defaults.lookTranscript, true)
  assert.equal(mod.defaults.lookImages, 3)
  assert.equal(mod.defaults.quietRead, false)
  for (const key of ['lookComments', 'lookTranscript', 'lookImages', 'quietRead']) {
    assert.ok(mod.settings.some((s) => s.key === key), `设置面板要有 ${key}`)
  }
})

test('douyin_look 没给参数时按设置里的默认值走：读评论、限制图片张数', async () => {
  const f = fakeService({
    kind: 'image_album',
    images: 5,
    comments: [{ text: '沙发', digg_count: 9, author: { nickname: '甲' } }],
  })
  try {
    const box = fakeApi({
      settings: { lookComments: 2, lookImages: 2 },
      visual: true,
      imageLib: { imageToolBlock: async () => ({ type: 'image', attachment: 'a', mediaType: 'image/jpeg' }) },
    })
    const tool = box.factory({ chat: ownerChat, level: 'full' }).find((t) => t.name === 'douyin_look')
    const r = await tool.execute({ url: 'https://v.douyin.com/abc/' }, {})
    assert.equal(r.ok, true)
    assert.equal(r.images.length, 2, '按 lookImages 只给两张')
    assert.match(r.message, /热评/, 'lookComments=2 时默认读评论')
    assert.ok(f.calls.includes('list_comments'))
  } finally {
    f.restore()
  }
})

test('douyin_look：设置里关了读稿，默认就不转写；显式 transcript:true 还是读', async () => {
  const f = fakeService({ transcript: '不该出现。' })
  try {
    const box = fakeApi({ settings: { lookTranscript: false }, transcript: f.transcript })
    const tool = box.factory({ chat: ownerChat, level: 'full' }).find((t) => t.name === 'douyin_look')
    const off = await tool.execute({ url: 'https://v.douyin.com/abc/' }, {})
    assert.doesNotMatch(off.message, /不该出现/)
    assert.equal(box.vuCalls.length, 0)

    const on = await tool.execute({ url: 'https://v.douyin.com/abc/', transcript: true }, {})
    assert.match(on.message, /不该出现/)
    assert.equal(box.vuCalls.length, 1)
  } finally {
    f.restore()
  }
})

test('quietRead 开着：douyin_transcript 默认不发聊天，显式 quiet:false 才发', async () => {
  const f = fakeService({ transcript: '安静地读完。' })
  try {
    const quietBox = fakeApi({ settings: { quietRead: true }, config: { workspaceDir: tmpdir() }, transcript: f.transcript })
    const quietTool = quietBox.factory({ chat: ownerChat, level: 'full' }).find((t) => t.name === 'douyin_transcript')
    const r = await quietTool.execute({ url: 'https://v.douyin.com/abc/' }, {})
    assert.equal(r.ok, true)
    assert.match(r.message, /安静地读完/)
    assert.deepEqual(quietBox.sent, [], 'quietRead 默认就不刷聊天')

    const loudBox = fakeApi({ settings: { quietRead: true }, config: { workspaceDir: tmpdir() }, transcript: f.transcript })
    const loudTool = loudBox.factory({ chat: ownerChat, level: 'full' }).find((t) => t.name === 'douyin_transcript')
    await loudTool.execute({ url: 'https://v.douyin.com/abc/', quiet: false }, {})
    assert.ok(loudBox.sent.length, '显式 quiet:false 要照旧发到聊天')
  } finally {
    f.restore()
  }
})

// ---------- 面板 ----------

test('模块声明了 panel.js，且文件真的存在（install 会一起拷过去）', () => {
  assert.equal(mod.panel, 'panel.js')
  assert.ok(existsSync(new URL('./panel.js', import.meta.url)), 'panel.js 要跟 index.mjs 放一起')
})

test('面板 /look：贴链接就返回标题和文字稿，不发聊天', async () => {
  const f = fakeService({ title: '试看标题', transcript: '面板里看到的稿子。' })
  try {
    const box = fakeApi({ config: { workspaceDir: tmpdir() }, transcript: f.transcript })
    const r = await box.routes['/look']({ body: { url: 'https://v.douyin.com/abc/' } })
    assert.equal(r.ok, true)
    assert.equal(r.title, '试看标题')
    assert.match(r.transcript, /面板里看到的稿子/)
    assert.deepEqual(box.sent, [], '预览不能往聊天里发东西')
  } finally {
    f.restore()
  }
})

test('面板 /look：没链接就回一句人话', async () => {
  const box = fakeApi()
  const r = await box.routes['/look']({ body: { url: '随便说说' } })
  assert.equal(r.ok, false)
  assert.match(r.message, /没有抖音 \/ B站链接/)
})

test('面板 /look：图集给缩略图 data URL，不给附件块', async () => {
  const f = fakeService({ kind: 'image_album', images: 2, imageBytes: Buffer.from([0xff, 0xd8, 0xff, 1, 2, 3]) })
  try {
    const box = fakeApi({
      settings: { mcpUrl: 'http://127.0.0.1:1/mcp/', apiKey: 'k' },
      imageLib: {
        findFfmpeg: () => 'ffmpeg',
        shrinkImage: async (buf) => buf,
        imageToolBlock: async () => null,
      },
    })
    const r = await box.routes['/look']({ body: { url: 'https://v.douyin.com/abc/' } })
    assert.equal(r.ok, true)
    assert.equal(r.thumbs.length, 2)
    assert.match(r.thumbs[0], /^data:image\//)
  } finally {
    f.restore()
  }
})

// ---------- 自动钩子：同一条链接别重复发 ----------

test('auto 开着：同一条链接连着发两次，只转存一次', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dy-auto-'))
  const f = fakeService()
  try {
    const box = fakeApi({ settings: { auto: true, mcpUrl: 'http://127.0.0.1:1/mcp/', apiKey: 'k' }, config: { workspaceDir: dir } })
    const owner = (text) => ({ chatId: 'private:1', kind: 'private', userId: '1', text })
    assert.equal(await box.onMessage(owner('https://v.douyin.com/abc/')), true)
    assert.equal(await box.onMessage(owner('https://v.douyin.com/abc/')), true, '重复的链接也照样不惊动模型')
    assert.equal(f.calls.filter((n) => n === 'parse_url').length, 1, '第二次不该再解析 / 再发一遍')

    const talk = await box.onMessage(owner('你看看这个 https://v.douyin.com/abc/'))
    assert.equal(talk, false, '想聊的时候交给她')
    assert.equal(f.calls.filter((n) => n === 'parse_url').length, 1, '想聊也别重发媒体')
  } finally {
    f.restore()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('auto 开着：明说「再发一遍」就去重让路', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dy-auto-'))
  const f = fakeService()
  try {
    const box = fakeApi({ settings: { auto: true }, config: { workspaceDir: dir } })
    const owner = (text) => ({ chatId: 'private:1', kind: 'private', userId: '1', text })
    await box.onMessage(owner('https://v.douyin.com/abc/'))
    await box.onMessage(owner('再发一遍 https://v.douyin.com/abc/'))
    assert.equal(box.onebot.length, 2, '明说再发一遍就要真的再发一次')
  } finally {
    f.restore()
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------- 挂载与设置 ----------

function fakeApi({ settings = {}, sent = [], files = [], voices = [], config = {}, visual = false, imageLib = null, transcript = '大家好，今天讲三件事。', dataDir = mkdtempSync(join(tmpdir(), 'dy-data-')), getMsg = null } = {}) {
  let curSettings = { ...mod.defaults, ...settings }
  const box = { factory: null, rule: null, command: null, onMessage: null, onOnebot: null, context: null, sent, files, voices, segments: [], routes: {}, chatIds: [], onebot: [], vuCalls: [], currentSettings: () => curSettings }
  box.api = {
    id: mod.id,
    config: () => ({ ownerQQ: '1', botQQ: '999', workspaceDir: '', ...config }),
    settings: () => curSettings,
    saveSettings: (patch) => { curSettings = { ...curSettings, ...patch }; return curSettings },
    dataDir: (name) => join(dataDir, name),
    defineTool,
    tool: (fn) => { box.factory = fn },
    route: (path, handler) => { box.routes[path] = handler },
    command: (c) => { box.command = c },
    on: (event, fn) => {
      if (event === 'message') box.onMessage = fn
      if (event === 'onebot') box.onOnebot = fn
    },
    rule: (fn) => { box.rule = fn },
    context: (fn) => { box.context = fn },
    use: (id) => (id === 'video-understand' ? {
      understand: async (input) => { box.vuCalls.push(input); return { transcript: { text: transcript } } },
      status: () => ({ enabled: true }),
    } : null),
    log: { info() {}, warn() {}, error() {}, debug() {} },
    sendText: async (chatId, text) => { box.chatIds.push(chatId); sent.push(text) },
    sendImage: async (chatId) => { box.chatIds.push(chatId) },
    sendSegments: async (chatId, segs) => { box.chatIds.push(chatId); box.segments.push(segs) },
    sendFile: async (chatId, file, name) => { box.chatIds.push(chatId); files.push({ file, name }) },
    sendVoiceFile: async (chatId, file, note) => { box.chatIds.push(chatId); voices.push({ file, note }) },
    dsh: {},
    lib: (key) => {
      if (key !== 'core/img.js') throw new Error('没有这个内部文件')
      return imageLib || { imageToolBlock: async () => null }
    },
    core: {
      onebot: {
        call: async (action, params) => {
          box.onebot.push({ action, params })
          if (action === 'get_msg' && getMsg) {
            return typeof getMsg === 'function' ? await getMsg(params) : getMsg
          }
          return {}
        },
      },
      hub: { canSeeImages: async () => visual },
      http: { body: async (req) => req?.body || {} },
    },
  }
  box.exports = mod.setup(box.api)
  return box
}

const ownerChat = { chatId: 'private:1', kind: 'private' }

test('setup：群聊 / 系统会话没有工具，主人私聊有五个', () => {
  const box = fakeApi()
  assert.deepEqual(box.factory({ chat: { chatId: 'group:1', kind: 'group' }, level: 'social' }), [])
  assert.deepEqual(box.factory({ chat: { chatId: 'system', kind: 'system' }, level: 'full' }), [])
  const tools = box.factory({ chat: ownerChat, level: 'full' })
  assert.deepEqual(tools.map((t) => t.name), ['douyin_save', 'douyin_bgm', 'douyin_transcript', 'douyin_comments', 'douyin_look'])
  const tr = tools.find((t) => t.name === 'douyin_transcript')
  const lk = tools.find((t) => t.name === 'douyin_look')
  assert.equal(tr.slow, true, '转写要几十秒，得挂慢工具提示')
  assert.ok(lk.slow, '看图也要几十秒，得挂慢工具提示')
  assert.equal(typeof lk.output.render, 'function', 'douyin_look 要能往结果里带图')
})

test('setup：readAuto 关着时，工具描述只认「主人明说」', () => {
  const off = fakeApi({ settings: { readAuto: false } })
  const on = fakeApi({ settings: { readAuto: true } })
  const offTr = off.factory({ chat: ownerChat, level: 'full' }).find((t) => t.name === 'douyin_transcript')
  const offCm = off.factory({ chat: ownerChat, level: 'full' }).find((t) => t.name === 'douyin_comments')
  const onTr = on.factory({ chat: ownerChat, level: 'full' }).find((t) => t.name === 'douyin_transcript')
  assert.match(offTr.description, /只有主人明确说要/)
  assert.match(offCm.description, /只有主人明确说要/)
  assert.match(onTr.description, /可以自己判断|主人问起/)
  assert.doesNotMatch(onTr.description, /绝对不要用/)
})

test('setup：默认只发媒体，且已清理全部 dtk 设置项', () => {
  assert.equal(mod.version, '1.0.0')
  assert.equal(mod.defaults.readAuto, false)
  assert.equal(mod.defaults.transcriptChars, 6000)
  assert.equal(mod.defaults.commentCount, 10)
  assert.equal(mod.defaults.bgmMode, 'auto')
  for (const oldKey of ['mcpUrl', 'apiKey', 'accountFile', 'autoStart', 'idleMinutes']) {
    assert.equal(oldKey in mod.defaults, false, `不应残留 dtk 默认字段 ${oldKey}`)
    assert.equal(mod.settings.some((s) => s.key === oldKey), false, `不应残留 dtk 设置项 ${oldKey}`)
  }
  for (const newKey of ['douyinCookie', 'biliCookie', 'bgmMode']) {
    assert.ok(mod.settings.some((s) => s.key === newKey), `应包含设置项 ${newKey}`)
  }
  const maxImg = mod.settings.find((s) => s.key === 'maxImages')
  assert.equal(maxImg.max, 9)
})

test('setup：规则只进私聊，且点明读稿 / 读评论要主人明说', () => {
  const box = fakeApi()
  assert.equal(box.rule('social'), '')
  const rule = box.rule('private')
  assert.match(rule, /douyin_save/)
  assert.match(rule, /douyin_bgm/)
  assert.match(rule, /douyin_transcript/)
  assert.match(rule, /douyin_comments/)
  assert.match(rule, /douyin_look/)
  assert.match(rule, /不要主动读稿/)
  assert.match(rule, /别提工具名/, '别让她在聊天里报工具名 / 失败原因')
})

test('setup：/dy 默认走转存，支持 /dy bgm 提取原声', async () => {
  const f = fakeService()
  try {
    const box = fakeApi()
    assert.match(await box.command.run('', { chatId: 'private:1', kind: 'private' }), /没有抖音 \/ B站链接/)
    assert.match(await box.command.run('随便说点什么', { chatId: 'private:1', kind: 'private' }), /没有抖音 \/ B站链接/)
    assert.deepEqual(parseCommand('bgm https://v.douyin.com/abc/'), { mode: 'bgm', text: 'https://v.douyin.com/abc/' })
    assert.deepEqual(parseCommand('音乐 https://v.douyin.com/abc/'), { mode: 'bgm', text: 'https://v.douyin.com/abc/' })
    const res = await box.command.run('bgm https://v.douyin.com/abc/', { chatId: 'private:1', kind: 'private' })
    assert.match(res, /语音条/)
    assert.equal(box.voices.length, 1)
  } finally {
    f.restore()
  }
})

test('面板 /status、/history 与 /resend 联动', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dy-panel-'))
  const data = mkdtempSync(join(tmpdir(), 'dy-panel-data-'))
  const f = fakeService()
  try {
    const box = fakeApi({ settings: { douyinCookie: 'sessionid=x' }, config: { workspaceDir: dir }, dataDir: data })
    const st = await box.routes['/status']()
    assert.equal(st.ok, true)
    assert.equal(st.parser, 'builtin-js')
    assert.equal(st.cookies.douyin, true)
    assert.equal(st.cookies.bilibili, false)
    assert.equal(st.videoUnderstand.available, true)

    const tool = box.factory({ chat: ownerChat, level: 'full' }).find((t) => t.name === 'douyin_save')
    await tool.execute({ url: 'https://v.douyin.com/abc/' }, {})
    const hist = await box.routes['/history']()
    assert.equal(hist.ok, true)
    assert.equal(hist.items.length, 1)
    assert.equal(hist.items[0].title, '测试视频')

    const rs = await box.routes['/resend']({ body: { id: hist.items[0].id } })
    assert.equal(rs.ok, true)
    assert.equal(box.onebot.length, 2)
  } finally {
    f.restore()
    rmSync(dir, { recursive: true, force: true })
    rmSync(data, { recursive: true, force: true })
  }
})

test('直播间与主页识别：save 返回友好信息而非报错', async () => {
  const orig = globalThis.fetch
  globalThis.fetch = async (url) => {
    const u = String(url)
    if (u.includes('api.live.bilibili.com/room/v1/Room/get_info')) {
      return new Response(JSON.stringify({ code: 0, data: { room_id: 6, uid: 2, title: '测试直播中', live_status: 1, online: 120 } }), { status: 200 })
    }
    if (u.includes('api.live.bilibili.com/live_user/v1/Master/info')) {
      return new Response(JSON.stringify({ code: 0, data: { info: { uname: '主播X' } } }), { status: 200 })
    }
    if (u.includes('/x/web-interface/card')) {
      return new Response(JSON.stringify({ code: 0, data: { follower: 888, archive_count: 12, card: { mid: 2, name: 'UP主Y', sign: '简介' } } }), { status: 200 })
    }
    return new Response('{}', { status: 404 })
  }
  try {
    const box = fakeApi()
    const tool = box.factory({ chat: ownerChat, level: 'full' }).find((t) => t.name === 'douyin_save')
    const live = await tool.execute({ url: 'https://live.bilibili.com/6' }, {})
    assert.equal(live.ok, true)
    assert.equal(live.kind, 'live')
    assert.match(box.sent[0], /直播间/)

    const prof = await tool.execute({ url: 'https://space.bilibili.com/2' }, {})
    assert.equal(prof.ok, true)
    assert.equal(prof.kind, 'profile')
    assert.match(box.sent[1], /主页/)
  } finally {
    globalThis.fetch = orig
  }
})

test('模块定义符合扩展接口', () => {
  assert.equal(mod.id, 'douyin-save')
  assert.equal(mod.api, 1)
  assert.equal(typeof mod.setup, 'function')
  assert.equal(mod.defaults.auto, false)
  assert.ok(mod.settings.some((s) => s.key === 'videoMode'))
  assert.ok(mod.settings.some((s) => s.key === 'readAuto'))
})

// ---------- 给手机 App 的今日保存数 / 队列 ----------

const statsDayKey = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`

test('stats：今日保存数从文件读，跨天归零，queue 固定返回 null', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dy-stats-'))
  try {
    writeFileSync(join(dir, 'douyin-saved.json'), JSON.stringify({ day: statsDayKey(), saved: 3 }))
    const box = fakeApi({ dataDir: dir })
    const s = await box.exports.stats()
    assert.equal(s.todaySaved, 3)
    assert.equal(s.queue, null)
    assert.equal(s.queueAt, null)

    writeFileSync(join(dir, 'douyin-saved.json'), JSON.stringify({ day: '2000-01-01', saved: 9 }))
    const stale = fakeApi({ dataDir: dir })
    assert.equal((await stale.exports.stats()).todaySaved, 0, '昨天的数不能算今天')
    assert.equal((await stale.exports.stats()).queue, null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('stats：自动转存成功后今日保存数 +1', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dy-auto-'))
  const data = mkdtempSync(join(tmpdir(), 'dy-data-'))
  const f = fakeService()
  try {
    const box = fakeApi({ settings: { auto: true }, config: { workspaceDir: dir }, dataDir: data })
    assert.equal(await box.onMessage({ chatId: 'private:1', kind: 'private', userId: '1', text: 'https://v.douyin.com/abc/' }), true)
    assert.equal((await box.exports.stats()).todaySaved, 1)
  } finally {
    f.restore()
    rmSync(dir, { recursive: true, force: true })
    rmSync(data, { recursive: true, force: true })
  }
})

// ---------- 社区市场 MODULE_SPEC 合规自检 ----------

test('社区市场规范：module.json、LICENSE、panel.js、能力扫描与零仓内依赖', () => {
  const root = new URL('./', import.meta.url)
  const manifest = JSON.parse(readFileSync(new URL('./module.json', root), 'utf8'))
  assert.equal(manifest.id, mod.id)
  assert.equal(manifest.version, mod.version)
  assert.equal(manifest.api, mod.api)
  assert.equal(manifest.license, 'MIT')
  assert.equal(manifest.category, 'tool')
  assert.ok(Array.isArray(manifest.tags) && manifest.tags.length <= 5)
  assert.deepEqual(manifest.requires, [])
  assert.ok(existsSync(new URL('./LICENSE', root)), '缺少 LICENSE')
  assert.ok(existsSync(new URL('./README.md', root)), '缺少 README.md')

  const panelSource = readFileSync(new URL('./panel.js', root), 'utf8')
  new Function(panelSource) // eslint-disable-line no-new-func

  // 与官方 dsh-aurabot-qq-mods/scripts/lib.mjs 同款能力正则扫描
  const CAPABILITIES = {
    network: /\bfetch\(|node:(https?|net|tls|dgram)|from ['"](https?|net|tls)['"]|\bWebSocket\b/,
    filesystem: /node:fs|from ['"]fs['"]|require\(['"]fs['"]\)/,
    process: /child_process|process\.dlopen|node:worker_threads/,
    'dynamic-code': /\beval\(|new Function\b|node:vm|require\(['"]vm['"]\)/,
    'plugin-config': /\bapi\.(config|setConfig)\(/,
    'plugin-internals': /\bapi\.(core|lib|dsh)\b|globalThis\.aurabot/,
  }
  const skipDirs = new Set(['node_modules', '.git', 'test', 'tests', 'fixtures', '__tests__'])
  const codeFiles = []
  function collectCode(dir) {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (skipDirs.has(e.name)) continue
      const full = join(dir, e.name)
      if (e.isDirectory()) collectCode(full)
      else if (e.isFile() && /\.m?js$/.test(e.name) && !/\.test\.m?js$/.test(e.name)) codeFiles.push(full)
    }
  }
  collectCode(root.pathname.replace(/^\/([A-Za-z]:)/, '$1'))
  const allCode = codeFiles.map((f) => readFileSync(f, 'utf8')).join('\n')
  const scanned = Object.keys(CAPABILITIES).filter((k) => CAPABILITIES[k].test(allCode)).sort()
  assert.deepEqual(scanned, [...manifest.capabilities].sort(), 'capabilities 声明必须与源码扫描完全一致')
  assert.ok(!scanned.includes('dynamic-code'), '扩展源码不得包含动态代码执行')

  for (const f of codeFiles) {
    const src = readFileSync(f, 'utf8')
    assert.doesNotMatch(src, /\.\.\/\.\.\/src\//, `${f} 不得引用仓内 src/`)
    assert.doesNotMatch(src, /dtk-client|mcpUrl|dtk\.exe/, `${f} 不得残留 dtk 引用`)
  }
  const selfTest = readFileSync(new URL('./index.test.mjs', root), 'utf8')
  assert.doesNotMatch(selfTest, /\.\.\/\.\.\/src\//, 'index.test.mjs 不得引用仓内 src/')
})
