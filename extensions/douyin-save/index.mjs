// Aurabot 用户扩展：抖音 / B站链接 → 视频 / 图集，直接发回 QQ；主人要的时候还能读文字稿、读评论。
//
// 解析走本机的 DouYinDownload（dtk）MCP：http://127.0.0.1:8000/mcp/
// 它只负责「这个链接是什么、媒体地址在哪」；下载和发到 QQ 都在插件这边做，
// 因为 MCP 把文件存在服务端磁盘上，不会自己传过来。
//
// 转写和评论反过来：文字本来就是服务端算的（download_media → transcribe_video，
// list_comments），插件只把结果整理成聊天里能看的样子。
// 默认只发媒体；读稿 / 读评论要主人明说，或者敲 /dy 转写、/dy 评论。
// 支持抖音（含 v.douyin.com 短链）和 B站（含 b23.tv 短链）；TikTok 还没接。

import {
  pickLink, platformOf, parseBlacklist, inBlacklist,
  serviceBase, serviceUp, apiKeyOf, parseMcpResponse, mcpCall, settleTask,
  createDtkService,
} from './lib/dtk-client.mjs'
import {
  splitText, cutText, transcriptText, formatComments, lookResultBlocks,
} from './lib/media.mjs'
import { createDouyinActions } from './lib/actions.mjs'
import { wantsRead, chatIntent, parseCommand, registerDouyinHandlers } from './lib/handlers.mjs'

export {
  pickLink, platformOf, apiKeyOf, parseMcpResponse, mcpCall, settleTask,
  splitText, parseCommand, formatComments, transcriptText, wantsRead, chatIntent,
  serviceBase, serviceUp, cutText, lookResultBlocks, parseBlacklist, inBlacklist,
}

export default {
  id: 'douyin-save',
  name: '抖音 / B站链接转存',
  version: '0.7.0',
  api: 1,
  panel: 'panel.js',
  description: '主人发来抖音 / B站链接时，把视频 / 图集取下来直接发回 QQ；明确要的时候还能读文字稿、读评论。下载服务按需启动、空闲自动关闭（走本机 DouYinDownload 的 MCP）',
  defaults: {
    mcpUrl: 'http://127.0.0.1:8000/mcp/',
    apiKey: '',
    accountFile: '',
    auto: false,
    groupAuto: false,
    groupBlacklist: '',
    videoMode: 'video',
    maxImages: 9,
    maxMB: 200,
    ffmpeg: 'ffmpeg',
    readAuto: false,
    transcriptChars: 6000,
    commentCount: 10,
    quietRead: false,
    lookComments: 0,
    lookTranscript: true,
    lookImages: 3,
    autoStart: true,
    idleMinutes: 30,
  },
  settings: [
    { key: 'mcpUrl', label: 'MCP 地址', type: 'text', hint: 'DouYinDownload 的 MCP 接入点，末尾斜杠要保留', placeholder: 'http://127.0.0.1:8000/mcp/' },
    { key: 'apiKey', label: 'API Key', type: 'password', hint: '留空 = 从下面的账号文件里读' },
    { key: 'accountFile', label: '账号文件', type: 'text', hint: '留空 = 自动用 dtk 项目目录里的 console-account.txt' },
    { key: 'auto', label: '收到链接就自动发', type: 'switch', hint: '关着时只有主人明确让她「下载发我」才会做' },
    { key: 'groupAuto', label: '群聊里 @我 下载链接', type: 'switch', hint: '开着时：群里先有人发了链接，再由同一个人 @她 说「下载 / 发我 / 存一下」，才把媒体发到那个群；只发链接或只 @ 都不动。默认关' },
    { key: 'groupBlacklist', label: '群聊下载黑名单', type: 'text', hint: '群号或 QQ，空格 / 逗号分隔；命中的群或人不触发。默认全放行，手动往这里加才拦' },
    { key: 'videoMode', label: '视频怎么发', type: 'select', options: [{ value: 'video', label: '视频消息（发不了自动改文件）' }, { value: 'file', label: '当文件发' }] },
    { key: 'maxImages', label: '图集最多发几张', type: 'number', min: 1, max: 30, step: 1 },
    { key: 'maxMB', label: '视频大小上限（MB）', type: 'number', min: 1, max: 500, step: 1 },
    { key: 'ffmpeg', label: 'ffmpeg 路径', type: 'text', hint: '留空用 PATH 里的；图集的 webp 靠它转 jpg' },
    { key: 'readAuto', label: '允许她自己判断读稿 / 读评论', type: 'switch', hint: '关着（默认）时只有主人明说要转写、要看评论，或者敲 /dy 转写，她才会做；只发链接永远只发媒体' },
    { key: 'transcriptChars', label: '文字稿多少字以内直接发', type: 'number', min: 500, max: 20000, step: 500, hint: '超过就当 txt 文件发，聊天里留一段开头' },
    { key: 'commentCount', label: '读几条评论', type: 'number', min: 1, max: 30, step: 1 },
    { key: 'quietRead', label: '读稿 / 读评论时默认不刷进聊天', type: 'switch', hint: '开着时 douyin_transcript / douyin_comments 默认 quiet：内容只交给她，她自己决定怎么说；关着（默认）时照旧直接发到聊天。她每次调用时仍可以自己覆盖' },
    { key: 'lookComments', label: '「你看看这个」默认顺带看几条热评', type: 'number', min: 0, max: 30, step: 1, hint: '0 = 默认不看（省时间也省 token）；她这次想多看会自己加' },
    { key: 'lookTranscript', label: '「你看看这个」默认读文字稿', type: 'switch', hint: '关掉后她默认只看标题 / 图，需要时才读稿（视频转写要几十秒）' },
    { key: 'lookImages', label: '图集最多给她看几张', type: 'number', min: 1, max: 9, step: 1, hint: '每张都占视觉 token；默认 3 张，缩到 768px' },
    { key: 'autoStart', label: '服务没开就自动启动', type: 'switch', hint: '关掉后服务没运行时会直接告诉你「先跑 dtk start」' },
    { key: 'idleMinutes', label: '空闲多久自动关闭服务', type: 'number', min: 0, max: 1440, step: 5, hint: '分钟；0 = 一直开着。关掉能省下 WSL 那 2~3 GB，下次用会自己再起来' },
  ],

  setup(api) {
    const settings = () => api.settings()
    const dtk = createDtkService({ settings, log: api.log })
    const actions = createDouyinActions({ api, settings, dtk })
    return registerDouyinHandlers({ api, settings, dtk, actions })
  },
}
