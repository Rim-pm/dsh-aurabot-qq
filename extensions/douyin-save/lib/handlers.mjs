// 抖音转存扩展的路由、工具、命令、消息监听与上下文/规则装配。

import { pickLink, parseIdList, inGroupList, parseBlacklist, inBlacklist } from './links.mjs'
import { parseOnebotGroupMsg, createGroupGuard } from './group-guard.mjs'
import { LOOK_IMAGES, lookResultBlocks } from './media.mjs'
import { DEDUPE_MS, RESEND_RE } from './actions.mjs'

/** 群里 @ 它说这些词，才算「要把刚才那条链接下载发出来」；只发链接 / 只 @ 都不算。 */
const GROUP_DOWNLOAD_RE = /下载|下一下|发我|发给我|存一下|存下来|转存|保存|取下来|取一下|来一份|要一份|帮我下/i

const MODE_WORDS = [
  { mode: 'bans', re: /^(bans|黑名单)(?=$|[\s:：])/i },
  { mode: 'unban', re: /^(unban|取消拉黑|解封)(?=$|[\s:：])/i },
  { mode: 'ban', re: /^(ban|拉黑|屏蔽)(?=$|[\s:：])/i },
  { mode: 'bgm', re: /^(bgm|音乐|原声|音频|伴奏)/i },
  { mode: 'comments', re: /^(评论|热评|留言)/ },
  { mode: 'transcript', re: /^(转写|转文字|文字稿|文字|字幕|总结|摘要|概括)/ },
]

/**
 * 这句话是不是在要文字稿 / 评论 / BGM（不要求开头就是动词，正常说话也算）。
 * 「收到链接就自动发」开着时靠它让路：主人说要转写 / 提取 BGM，就不能被自动转存吞掉。
 */
export function wantsRead(text) {
  return /转写|转文字|文字稿|字幕|讲了什么|讲了啥|说了什么|说啥|总结|摘要|概括|评论|热评|留言|bgm|原声|背景音乐|提取音频|配乐/i.test(String(text || ''))
}

/**
 * 这句话是不是在跟主人聊那条视频（而不是单纯要文件）。
 * 抖音分享文案里自带「看看【…】」，所以不能拿裸「看看」当信号，得是「你看看」「看看这个」这种。
 */
export function chatIntent(text) {
  return /你看看|看看这个|看看那条|看下这个|看一下这个|你觉得|你怎么看|怎么样|好看吗|什么感觉|有意思吗|评价一下|说说这个|聊聊/.test(String(text || ''))
}

/** 解析 /dy 的参数：默认是转存，开头有「bgm / 音乐 / 转写 / 评论」这类词就换成对应的活。 */
export function parseCommand(arg) {
  const raw = String(arg || '').trim()
  if (!raw) return { mode: 'save', text: '' }
  for (const { mode, re } of MODE_WORDS) {
    const m = raw.match(re)
    if (!m) continue
    return { mode, text: raw.slice(m[0].length).replace(/^[:：\s]+/, '') }
  }
  return { mode: 'save', text: raw }
}

/** 从 OneBot get_msg 响应中提取首个抖音 / B站链接（兼容文本段、JSON 分享卡片、XML 与 raw_message）。 */
export function extractLinkFromOnebotMsg(payload) {
  const msgObj = payload?.data && typeof payload.data === 'object' ? payload.data : payload
  if (!msgObj || typeof msgObj !== 'object') return ''
  const texts = []
  const push = (v) => {
    const s = String(v || '').trim()
    if (s) texts.push(s)
  }

  if (Array.isArray(msgObj.message)) {
    for (const seg of msgObj.message) {
      if (!seg || typeof seg !== 'object') continue
      const d = seg.data || {}
      if (seg.type === 'text') push(d.text)
      else if (seg.type === 'json') {
        const jsonVal = typeof seg.data === 'string' ? seg.data : d.data
        const raw = typeof jsonVal === 'string' ? jsonVal : JSON.stringify(jsonVal || '')
        try {
          const j = typeof jsonVal === 'string' ? JSON.parse(jsonVal) : jsonVal
          const meta = j?.meta || {}
          const card = meta.detail_1 || meta.news || meta.music || Object.values(meta)[0] || {}
          push(card.qqdocurl)
          push(card.jumpUrl)
          push(card.url)
          push(card.desc)
          push(card.title)
        } catch {}
        push(raw.replace(/\\\//g, '/'))
      } else if (seg.type === 'xml') {
        const xmlVal = typeof seg.data === 'string' ? seg.data : d.data
        push(String(xmlVal || '').replace(/\\\//g, '/'))
      }
    }
  } else if (typeof msgObj.message === 'string') {
    push(msgObj.message)
  }
  if (typeof msgObj.raw_message === 'string') push(msgObj.raw_message)

  for (const t of texts) {
    const link = pickLink(t)
    if (link) return link
  }
  return ''
}

async function quotedGroupLink(api, msg) {
  const id = String(msg?.replyId || '').trim()
  if (!id) return ''
  const callOnebot = typeof api?.onebot === 'function'
    ? api.onebot
    : api?.core?.onebot?.call?.bind(api.core.onebot)
  if (typeof callOnebot !== 'function') return ''
  try {
    const res = await callOnebot('get_msg', { message_id: Number(id) || id }, { timeoutMs: 5000, retries: 0 })
    return extractLinkFromOnebotMsg(res)
  } catch (error) {
    api.log?.debug?.('读取引用消息失败：', error.message)
    return ''
  }
}

/** 挂载面板接口、工具、命令、消息与上下文钩子。 */
export function registerDouyinHandlers({ api, settings, actions }) {
  /** 面板自检：解析器、ffmpeg、video-understand、可选 Cookie 与今日计数。 */
  api.route('/status', async () => actions.status())

  /** 面板「试看」：只读，不发 QQ、不改配置。 */
  api.route('/look', async (req) => {
    const body = await api.core.http.body(req)
    const text = String(body.url || body.text || '')
    if (!pickLink(text)) return { ok: false, message: '这段话里没有抖音 / B站链接' }
    try {
      return await actions.preview(text, {
        comments: body.comments === undefined ? 0 : body.comments,
        transcript: body.transcript === undefined ? true : body.transcript === true,
        images: body.images === undefined ? settings().lookImages : body.images,
      })
    } catch (error) {
      return { ok: false, message: error.message }
    }
  })

  /** 面板最近历史列表（最多 50 条）。 */
  api.route('/history', async () => ({ ok: true, items: actions.historyList(50) }))

  /** 面板一键重发（按历史 id 或链接）。 */
  api.route('/resend', async (req) => {
    const body = await api.core.http.body(req)
    return await actions.resend(body.id || body.url, body.chatId)
  })

  api.tool(({ chat, level }) => {
    if (chat.kind === 'system' || level !== 'full') return []
    const s = settings()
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
        description: '把主人发来的抖音或 B站链接里的视频 / 图集取下来，直接发到这个聊天（如果是直播间或作者主页，会返回友好状态或简介）。主人发链接并说「下载」「发我」「存一下」时用；刚自动转存过同一条链接时不用再调，会直接告诉你不重复发。',
        properties: { url: urlProp },
        required: ['url'],
        execute: async ({ url }) => actions.alreadySent(chat, url) || actions.save(chat, url),
      }),
      api.defineTool({
        name: 'douyin_bgm',
        description: '从主人发来的抖音或 B站链接中提取原声 / 背景音乐（BGM），优先发成语音条，超长或不支持时发音频文件。主人明确说要「提取 BGM」「原声」「配乐」「音频」时使用。',
        properties: { url: urlProp },
        required: ['url'],
        execute: async ({ url }) => actions.bgm(chat, url),
      }),
      api.defineTool({
        name: 'douyin_transcript',
        description: `把主人发来的抖音或 B站链接里的视频转成文字（B 站先拉免费字幕，其余通过内置视频理解模块转写）。默认${quietOn ? '不发聊天、只把文字稿交给你自己看' : '把文字稿直接发到这个聊天'}；quiet 反过来时按 quiet 说的做。图集没有声音，别调这个。` + readHint,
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
        description: '看一条抖音 / B站链接里的东西：一次拿到标题、作者、统计、标签、时长、文字稿和热评，图集还能真看图。全程不往聊天里发任何东西，内容只交给你自己看。主人说「你看看这个」「你觉得怎么样」「这条讲了什么」时优先用这个，看完用自己的话跟他聊，别把内容原样贴出来。',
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

  const guard = createGroupGuard({ api, settings })

  api.command({
    name: 'dy',
    aliases: ['抖音'],
    desc: '抖音 / B站链接 → 视频 / 图集；支持「/dy bgm|转写|评论 <链接>」「/dy ban|unban <群号或QQ>」「/dy bans」',
    run: async (arg, msg) => {
      try {
        const { mode, text } = parseCommand(arg)
        if (mode === 'bans') {
          const list = parseBlacklist(settings().groupBlacklist)
          return list.length ? `群聊下载黑名单（${list.length} 个）：${list.join(' ')}` : '群聊下载黑名单现在是空的'
        }
        if (mode === 'ban' || mode === 'unban') {
          const ids = parseIdList(text).filter((id) => /^\d{5,12}$/.test(id))
          if (!ids.length) return `请提供 5～12 位数字群号或 QQ，例如：/dy ${mode} 123456789`
          const cur = parseBlacklist(settings().groupBlacklist)
          const next = mode === 'ban'
            ? [...new Set([...cur, ...ids])]
            : cur.filter((id) => !ids.includes(id))
          await api.saveSettings?.({ groupBlacklist: next.join(' ') })
          return mode === 'ban'
            ? `已加入下载黑名单：${ids.join(' ')}（当前共 ${next.length} 个）`
            : `已移出下载黑名单：${ids.join(' ')}（当前共 ${next.length} 个）`
        }
        const r = mode === 'bgm' ? await actions.bgm(msg, text)
          : mode === 'transcript' ? await actions.transcript(msg, text)
            : mode === 'comments' ? await actions.comments(msg, text)
              : await actions.save(msg, text)
        return r.message
      } catch (error) {
        return '没成：' + error.message
      }
    },
  })

  api.on('message', async (msg) => {
    if (!msg) return false
    const s = settings()

    if (msg.kind === 'group') {
      const isDirectGroup = inGroupList(parseIdList(s.groupDirectGroups), msg)
      if (!isDirectGroup && !s.groupAuto) return false
      const silent = { handled: true, noMemory: true }
      if (inBlacklist(parseBlacklist(s.groupBlacklist), msg)) return isDirectGroup ? silent : false
      const here = pickLink(msg.text)
      if (here) actions.rememberGroupLink(msg, here)
      if (!msg.mentioned) return isDirectGroup ? silent : false
      const hasKeyword = GROUP_DOWNLOAD_RE.test(String(msg.text || ''))
      if (!isDirectGroup && !hasKeyword) return false
      let link = here
      let fromRecent = false
      if (!link && msg.replyId) link = await quotedGroupLink(api, msg)
      if (!link && (!isDirectGroup || hasKeyword || !String(msg.text || '').trim())) {
        link = actions.groupLinkOf(msg)
        fromRecent = Boolean(link)
      }
      if (!link) return isDirectGroup ? silent : false
      try {
        const res = await guard.runWithSlot(async () => await actions.save(msg, link))
        if (res?.skipped) return isDirectGroup ? silent : true
        if (res.ok) {
          if (isDirectGroup && (fromRecent || here)) actions.clearGroupLink?.(msg)
          api.log.info('群链接已转存：' + res.message)
        } else {
          api.log.info('群链接没转成：' + res.message)
          await api.sendText(msg.chatId, `这个链接没转成：${res.message}`).catch(() => {})
        }
      } catch (error) {
        api.log.warn('群链接自动转存失败：', error.message)
        return isDirectGroup ? silent : false
      }
      return isDirectGroup ? silent : true
    }

    if (!s.auto) return false
    if (msg.chatId !== 'private:' + String(api.config().ownerQQ || '')) return false
    const link = pickLink(msg.text)
    if (!link) return false
    if (wantsRead(msg.text)) return false
    const talk = chatIntent(msg.text)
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

  api.on('onebot', async (ev) => {
    try {
      const s = settings()
      if (s.groupDefaultDirect !== true) return
      const cfg = api.config?.() || {}
      if (cfg.enabled === false || cfg.debug === true) return
      const selfId = String(ev?.self_id || cfg.botQQ || '').trim()
      const allowedGroups = new Set((cfg.allow?.groups || []).map(String))
      const blacklist = parseBlacklist(s.groupBlacklist)

      if (ev?.post_type === 'notice' && ev?.notice_type === 'group_increase' && selfId && String(ev.user_id || '') === selfId) {
        const gid = String(ev.group_id || '').trim()
        if (!gid || allowedGroups.has(gid) || inBlacklist(blacklist, { groupId: gid, userId: '' })) return
        await guard.notifyOwnerDefaultGroup({ groupId: gid, reason: 'join' })
        return
      }

      const msg = parseOnebotGroupMsg(ev, selfId)
      if (!msg || allowedGroups.has(msg.groupId)) return
      if (api.core?.mutes?.muted?.(msg.chatId)) return
      if (inBlacklist(blacklist, msg)) return

      const here = pickLink(msg.text)
      if (here) actions.rememberGroupLink(msg, here)
      if (!msg.mentioned) return

      const hasKeyword = GROUP_DOWNLOAD_RE.test(String(msg.text || ''))
      let link = here
      let fromRecent = false
      if (!link && msg.replyId) link = await quotedGroupLink(api, msg)
      if (!link && (hasKeyword || !String(msg.text || '').trim())) {
        link = actions.groupLinkOf(msg)
        fromRecent = Boolean(link)
      }
      if (!link) return

      const gate = guard.allowDefaultGroup(msg.groupId, link, msg.text)
      if (!gate.ok) {
        api.log.info(`默认群 ${msg.groupId} 跳过转存（${gate.reason === 'dedupe' ? '60 秒内同链去重' : '达到每小时上限'}）`)
        return
      }

      void guard.notifyOwnerDefaultGroup({ groupId: msg.groupId, reason: 'trigger' })

      const res = await guard.runWithSlot(async () => await actions.save(msg, link, { recordHistory: false }))
      if (res?.skipped) return
      if (res.ok) {
        if (fromRecent || here) actions.clearGroupLink?.(msg)
        api.log.info(`默认群 ${msg.groupId} 链接已转存：` + res.message)
      } else {
        api.log.info(`默认群 ${msg.groupId} 链接没转成：` + res.message)
        await api.sendText(msg.chatId, `这个链接没转成：${res.message}`).catch(() => {})
      }
    } catch (error) {
      api.log.warn('默认群原始事件处理失败：', error.message)
    }
  })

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
      + '想单独看评论就加 comments；想单独要文字稿就加 transcript；要提取背景音乐就用 douyin_bgm。'
      + '媒体已经发过了，别再调 douyin_save 重复发一遍。'
  })

  api.rule((kind) => (kind === 'private'
    ? '你会把抖音 / B站链接里的东西发出来：主人发来链接、说要下载或发给他时，用 douyin_save 把视频 / 图集直接发过去，别只贴链接。'
      + '如果上下文里说这条链接已经自动转存过了，就别再调 douyin_save 重发。'
      + '主人明确要提取原声、配乐或 BGM 时，用 douyin_bgm。'
      + '主人说「你看看这个」「你觉得怎么样」时，是想听你的看法：用 douyin_look 看一眼内容，再用你自己的口吻聊两句，别只复述文字稿、也别把文字稿 / 评论列表原样贴进聊天。'
      + '主人明确说要文字稿，才用 douyin_transcript（默认会发到聊天，只要自己看就加 quiet: true）；明确说想看评论、热评，才用 douyin_comments。'
      + '图集没有声音，别调 douyin_transcript。'
      + '跟主人说话时别提工具名，也别汇报「这是图集 / 没声音 / 没取到」这类过程，直接说你看到了什么、怎么想。'
      + '主人只发链接时，不要主动读稿、不要主动读评论。'
    : ''))

  return { stats: actions.stats }
}
