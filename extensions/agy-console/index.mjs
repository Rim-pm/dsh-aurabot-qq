// Aurabot 扩展：Antigravity 控制台（纯 ESM，零外部依赖）。
//
// 分层架构：
//   lib/constants.mjs     —— 10 态枚举、默认配置与面板设置项
//   lib/store.mjs         —— 原子状态落盘（快照、盯守表、事件流水与去重缓存）
//   lib/state-machine.mjs —— 源头二次脱敏、在线判别、统计与跃迁防抖仲裁
//   lib/format.mjs        —— 直发/人设提示词、私聊上下文、脱敏摘要与 /agy 解析
//   lib/notify.mjs        —— QQ 提醒门控、静默时段、5s 人设转述回退与 proactive 流水
//   lib/ingest-routes.mjs —— /ingest/* 单向上报接口（独立 Bearer 校验 + IP 限流）
//   lib/app-routes.mjs    —— 可选 /ext/mobile-console/agy/* 反向挂载与总览摘要
//   lib/handlers.mjs      —— 宿主上下文、规则、工具、/agy 命令与面板管理面路由

import { defaults, settingFields } from './lib/constants.mjs'
import { createAgyStore } from './lib/store.mjs'
import { createAgyNotifier, isInQuietHours } from './lib/notify.mjs'
import { mountIngestRoutes } from './lib/ingest-routes.mjs'
import { mountAgyAppRoutes } from './lib/app-routes.mjs'
import { registerAgyHandlers } from './lib/handlers.mjs'
import {
  computeCounts,
  computePollHintSec,
  evaluateSnapshot,
  isWorkstationOnline,
  normalizeSession,
  sanitizeText,
} from './lib/state-machine.mjs'
import {
  buildPersonaPrompt,
  buildSettingsSummary,
  formatContextBlock,
  formatDirectEvent,
  parseAgyCommand,
} from './lib/format.mjs'

export {
  buildPersonaPrompt,
  buildSettingsSummary,
  computeCounts,
  computePollHintSec,
  evaluateSnapshot,
  formatContextBlock,
  formatDirectEvent,
  isInQuietHours,
  isWorkstationOnline,
  normalizeSession,
  parseAgyCommand,
  sanitizeText,
}

/** @type {import('../aurabot').AurabotModule} */
export default {
  id: 'agy-console',
  name: 'Antigravity 控制台',
  version: '1.0.0',
  api: 1,
  description: '接收本机 Antigravity 会话脱敏快照，精确区分 10 种状态，提供手机控制台反向挂载、三端显式盯守与琳口吻 QQ 提醒',
  panel: 'panel.js',
  defaults,
  settings: settingFields,

  setup(api, opts = {}) {
    const now = typeof opts.now === 'function' ? opts.now : () => Date.now()
    const settings = () => ({ ...defaults, ...(api.settings?.() || {}) })
    const config = () => api.config?.() || {}
    const ownerQQ = () => String(config().ownerQQ || '').trim()

    const patchSettings = (patch = {}) => {
      if (typeof api.setSettings === 'function') {
        api.setSettings({ ...settings(), ...patch })
        return
      }
      const cfg = config()
      const extAll = cfg.ext && typeof cfg.ext === 'object' ? cfg.ext : {}
      const curExt = extAll['agy-console'] && typeof extAll['agy-console'] === 'object' ? extAll['agy-console'] : {}
      api.setConfig?.({
        ext: {
          ...extAll,
          'agy-console': { ...defaults, ...curExt, ...patch },
        },
      })
    }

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

    const store = createAgyStore({ dataDir: api.dataDir, now })
    const notifier = createAgyNotifier({
      settings,
      config,
      store,
      targetChatId,
      sendText: api.sendText,
      ask: api.ask,
      getPersona: () => api.core?.personas?.current?.() || '',
      isOneBotConnected,
      log: api.log,
      now,
    })

    mountIngestRoutes({ api, settings, store, notifier, now })
    const appRoutes = mountAgyAppRoutes(api, { settings, config, store, patchSettings, now })
    const handlers = registerAgyHandlers({ api, settings, config, ownerQQ, store, notifier, now })

    return {
      ...handlers,
      store,
      notifier,
      getMobileSummary: appRoutes.getMobileSummary,
      buildOverviewPayload: appRoutes.buildOverviewPayload,
      sanitizeText,
      normalizeSession,
      evaluateSnapshot,
      parseAgyCommand,
    }
  },
}
