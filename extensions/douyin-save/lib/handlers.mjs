// 抖音转存扩展的路由、工具、命令、消息监听与上下文/规则装配。

import { pickLink, parseBlacklist, inBlacklist } from './links.mjs'
import { LOOK_IMAGES, lookResultBlocks } from './media.mjs'
import { DEDUPE_MS, RESEND_RE } from './actions.mjs'

/** 群里 @ 它说这些词，才算「要把刚才那条链接下载发出来」；只发链接 / 只 @ 都不算。 */
const GROUP_DOWNLOAD_RE = /下载|下一下|发我|发给我|存一下|存下来|转存|保存|取下来|取一下|来一份|要一份|帮我下/i

const MODE_WORDS = [
  { mode: 'comments', re: /^(评论|热评|留言)/ },
  { mode: 'transcript', re: /^(转写|转文字|文字稿|文字|字幕|总结|摘要|概括)/ },
]

/**
 * 这句话是不是在要文字稿 / 评论（不要求开头就是动词，正常说话也算）。
 * 「收到链接就自动发」开着时靠它让路：主人说要转写，就不能被自动转存吞掉。
 */
export function wantsRead(text) {
  return /转写|转文字|文字稿|字幕|讲了什么|讲了啥|说了什么|说啥|总结|摘要|概括|评论|热评|留言/.test(String(text || ''))
}

/**
 * 这句话是不是在跟主人聊那条视频（而不是单纯要文件）。
 * 抖音分享文案里自带「看看【…】」，所以不能拿裸「看看」当信号，得是「你看看」「看看这个」这种。
 */
export function chatIntent(text) {
  return /你看看|看看这个|看看那条|看下这个|看一下这个|你觉得|你怎么看|怎么样|好看吗|什么感觉|有意思吗|评价一下|说说这个|聊聊/.test(String(text || ''))
}

/** 解析 /dy 的参数：默认是转存，开头有「转写 / 评论」这类词就换成对应的活。 */
export function parseCommand(arg) {
  const raw = String(arg || '').trim()
  if (!raw) return { mode: 'save', text: '' }
  for (const { mode, re } of MODE_WORDS) {
    const m = raw.match(re)
    if (!m) continue
    // 「评论」后面得真跟了点东西才算；光一个词当作没链接，交回去报错更清楚
    return { mode, text: raw.slice(m[0].length).replace(/^[:：\s]+/, '') }
  }
  return { mode: 'save', text: raw }
}

/** 挂载面板接口、工具、命令、消息与上下文钩子。 */
export function registerDouyinHandlers({ api, settings, actions }) {
  /** 面板「试看」：只读，不发 QQ、不改配置。 */
  api.route('/look', async (req) => {
    const body = await api.core.http.body(req)
    const text = String(body.url || body.text || '')
    if (!pickLink(text)) return { ok: false, message: '这段话里没有抖音 / B站链接' }
    try {
      return await actions.previewNow(text, {
        comments: body.comments === undefined ? 0 : body.comments,
        transcript: body.transcript === undefined ? true : body.transcript === true,
        images: body.images === undefined ? settings().lookImages : body.images,
      })
    } catch (error) {
      return { ok: false, message: error.message }
    }
  })

  api.tool(({ chat, level }) => {
    if (chat.kind === 'system' || level !== 'full') return []
    const s = settings()
    // 默认（readAuto 关）只认「主人明说」；开了才允许她自己判断值不值得读。
    const readHint = s.readAuto
      ? '主人问起视频讲了什么、或者想知道评论区怎么样时可以用；主人只发链接说要下载时不要用。'
      : '只有主人明确说要「转写」「文字稿」「字幕」「总结」，问「这条讲了什么」，或者拿着刚发来的链接说「你看看这个」「你觉得怎么样」时，才用；主人只发链接、说要下载时绝对不要用。'
    const urlProp = { type: 'string', description: '抖音或 B站链接（含 v.douyin.com / b23.tv 短链），或者包含链接的整段分享文案' }
    const quietOn = s.quietRead === true
    const quietProp = {
      type: 'boolean',
      description: `默认 ${quietOn ? 'true（不发聊天，内容只给你）' : 'false（直接把结果发到这个聊天）'}。不想让主人看到这一屏原文时就传 true，只把内容拿给你自己看。`,
    }
    const lookComments = Math.max(0, Math.min(30, Number(s.lookComments) || 0))
    const lookTranscript = s.lookTranscript !== false
    const lookImages = Math.max(1, Math.min(9, Number(s.lookImages) || LOOK_IMAGES))
    return [
      api.defineTool({
        name: 'douyin_save',
        description: '把主人发来的抖音或 B站链接里的视频 / 图集取下来，直接发到这个聊天。主人发链接并说「下载」「发我」「存一下」时用；链接里是视频就发视频，是图文就发图。刚自动转存过同一条链接时不用再调，会直接告诉你不重复发。',
        properties: { url: urlProp },
        required: ['url'],
        execute: async ({ url }) => actions.alreadySent(chat, url) || actions.save(chat, url),
      }),
      api.defineTool({
        name: 'douyin_transcript',
        description: `把主人发来的抖音或 B站链接里的视频转成文字。默认${quietOn ? '不发聊天、只把文字稿交给你自己看' : '把文字稿直接发到这个聊天'}；quiet 反过来时按 quiet 说的做。转写要先把视频存到本机服务、再跑语音识别，通常几十秒，长视频更久。图集没有声音，别调这个。` + readHint,
        properties: { url: urlProp, quiet: quietProp },
        required: ['url'],
        slow: true,
        execute: async ({ url, quiet }) => actions.transcript(chat, url, { quiet: quiet === undefined ? quietOn : quiet === true }),
      }),
      api.defineTool({
        name: 'douyin_comments',
        description: `把主人发来的抖音或 B站视频下面的评论读出来（带点赞数）。默认${quietOn ? '不发聊天、只把评论交给你自己看' : '直接发到这个聊天'}；quiet 反过来时按 quiet 说的做。` + readHint,
        properties: { url: urlProp, quiet: quietProp },
        required: ['url'],
        execute: async ({ url, quiet }) => actions.comments(chat, url, { quiet: quiet === undefined ? quietOn : quiet === true }),
      }),
      api.defineTool({
        name: 'douyin_look',
        description: '看一条抖音 / B站链接里的东西：一次拿到标题、类型、时长、文字稿和热评，图集还能真看图。全程不往聊天里发任何东西，内容只交给你自己看。主人说「你看看这个」「你觉得怎么样」「这条讲了什么」时优先用这个，看完用自己的话跟他聊，别把内容原样贴出来。',
        properties: {
          url: urlProp,
          comments: { type: 'integer', description: `顺带看几条热评，0 = 不看（默认 ${lookComments}）`, minimum: 0, maximum: 30 },
          transcript: { type: 'boolean', description: `视频要不要读文字稿（默认 ${lookTranscript ? 'true' : 'false'}）；图集本来就没声音，会自动跳过` },
        },
        required: ['url'],
        slow: '我看看这条讲什么，稍等一下。',
        render: lookResultBlocks,
        execute: async ({ url, comments, transcript }) => actions.look(chat, url, {
          comments: comments === undefined ? lookComments : comments,
          transcript: transcript === undefined ? lookTranscript : transcript,
          images: lookImages,
        }),
      }),
    ]
  })

  api.command({
    name: 'dy',
    aliases: ['抖音'],
    desc: '抖音 / B站链接 → 视频 / 图集；也可以「/dy 转写 <链接>」「/dy 评论 <链接>」',
    run: async (arg, msg) => {
      try {
        const { mode, text } = parseCommand(arg)
        const r = mode === 'transcript' ? await actions.transcript(msg, text)
          : mode === 'comments' ? await actions.comments(msg, text)
            : await actions.save(msg, text)
        return r.message
      } catch (error) {
        return '没成：' + error.message
      }
    },
  })

  // 私聊：主人发链接就自动发（默认关；只发媒体，不读稿不读评论）
  // 群聊：先发链接、再由同一个人 @它 说「下载 / 发我 / 存一下」，才发到那个群（默认关，带黑名单）
  api.on('message', async (msg) => {
    if (!msg) return false
    const s = settings()

    if (msg.kind === 'group') {
      if (!s.groupAuto) return false
      if (inBlacklist(parseBlacklist(s.groupBlacklist), msg)) return false
      // 群里看到链接就先记着（不管 @ 没 @），供下一条「@它下载」用
      const here = pickLink(msg.text)
      if (here) actions.rememberGroupLink(msg, here)
      // 只 @ 不说下载、或者只发链接不 @，都不接管
      if (!msg.mentioned || !GROUP_DOWNLOAD_RE.test(String(msg.text || ''))) return false
      const link = here || actions.groupLinkOf(msg)
      if (!link) return false
      try {
        const r = await actions.save(msg, link)
        if (r.ok) api.log.info('群链接已转存：' + r.message)
        else {
          api.log.info('群链接没转成：' + r.message)
          await api.sendText(msg.chatId, `这个链接没转成：${r.message}`).catch(() => {})
        }
      } catch (error) {
        api.log.warn('群链接自动转存失败：', error.message)
        return false
      }
      return true
    }

    if (!s.auto) return false
    if (msg.chatId !== 'private:' + String(api.config().ownerQQ || '')) return false
    const link = pickLink(msg.text)
    if (!link) return false
    // 这条是在要文字稿 / 评论：别接管，交给她自己按工具描述去做
    if (wantsRead(msg.text)) return false
    // 链接 + 「你看看这个」：先转存，再交给她接话（上下文里会带上这条）
    const talk = chatIntent(msg.text)
    // 同一条链接刚发过就别再发一遍（分享文案会重复触发），但主人明说「再发一遍」时照发
    const prev = actions.recentOf(msg.chatId)
    if (prev && prev.link === link && Date.now() - prev.at < DEDUPE_MS && !RESEND_RE.test(String(msg.text || ''))) {
      api.log.info(`同一条链接 ${DEDUPE_MS / 60000} 分钟内已经发过，这次不重复发`)
      return !talk
    }
    try {
      const r = await actions.save(msg, msg.text)
      if (r.ok) api.log.info('链接已自动转存：' + r.message)
      else api.log.info('链接没转成：' + r.message)
      if (!r.ok && !talk) {
        await api.sendText(msg.chatId, `这个链接没转成：${r.message}`).catch(() => {})
        return true
      }
    } catch (error) {
      api.log.warn('链接自动转存失败：', error.message)
      return false
    }
    return !talk
  })

  // 自动转存完，主人接着说「你看看这个」：把刚才那条塞进上下文，她才知道在说哪条
  api.context(({ chat }) => {
    if (!chat || chat.kind !== 'private') return ''
    if (chat.chatId !== 'private:' + String(api.config().ownerQQ || '')) return ''
    const r = actions.recentOf(chat.chatId)
    if (!r) return ''
    const what = r.kind === 'image_album' ? '图集' : '视频'
    const name = r.platform === 'bilibili' ? 'B站' : '抖音'
    return `刚才主人发的那条${name}${what}已经自动转存、发到这个聊天里了${r.title ? `：《${r.title}》` : ''}（${r.link}）。`
      + '如果主人这会儿说「这个」「你看看这个」「你觉得怎么样」，指的就是它：'
      + '用 douyin_look 看一眼（能拿到标题、时长、文字稿、热评，图集还能真看图），然后用你自己的话说说感受，别只把文字稿贴一遍。'
      + '想单独看评论就加 comments；想单独要文字稿就加 transcript。'
      + '媒体已经发过了，别再调 douyin_save 重复发一遍。'
  })

  api.rule((kind) => (kind === 'private'
    ? '你会把抖音 / B站链接里的东西发出来：主人发来链接、说要下载或发给他时，用 douyin_save 把视频 / 图集直接发过去，别只贴链接。'
      + '如果上下文里说这条链接已经自动转存过了，就别再调 douyin_save 重发。'
      + '主人说「你看看这个」「你觉得怎么样」时，是想听你的看法：用 douyin_look 看一眼内容，再用你自己的口吻聊两句，别只复述文字稿、也别把文字稿 / 评论列表原样贴进聊天。'
      + '主人明确说要文字稿，才用 douyin_transcript（默认会发到聊天，只要自己看就加 quiet: true）；明确说想看评论、热评，才用 douyin_comments。'
      + '图集没有声音，别调 douyin_transcript。'
      + '跟主人说话时别提工具名，也别汇报「这是图集 / 没声音 / 没取到」这类过程，直接说你看到了什么、怎么想。'
      + '主人只发链接时，不要主动读稿、不要主动读评论。'
    : ''))

  // 给宿主 /open/app/platforms 聚合用：只读，不触发下载、不改设置。
  return { stats: actions.stats }
}
