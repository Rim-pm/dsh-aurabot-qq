// Aurabot 扩展：Muse 提醒（纯 ESM，零外部依赖）。
//
// 分层架构：
//   lib/constants.mjs  —— 默认配置、设置项与控制常量
//   lib/store.mjs      —— 本地轻量状态落盘（lastSeq、最近提醒与控制缓存）
//   lib/client.mjs     —— 回环 HTTP + SSE 客户端（强校验 loopback 防 SSRF）
//   lib/format.mjs     —— 提醒直发/人设提示词、04:00 日切上下文与 /提醒 解析
//   lib/consumer.mjs   —— SSE 消费、断线续传、兜底轮询、投递门控与 Ack
//   lib/app-routes.mjs —— 可选 /ext/mobile-console/muse-notify/* 反向挂载与总览摘要
//   lib/handlers.mjs   —— 宿主上下文、规则、工具、命令与面板路由适配

import { defaults, settingFields } from './lib/constants.mjs'
import { createNotifyStore } from './lib/store.mjs'
import { createMuseNotifyClient, parseLoopbackUrl } from './lib/client.mjs'
import { createNotifyConsumer } from './lib/consumer.mjs'
import { mountMuseAppRoutes } from './lib/app-routes.mjs'
import { registerMuseNotifyHandlers } from './lib/handlers.mjs'
import {
  buildPersonaPrompt,
  formatContextBlock,
  formatControlResult,
  formatDirectReminder,
  parseRemindCommand,
  shanghaiCycleDate,
} from './lib/format.mjs'

export {
  buildPersonaPrompt,
  formatContextBlock,
  formatControlResult,
  formatDirectReminder,
  parseLoopbackUrl,
  parseRemindCommand,
  shanghaiCycleDate,
}

/** @type {import('../aurabot').AurabotModule} */
export default {
  id: 'muse-notify',
  name: 'Muse 提醒',
  version: '1.0.0',
  api: 1,
  description: '通过本机回环 SSE 实时消费 Muse 游戏打卡与定时子任务提醒，以琳口吻私聊推送，并支持自然语言推迟、静音、完成与恢复',
  panel: 'panel.js',
  defaults,
  settings: settingFields,

  setup(api) {
    const settings = () => ({ ...defaults, ...(api.settings?.() || {}) })
    const config = () => api.config?.() || {}
    const ownerQQ = () => String(config().ownerQQ || '').trim()

    const targetChatId = () => {
      const t = String(settings().target || '').trim()
      if (/^(private|group):\S+/.test(t)) return t
      if (/^\d{5,}$/.test(t)) return `private:${t}`
      return ownerQQ() ? `private:${ownerQQ()}` : ''
    }

    const isOneBotConnected = () => {
      const ob = api.core?.onebot
      if (!ob) return true
      return ob.state === 'connected'
    }

    const store = createNotifyStore({ dataDir: api.dataDir })
    const client = createMuseNotifyClient({ settings, log: api.log })
    const consumer = createNotifyConsumer({
      settings,
      config,
      store,
      client,
      targetChatId,
      sendText: api.sendText,
      ask: api.ask,
      getPersona: () => api.core?.personas?.current?.() || '',
      isOneBotConnected,
      log: api.log,
    })

    const handlers = registerMuseNotifyHandlers({
      api,
      settings,
      ownerQQ,
      store,
      client,
      consumer,
    })

    const appRoutes = mountMuseAppRoutes(api, {
      settings,
      store,
      client,
      consumer,
    })

    return {
      ...handlers,
      client,
      store,
      consumer,
      getMobileSummary: appRoutes.getMobileSummary,
      parseLoopbackUrl,
      formatDirectReminder,
      buildPersonaPrompt,
      formatContextBlock,
      formatControlResult,
      parseRemindCommand,
    }
  },
}
