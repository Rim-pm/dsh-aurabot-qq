// Aurabot 扩展：B 站观察者（bili-gzr v2.0.0）。
// 彻底解耦：零宿主内部库引用、零 fork 私有依赖、独立 api.settings() 与 api.dataDir()（带首次启动只读无损迁移）。
// 只看只记：支持推荐流/搜索、字幕/弹幕/热评/抽帧理解、档位判定、日报与月归档、UP 主动态订阅与 AI 过滤；
// 账号对外仅保留点赞（worth）与收藏（worth→夹A / ok→夹B）两种私有写入。

import { readFileSync } from 'node:fs'
import { createBili } from './lib/duty.mjs'
import { createSubs } from './lib/dynamics.mjs'
import { migrateLegacy } from './lib/migrate.mjs'
import { readJson, splitBiliCookie } from './lib/util.mjs'
import { probeCanSee } from './lib/vision.mjs'

export const DEFAULTS = {
  enabled: false,
  subsOnly: false,
  autoBrowse: true,
  offpeak: false,
  sessdata: '',
  biliJct: '',
  intervalHours: 4,
  maxRunsPerDay: 3,
  perRun: 3,
  keywords: '',
  minViews: 5000,
  maxAgeDays: 60,
  shareToOwner: true,
  like: true,
  maxLikesPerDay: 5,
  maxFavsPerDay: 10,
  favWorthFolderId: 0,
  favOkFolderId: 0,
  dailyDigest: true,
  dailyDigestHour: 21,
  transcribe: false,
  vision: false,
  visionFrames: 6,
  browseModel: { provider: '', model: '' },
  ffmpegPath: '',
  shotChance: 0.35,
  shotLibrary: 300,
  subIntervalMin: 15,
  subGapSec: 6,
  subMaxPerPoll: 3,
  subForwardImages: true,
  subDigest: true,
  aiFilter: false,
  aiFilterPrompt: '',
  aiFilterModel: { provider: '', model: '' },
  aiFilterMinLevel: 2,
  aiFilterVision: false,
  aiFilterMaxChars: 3600,
  aiFilterTimeoutSec: 120,
  aiFilterLink: 'long',
}

export default {
  id: 'bili-gzr',
  name: 'B站观察者',
  version: '2.0.0',
  api: 1,
  panel: 'panel.js',
  description: '彻底解耦的 B 站观察者扩展：只看只记，支持推荐流/搜索、字幕/弹幕/热评/抽帧理解、档位判定、日报与月归档、UP 主动态订阅与 AI 过滤；账号仅保留点赞与收藏两种私有写入。（原版 Aurabot 安装前请先关闭内置 bili 模块）',
  defaults: DEFAULTS,
  settings: [
    { key: 'enabled', label: '启用 B 站观察者', type: 'switch', hint: '总开关。原版 Aurabot 用户请先在「已安装」页关闭内置 bili 模块，避免双实例冲突' },
    { key: 'subsOnly', label: '只要订阅，关闭刷视频', type: 'switch', hint: '开着就不刷视频、不点赞收藏、不发截图，只定时查 UP 主动态' },
    { key: 'sessdata', label: 'SESSDATA（可选）', type: 'password', hint: '浏览器 Cookie 中的 SESSDATA；也可直接粘贴整串 Cookie。只存本机' },
    { key: 'biliJct', label: 'bili_jct（可选）', type: 'password', hint: '用于点赞和收藏校验；不填也能看视频和订阅动态' },
    { key: 'autoBrowse', label: '定时自己去刷', type: 'switch', hint: '在清醒时段按间隔自动刷推荐流或关键词；接管模式可统一压制该键' },
    { key: 'offpeak', label: '仅在谷时定时刷', type: 'switch', hint: '北京时间工作日 09:00–12:00、14:00–18:00 峰时跳过定时刷' },
    { key: 'intervalHours', label: '多久刷一轮（小时）', type: 'number', min: 1, max: 24, step: 1 },
    { key: 'maxRunsPerDay', label: '每天最多刷几轮', type: 'number', min: 0, max: 12, step: 1 },
    { key: 'perRun', label: '一轮看几个视频', type: 'number', min: 1, max: 6, step: 1 },
    { key: 'keywords', label: '额外想看的方向', type: 'textarea', placeholder: '白米饭 做法\n猫咪\n游戏解说', hint: '留空 = 刷账号推荐流；填了才按关键词搜（每行一个或逗号分隔）' },
    { key: 'minViews', label: '播放量门槛', type: 'number', min: 0, step: 500, hint: '只对搜索 / 热门生效，推荐流不过滤' },
    { key: 'maxAgeDays', label: '只看最近几天（0 = 不限）', type: 'number', min: 0, step: 1, hint: '只对搜索 / 热门生效' },
    { key: 'shareToOwner', label: '值得看的私聊分享给你', type: 'switch' },
    { key: 'like', label: '顺手点赞（只给值得看）', type: 'switch' },
    { key: 'maxLikesPerDay', label: '每天最多点赞', type: 'number', min: 0, max: 50, step: 1 },
    { key: 'maxFavsPerDay', label: '每天最多收藏', type: 'number', min: 0, max: 100, step: 1 },
    { key: 'dailyDigest', label: '每天推一条日报摘要', type: 'switch' },
    { key: 'dailyDigestHour', label: '日报推送时间（小时 0–23）', type: 'number', min: 0, max: 23, step: 1 },
    { key: 'transcribe', label: '无字幕时尝试语音转写', type: 'switch', hint: '优先软依赖 video-understand，其次尝试宿主本地 ASR' },
    { key: 'vision', label: '抽帧看画面', type: 'switch', hint: '需要 ffmpeg + 能看图的模型；抽到的帧会存进截图库' },
    { key: 'visionFrames', label: '每个视频抽几帧', type: 'number', min: 1, max: 12, step: 1 },
    { key: 'shotChance', label: '刷完顺手发截图概率（0–1）', type: 'number', min: 0, max: 1, step: 0.05 },
    { key: 'shotLibrary', label: '截图库最多存几张', type: 'number', min: 20, max: 2000, step: 10 },
    { key: 'ffmpegPath', label: 'ffmpeg 路径（可选）', type: 'text', placeholder: '留空自动探测宿主 / PATH' },
    { key: 'subIntervalMin', label: '订阅轮询间隔（分钟）', type: 'number', min: 5, max: 120, step: 5 },
    { key: 'subGapSec', label: '号与号之间歇几秒', type: 'number', min: 0, max: 60, step: 1 },
    { key: 'subMaxPerPoll', label: '单号每次最多推几条', type: 'number', min: 1, max: 10, step: 1 },
    { key: 'subForwardImages', label: '图文动态连图一起发', type: 'switch' },
    { key: 'aiFilter', label: '订阅先让 AI 看一眼再推', type: 'switch', hint: '关着就是原样转发，不花 token' },
    { key: 'aiFilterMinLevel', label: '推送重要度门槛（1–3）', type: 'number', min: 1, max: 3, step: 1 },
    { key: 'aiFilterVision', label: '纯图动态也看图', type: 'switch' },
    { key: 'aiFilterTimeoutSec', label: '判定超时（秒）', type: 'number', min: 30, max: 600, step: 10 },
    {
      key: 'aiFilterLink',
      label: '摘要末尾带原动态链接',
      type: 'select',
      options: [
        { value: 'long', label: '仅长公告 / 专栏（推荐）' },
        { value: 'always', label: '每条都附链接' },
        { value: 'never', label: '不附链接' },
      ],
    },
    { key: 'subDigest', label: '一轮多条合成一条 digest', type: 'switch', hint: '一轮有多条短动态时合成一条；长公告 / 专栏始终独立成条' },
    { key: 'aiFilterPrompt', label: '全局判定提示词', type: 'textarea', placeholder: '额外要求（可空）' },
  ],

  setup(api) {
    const settings = () => api.settings()

    // 首次启动一次性无损迁移老 cfg.bili 与根数据文件
    migrateLegacy({
      dataDir: api.dataDir,
      getConfig: api.config,
      getSettings: settings,
      saveSettings: api.saveSettings,
      defaults: DEFAULTS,
      log: api.log,
    })

    // 平滑升级旧布尔 aiFilterLink 与旧默认 800 字上限
    {
      const cur = settings() || {}
      const upgradePatch = {}
      if (typeof cur.aiFilterLink === 'boolean') upgradePatch.aiFilterLink = cur.aiFilterLink ? 'always' : 'long'
      if (cur.aiFilterMaxChars === 800) upgradePatch.aiFilterMaxChars = 3600
      if (Object.keys(upgradePatch).length && typeof api.saveSettings === 'function') {
        api.saveSettings(upgradePatch)
      }
    }

    const getCookie = () => {
      const s = settings()
      const dev = readJson(api.dataDir('device.json'), () => ({}))
      return splitBiliCookie({
        sessdata: s.sessdata,
        biliJct: s.biliJct,
        buvid3: dev.buvid3,
        buvid4: dev.buvid4,
        dedeUserId: dev.dedeUserId,
      }).cookie
    }

    const listModels = () => api.core?.listModels?.()
    const hostFfmpeg = () => api.core?.media?.ffmpegPath?.() || ''
    const getFeedChatId = () => api.core?.hub?.feedChatId?.() || ''
    const isOwnerTurn = (level, sessionId) => {
      const check = api.core?.hub?.turnSendersAllOwner
      if (typeof check === 'function') return Boolean(check(sessionId))
      return level === 'full'
    }

    api.on('model', (_sel, chat) => {
      if (!chat || (chat.chatId !== 'system:bili' && chat.chatId !== 'system:ext-bili-gzr')) return undefined
      const m = settings().browseModel || {}
      const provider = String(m.provider || '').trim()
      const model = String(m.model || '').trim()
      return provider && model ? { provider, model } : undefined
    })

    const bili = createBili({
      dataDir: api.dataDir,
      getSettings: settings,
      getConfig: api.config,
      getCookie,
      sendText: (chatId, text) => api.sendText(chatId, text),
      sendImage: (chatId, src) => api.sendImage(chatId, src),
      getFeedChatId,
      thinkFn: (prompt, opts) => api.think(prompt, opts),
      runSystemTurn: api.core?.hub?.runSystemTurn ? (...a) => api.core.hub.runSystemTurn(...a) : null,
      systemCooldown: api.core?.hub?.systemSessionCooldown ? (id) => api.core.hub.systemSessionCooldown(id) : null,
      ask: (opts) => api.ask(opts),
      listModels,
      hostFfmpeg,
      getVideoUnderstand: () => api.use?.('video-understand') || null,
      local: api.core?.local,
      memory: api.lazy?.('memory'),
      log: api.log,
    })
    api.every(60_000, () => bili.tick(), '刷B站')

    const subs = createSubs({
      dataDir: api.dataDir,
      getSettings: settings,
      getConfig: api.config,
      getCookie,
      sendText: (chatId, text) => api.sendText(chatId, text),
      sendImage: (chatId, src) => api.sendImage(chatId, src),
      sendSegments: (chatId, segs, note) => api.sendSegments(chatId, segs, note),
      getFeedChatId,
      memory: api.lazy?.('memory'),
      log: api.log,
      ask: (opts) => api.ask(opts),
      canSee: (target) => probeCanSee({ listModels, config: api.config?.(), target }),
    })
    api.every(60_000, () => subs.tick(), '订阅B站动态')

    api.rule(() => {
      const c = settings()
      if (!c?.enabled) return []
      return [c.subsOnly
        ? '- 你在帮主人盯着几个 B 站 UP 主的动态（订阅）：它们一发新动态就会推给主人。别人发来 B 站链接时你没有看视频的本事，别答应。'
        : '- 你会刷 B 站：别人发来 B 站链接、BV 号或分享卡片时，可以用 bili_watch 先看看再聊；你自己刷过、看过的视频也记得。']
    })

    const str = (description) => ({ type: 'string', description })
    api.tool(({ chat, level, sessionId }) => {
      const c = settings()
      if (!c?.enabled || chat.kind === 'system') return []
      const tools = []
      if (!c.subsOnly) {
        tools.push(
          api.defineTool({
            name: 'bili_watch',
            description: '打开一个 B 站视频看看：读标题、简介、字幕、热评和弹幕，看完再跟大家聊。别人发来 B 站链接、BV 号或分享卡片时用。link 填链接或 BV 号。',
            properties: { link: str('B 站链接、b23.tv 短链或 BV 号') },
            required: ['link'],
            execute: async ({ link }) => bili.watch(String(link || '')),
          }),
        )
      }
      tools.push(
        api.defineTool({
          name: 'bili_subscribe',
          description: '订阅一个 B 站 UP 主的动态（比如游戏官方号）：它一发新动态，你就私聊告诉主人。who 可以是 UID、space.bilibili.com/123456 主页链接、一条动态的链接（会反查作者），或者 UP 主的名字；filters 可选，想过滤掉的内容类型：forward 转发 / lottery 抽奖 / video 视频 / article 专栏 / draw 图文 / live 直播 / live_end 下播，别的词当正则过滤正文。',
          properties: { who: str('UP 主 UID、主页链接、动态链接，或者 UP 主的名字'), filters: str('可选：想过滤掉的类型，空格隔开') },
          required: ['who'],
          execute: async ({ who, filters }) => {
            if (!isOwnerTurn(level, sessionId)) return { ok: false, message: '只有主人能改订阅' }
            return subs.subscribe(String(who || ''), String(filters || '').split(/[\s,，]+/).filter(Boolean))
          },
        }),
        api.defineTool({
          name: 'bili_unsubscribe',
          description: '取消订阅某个 B 站 UP 主的动态。who 填 UID、名字或主页链接。',
          properties: { who: str('UP 主 UID、名字或主页链接') },
          required: ['who'],
          execute: async ({ who }) => {
            if (!isOwnerTurn(level, sessionId)) return { ok: false, message: '只有主人能改订阅' }
            return subs.unsubscribe(String(who || ''))
          },
        }),
        api.defineTool({
          name: 'bili_subs',
          description: '看看现在订阅了哪些 B 站 UP 主，以及最近一次查询有没有失败。',
          properties: {},
          required: [],
          execute: async () => {
            const items = subs.list()
            if (!items.length) return { ok: true, list: [], message: '还没订阅任何 UP 主' }
            const ai = settings().aiFilter
            return {
              ok: true,
              list: items,
              message: `订阅了 ${items.length} 个：` + items.map((x) => `${x.name || x.mid}${ai && x.mode !== 'raw' ? '（AI 过滤）' : ''}${x.fails ? '（最近失败 ' + x.fails + ' 次）' : ''}`).join('、'),
            }
          },
        }),
      )
      if (!c.subsOnly) {
        tools.push(
          api.defineTool({
            name: 'qq_send_shot',
            description: '把你在 B 站视频里截到的画面发到当前聊天。主人说「发张截图」「给我看看你刷到的」「刚才那个视频长啥样」这类话时用。query 填视频标题里的词或想看的内容，不填就挑最近的一张。',
            properties: { query: str('可选：视频标题关键词，或想看的内容') },
            required: [],
            execute: async ({ query }) => {
              if (!isOwnerTurn(level, sessionId)) return { ok: false, message: '截图只给主人看' }
              return bili.sendShot({ chatId: chat.chatId, query: String(query || '') })
            },
          }),
          api.defineTool({
            name: 'qq_list_shots',
            description: '看看你手上还有哪些 B 站截图（来自哪个视频、第几秒）。挑截图之前可以先看一眼。',
            properties: { query: str('可选，按视频标题筛选') },
            required: [],
            execute: async ({ query }) => {
              if (!isOwnerTurn(level, sessionId)) return { ok: false, message: '截图只给主人看' }
              return bili.listShots(String(query || ''))
            },
          }),
        )
      }
      return tools
    })

    const readBody = async (req) => {
      if (api.core?.http?.body) return api.core.http.body(req)
      return req?.body || {}
    }
    const readQuery = (req) => {
      if (api.core?.http?.query) return api.core.http.query(req) || {}
      return req?.query || {}
    }

    api.route('/models', async () => {
      try {
        const list = typeof listModels === 'function' ? await listModels() : []
        return { ok: true, list: Array.isArray(list) ? list : [] }
      } catch (error) {
        return { ok: false, message: error.message, list: [] }
      }
    })
    api.route('/bili/state', async () => ({
      ok: true,
      ...bili.state(),
      account: await bili.account(),
      builtinBiliRunning: Boolean(api.has?.('bili')),
      videoUnderstand: Boolean(api.use?.('video-understand')),
    }))
    api.route('/bili/subs', async () => ({ ok: true, items: subs.list(), judged: subs.judged(), ...subs.state() }))
    api.route('/bili/sub/add', async (req) => {
      const b = await readBody(req)
      return subs.subscribe(String(b.who || b.mid || ''), b.filters)
    })
    api.route('/bili/sub/update', async (req) => {
      const b = await readBody(req)
      return subs.update(String(b.mid || ''), { prompt: b.prompt, mode: b.mode, minLevel: b.minLevel, examples: b.examples })
    })
    api.route('/bili/sub/del', async (req) => {
      const b = await readBody(req)
      return subs.unsubscribe(String(b.mid || b.who || ''))
    })
    api.route('/bili/subs/check', async () => subs.poll({ force: true }))
    api.route('/bili/account', async () => bili.account(true))
    api.route('/bili/run', async () => bili.run({ force: true }))
    api.route('/bili/seen', async (req) => {
      const q = readQuery(req)
      return bili.seenList({ tier: q.tier, offset: q.offset, limit: q.limit })
    })
    api.route('/bili/report', async (req) => {
      const q = readQuery(req)
      return bili.reportOf(q.date)
    })
    api.route('/bili/fav/folders', async () => bili.favFolders())
    api.route('/bili/shots', async (req) => {
      const q = readQuery(req)
      return bili.libraryShots({ offset: q.offset, limit: q.limit })
    })
    api.route('/bili/shot/image', async (req, res) => {
      const q = readQuery(req)
      const p = bili.shotFileOf(q.file)
      if (!p) return api.core.http.send(res, 404, '')
      return api.core.http.send(res, 200, readFileSync(p), 'image/jpeg')
    })
    api.route('/bili/shot/delete', async (req) => bili.deleteShot(String((await readBody(req)).file || '')))

    return { ...bili, subs }
  },
}
