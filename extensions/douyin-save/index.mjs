// Aurabot 扩展：抖音 / B站链接转存（纯 Node.js ESM，零外部容器与服务依赖）。
//
// 解析走内置纯 JS 解析器：抖音走移动端分享页 _ROUTER_DATA 免签名解析；B 站走公开 Web API
// （支持多 P 与码率自适应选流）。转写软依赖内置模块 video-understand（B 站先免费字幕，其余走宿主 ASR）。

import { pickLink, platformOf, parseIdList, inGroupList, parseBlacklist, inBlacklist } from './lib/links.mjs'
import { createMediaResolver } from './lib/providers/index.mjs'
import { createHistoryStore } from './lib/history.mjs'
import {
  splitText, cutText, transcriptText, formatComments, lookResultBlocks, detectFfmpeg, formatPostMeta,
} from './lib/media.mjs'
import { createDouyinActions } from './lib/actions.mjs'
import { wantsRead, chatIntent, parseCommand, registerDouyinHandlers } from './lib/handlers.mjs'
import { parseOnebotGroupMsg } from './lib/group-guard.mjs'
import { createDraftStore } from './lib/drafts.mjs'
import { mountDouyinAppRoutes } from './lib/app-routes.mjs'

export {
  pickLink, platformOf,
  splitText, parseCommand, formatComments, transcriptText, wantsRead, chatIntent,
  cutText, lookResultBlocks, parseIdList, inGroupList, parseBlacklist, inBlacklist, detectFfmpeg, formatPostMeta, parseOnebotGroupMsg,
}

export default {
  id: 'douyin-save',
  name: '抖音 / B站链接转存',
  version: '1.0.0',
  api: 1,
  panel: 'panel.js',
  description: '零外部依赖的抖音 / B站链接转存扩展：支持视频与图集无水印转存、原声 BGM 提取、富元数据预览、热评读取、直播/主页识别与本地历史，软依赖 video-understand 提供文字稿转写。',
  defaults: {
    auto: false,
    groupAuto: false,
    groupDirectGroups: '',
    groupDefaultDirect: false,
    groupDefaultMaxPerHour: 20,
    groupMaxConcurrent: 2,
    groupDefaultNotifyOwner: true,
    groupBlacklist: '',
    videoMode: 'video',
    bgmMode: 'auto',
    maxImages: 9,
    maxMB: 200,
    ffmpeg: '',
    douyinCookie: '',
    biliCookie: '',
    readAuto: false,
    transcriptChars: 6000,
    commentCount: 10,
    quietRead: false,
    lookComments: 0,
    lookTranscript: true,
    lookImages: 3,
    draftTtlHours: 72,
    draftMaxItems: 30,
    draftMaxMB: 1024,
    draftMaxImages: 30,
    draftLedgerMaxItems: 500,
  },
  settings: [
    { key: 'auto', label: '收到链接就自动发', type: 'switch', hint: '关着时只有主人明确让她「下载发我」才会做' },
    { key: 'groupAuto', label: '群聊里 @我 下载链接', type: 'switch', hint: '开着时：同条带上链接、同人 30 分钟内刚发过链接，或引用带链接的消息，再 @她 说「下载 / 发我 / 存一下」，才把媒体发到那个群；只发链接或只 @ 都不动。默认关' },
    { key: 'groupDirectGroups', label: '纯下载群（@发链即下、其余静默）', type: 'text', hint: '群号，空格 / 逗号分隔。这些群里任何人 @她 带抖音 / B站链接（或引用带链接的消息，或发链后紧接着 @她）即直接下载发群，无需说「下载」；其余消息保持静默且不记入聊天流水（建议同时在「聊天 → 群聊」将该群设为「仅模块」以关闭戳一戳等默认互动）' },
    { key: 'groupDefaultDirect', label: '非白名单群默认纯下载（@发链即下）', type: 'switch', hint: '开启后：通过原始网关事件监听未加入白名单的群，任何人 @她 提供抖音 / B站链接即自动下载发群（不污染 AI 聊天、记忆、日记和最近 50 条历史）；黑名单内群或人始终静默。默认关' },
    { key: 'groupDefaultMaxPerHour', label: '默认群每群每小时上限', type: 'number', min: 0, max: 200, step: 1, hint: '仅约束非白名单默认群的下载次数；0 = 不限。默认 20' },
    { key: 'groupMaxConcurrent', label: '群下载同时并发上限', type: 'number', min: 1, max: 10, step: 1, hint: '所有群共享同时执行的下载/合并任务上限，超出排队，队满跳过。默认 2' },
    { key: 'groupDefaultNotifyOwner', label: '默认群首次触发时私聊提醒主人', type: 'switch', hint: '非白名单群首次触发下载或收到机器人入群事件时私聊提醒主人（附 /dy ban 快捷命令）。默认开' },
    { key: 'groupBlacklist', label: '群聊下载黑名单', type: 'text', hint: '群号或 QQ，空格 / 逗号分隔；命中的群或人不触发。默认全放行，手动往这里加才拦' },
    { key: 'videoMode', label: '视频怎么发', type: 'select', options: [{ value: 'video', label: '视频消息（发不了自动改文件）' }, { value: 'file', label: '当文件发' }] },
    { key: 'bgmMode', label: 'BGM / 原声怎么发', type: 'select', options: [{ value: 'auto', label: '短音发语音条，长音改发文件（推荐）' }, { value: 'voice', label: '优先语音条' }, { value: 'file', label: '一律当音频文件发' }] },
    { key: 'maxImages', label: '图集最多发几张', type: 'number', min: 1, max: 9, step: 1, hint: '受 QQ 单批发送上限限制，最多 9 张' },
    { key: 'maxMB', label: '视频大小上限（MB）', type: 'number', min: 1, max: 500, step: 1, hint: 'B 站解析会自动按该上限挑选合适清晰度' },
    { key: 'ffmpeg', label: 'ffmpeg 路径', type: 'text', hint: '留空自动探测宿主 / 系统 PATH；图集 webp 转 jpg、B 站音视频合并和 BGM 转码需要它' },
    { key: 'douyinCookie', label: '抖音 Cookie（可选）', type: 'password', hint: '看视频/图集免登录；仅读抖音评论区或遇风控时可选填，只存本机' },
    { key: 'biliCookie', label: 'B站 Cookie（可选）', type: 'password', hint: 'SESSDATA 等；需要高清晰度或看登录态内容时可选填，只存本机' },
    { key: 'readAuto', label: '允许她自己判断读稿 / 读评论', type: 'switch', hint: '关着（默认）时只有主人明说要转写、要看评论，或者敲 /dy 转写，她才会做；只发链接永远只发媒体' },
    { key: 'transcriptChars', label: '文字稿多少字以内直接发', type: 'number', min: 500, max: 20000, step: 500, hint: '超过就当 txt 文件发，聊天里留一段开头' },
    { key: 'commentCount', label: '读几条评论', type: 'number', min: 1, max: 30, step: 1 },
    { key: 'quietRead', label: '读稿 / 读评论时默认不刷进聊天', type: 'switch', hint: '开着时 douyin_transcript / douyin_comments 默认 quiet：内容只交给她，她自己决定怎么说；关着（默认）时照旧直接发到聊天' },
    { key: 'lookComments', label: '「你看看这个」默认顺带看几条热评', type: 'number', min: 0, max: 30, step: 1, hint: '0 = 默认不看（省时间也省 token）；她这次想多看会自己加' },
    { key: 'lookTranscript', label: '「你看看这个」默认读文字稿', type: 'switch', hint: '关掉后她默认只看标题 / 图，需要时才读稿（需启用 video-understand 或有 B 站字幕）' },
    { key: 'lookImages', label: '图集最多给她看几张', type: 'number', min: 1, max: 9, step: 1, hint: '每张都占视觉 token；默认 3 张，缩到 768px' },
    { key: 'draftTtlHours', label: '草稿箱自动保留小时数', type: 'number', min: 1, max: 720, step: 1, hint: '未固定草稿到期后转为轻元数据账本并清理大文件；默认 72 小时' },
    { key: 'draftMaxItems', label: '草稿箱活跃媒体上限条数', type: 'number', min: 5, max: 200, step: 1, hint: '超出后将最旧未固定草稿转为轻账本并释放大文件；默认 30 条' },
    { key: 'draftMaxMB', label: '草稿箱容量上限（MB）', type: 'number', min: 64, max: 10240, step: 64, hint: '软上限默认 1024 MB（1 GB）；达到 1.5 倍硬顶时拒收新草稿' },
    { key: 'draftMaxImages', label: '草稿箱单图集最多抓取张数', type: 'number', min: 1, max: 30, step: 1, hint: '仅用于手机草稿箱，QQ 发送仍受 9 张上限限制；默认 30 张' },
    { key: 'draftLedgerMaxItems', label: '草稿轻账本最多保留条数', type: 'number', min: 50, max: 5000, step: 50, hint: '媒体过期清理后仍保留链接、自定义名称、文字稿与热评；超出后淘汰最旧未固定归档条目，默认 500 条' },
  ],

  setup(api) {
    const settings = () => api.settings()
    const history = createHistoryStore({ api })
    const resolver = createMediaResolver({ settings, log: api.log })
    const actions = createDouyinActions({ api, settings, resolver, history })
    const handlers = registerDouyinHandlers({ api, settings, actions })
    const drafts = createDraftStore({ api, settings, resolver, history })
    api.onDispose?.(() => drafts.dispose())
    const appRoutes = mountDouyinAppRoutes(api, { drafts })
    return {
      ...handlers,
      drafts,
      getMobileSummary: appRoutes.getMobileSummary,
    }
  },
}
