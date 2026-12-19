// Aurabot 扩展：天气 · 早安（纯 ESM，零外部依赖）。
//
// 分层架构：
//   lib/format.mjs     —— 时间、穿衣/带伞策略、格式化与命令解析（纯函数）
//   lib/store.mjs      —— 原子 JSON 存储与地理编码 LRU 缓存
//   lib/providers/*    —— Open-Meteo（主）+ wttr.in（备）双源解析器
//   lib/service.mjs    —— 多城缓存、并发去重、冷却、旧缓存降级与隐私地名
//   lib/scheduler.mjs  —— 早安随机窗口、防打扰与突变天气提醒
//   lib/handlers.mjs   —— 宿主上下文、规则、工具、命令与面板路由适配

import { createWeatherStore } from './lib/store.mjs'
import { createWeatherResolver } from './lib/providers/index.mjs'
import { createWeatherService } from './lib/service.mjs'
import { createScheduler } from './lib/scheduler.mjs'
import { registerWeatherHandlers } from './lib/handlers.mjs'
import { formatPlain, dayOf, umbrella, outfit, parseCommandArgs } from './lib/format.mjs'

export { formatPlain, dayOf, umbrella, outfit, parseCommandArgs }

/** @type {import('../aurabot').AurabotModule} */
export default {
  id: 'weather',
  name: '天气 · 早安',
  version: '1.2.0',
  api: 1,
  description: '主人说早就顺口报天气、提醒带伞和穿衣；主人没开口，早上也会主动问候一次；支持 7 天预报、中央气象台官方预警、国内实况校准与空气质量提醒',
  panel: 'panel.js',
  defaults: {
    city: '合肥',
    district: '蜀山区',
    umbrella: 40,
    morningOn: true,
    morningFrom: '07:00',
    morningTo: '08:30',
    weekendLater: true,
    skipIfChatted: true,
    alertOn: true,
    cnLiveOn: true,
  },
  settings: [
    { key: 'city', label: '城市', type: 'text', placeholder: '合肥', hint: '填你所在的城市（天气按城市查），改完下一轮就生效' },
    { key: 'district', label: '区 / 街道（只用于显示）', type: 'text', placeholder: '蜀山区', hint: '比如 蜀山区；天气是市级的，这里只影响她怎么称呼你那儿，留空就只显示城市' },
    { key: 'umbrella', label: '带伞提醒阈值（%）', type: 'number', min: 0, max: 100, step: 5, hint: '降雨概率到这个数就提醒带伞，默认 40' },
    { key: 'morningOn', label: '我没说话时也主动问候', type: 'switch', hint: '早上到点你还没开口，她主动发一条早安（带天气）' },
    { key: 'morningFrom', label: '最早几点', type: 'text', placeholder: '07:00', hint: '格式 07:00；每天会在最早和最晚之间随机挑一分钟' },
    { key: 'morningTo', label: '最晚几点', type: 'text', placeholder: '08:30' },
    { key: 'weekendLater', label: '周末晚一点（+1.5 小时）', type: 'switch' },
    { key: 'skipIfChatted', label: '你已经说过话就不打扰', type: 'switch', hint: '你早上先说了「早」，她就不再补一条主动问候' },
    { key: 'alertOn', label: '突变天气提醒', type: 'switch', hint: '临近降雨或明天明显降温（≥6℃）/ 恶劣天气时，每天最多主动提醒一次' },
    { key: 'cnLiveOn', label: '国内官方预警与实况校准', type: 'switch', hint: '开启后为国内城市叠加中央气象台实时预警、地面站实况与空气质量（免 Key，异常自动回退）' },
  ],

  setup(api) {
    const settings = () => api.settings()
    const store = createWeatherStore({ dataDir: api.dataDir })
    const resolver = createWeatherResolver({ store, settings, log: api.log })
    const service = createWeatherService({ settings, store, resolver, log: api.log })
    const scheduler = createScheduler({
      settings,
      config: () => api.config(),
      store,
      service,
      pushToSession: (chat, content, tag, opts) => api.core.hub.pushToSession(chat, content, tag, opts),
      ask: (opts) => api.ask(opts),
      getPersona: () => api.core?.personas?.current?.() || '',
      isMuted: (chatId) => Boolean(api.core?.mutes?.muted?.(chatId)),
      getLastOwnerChatAt: () => api.core?.hub?.lastOwnerChatAt || 0,
      log: api.log,
    })
    return registerWeatherHandlers({ api, service, scheduler })
  },
}
