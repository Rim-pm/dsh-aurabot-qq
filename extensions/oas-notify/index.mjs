// Aurabot 扩展：OAS 联动（纯 ESM，零外部依赖）。
//
// 分层架构：
//   lib/constants.mjs   —— 常量、控制目录、默认配置与面板设置项
//   lib/utils.mjs       —— 纯工具函数与原子文件写入
//   lib/format.mjs      —— 状态、告警、控制审计格式化与命令解析（纯函数）
//   lib/store.mjs       —— 原子 JSON 落盘、JSONL 滚动截断、黑名单与实例策略读取
//   lib/client.mjs      —— OAS HTTP 只读客户端、deploy.yaml 探测与实例策略过滤
//   lib/alerts.mjs      —— 载荷归一化、去重/升级、黑名单与推送分流
//   lib/watch.mjs       —— 状态变化主动告警、指数退避与收工聚合提醒
//   lib/control.mjs     —— oasc/oas 受控执行、二次确认与行为记忆汇总
//   lib/app-data.mjs    —— 手机 App 视图数据归一化、游标分页与 runs.csv 统计
//   lib/app-routes.mjs  —— 可选 /open/app/oas/* 开放路由挂载（无 openRoute 时优雅跳过）
//   lib/handlers.mjs    —— 宿主命令、消息钩子、面板路由与定时器适配
//
// 记忆边界：
//   · 告警一律走 sendText()，只发送、不写聊天流水；
//   · 自然语言查询返回 { handled: true, noMemory: true }（支持该标记的宿主跳过 logIncoming）；
//   · 报错文本不进记忆库；只有控制成功后的「行为」可以按 memoryMode 写入。

import { defaults, MAIN_MODES, ROUTE_MODES, settingFields } from './lib/constants.mjs'
import { clean } from './lib/utils.mjs'
import { createOasStore } from './lib/store.mjs'
import { createOasClient } from './lib/client.mjs'
import { createAlertService } from './lib/alerts.mjs'
import { createWatchService } from './lib/watch.mjs'
import { createControlService } from './lib/control.mjs'
import { registerOasHandlers } from './lib/handlers.mjs'

export { CATALOG } from './lib/constants.mjs'
export { decideAlert, inferKind, matchBlacklist, normalizePayload } from './lib/alerts.mjs'
export { buildDoneSummary, buildWatchAlert, isDoneIdle } from './lib/watch.mjs'
export { formatActions, formatAlert, formatErrors, formatStatus, parseControl, summarizeActions } from './lib/format.mjs'

/** @type {import('../aurabot').AurabotModule} */
export default {
  id: 'oas-notify',
  openNamespace: 'oas',
  name: 'OAS 联动',
  version: '0.2.0',
  api: 1,
  description: '接收 OAS 通知、查询实例状态、用黑名单降噪、主动观察状态、受控启停；告警不进聊天流水和记忆',
  panel: 'panel.js',
  defaults,
  settings: settingFields,

  setup(api) {
    const settings = () => api.settings() || {}
    const ownerQQ = () => String(api.config?.()?.ownerQQ || '')
    const receiveOn = () => settings().receiveEnabled !== false
    const pushOn = () => settings().pushEnabled !== false
    const chatOn = () => settings().chatEnabled !== false
    const controlOn = () => settings().controlEnabled !== false
    // 三态主开关（App 叫 mode，扩展里存 mainMode，避免和通知口吻的 mode 撞名）。
    const mainMode = () => {
      const m = String(settings().mainMode || 'on')
      return MAIN_MODES.has(m) ? m : 'on'
    }
    const routeMode = () => {
      const r = String(settings().routeMode || 'qq')
      return ROUTE_MODES.has(r) ? r : 'qq'
    }
    const targetChatId = () => {
      const t = clean(settings().target, 80)
      if (/^(private|group):/.test(t)) return t
      if (/^\d{5,}$/.test(t)) return `private:${t}`
      return ownerQQ() ? `private:${ownerQQ()}` : ''
    }
    // 通知、命令、自然语言共用一个聊天范围：配了 target 就只在那里用，留空回退主人私聊。
    // 没有 chatId 的调用（面板/内部）不受限，方便测试和调试。
    const inScope = (msg) => {
      const to = targetChatId()
      const chatId = String(msg?.chatId || '')
      if (!to || !chatId) return true
      return chatId === to
    }

    const store = createOasStore({ dataDir: api.dataDir })
    const client = createOasClient({
      settings,
      readPolicyMap: store.readPolicyMap,
      policyFile: store.policyFile,
    })
    const alerts = createAlertService({
      settings,
      store,
      mainMode,
      routeMode,
      pushOn,
      targetChatId,
      allowedInstance: client.allowedInstance,
      sendText: api.sendText,
      ask: api.ask,
      getPersona: () => api.core?.personas?.current?.() || '',
      scheduleLater: typeof api.later === 'function' ? api.later : undefined,
      log: api.log,
    })
    const watch = createWatchService({
      settings,
      store,
      mainMode,
      fetchStatus: client.fetchStatus,
      handleNotify: alerts.handleNotify,
      log: api.log,
    })
    const control = createControlService({
      settings,
      store,
      controlOn,
      fetchConfigList: client.fetchConfigList,
      readPolicyMap: store.readPolicyMap,
      spawnFn: api.spawn,
      addMemoryEvent: (event) => {
        const memory = api.use?.('memory')
        if (!memory?.addEvent) return false
        return memory.addEvent(event)
      },
      log: api.log,
    })

    return registerOasHandlers({
      api,
      settings,
      ownerQQ,
      receiveOn,
      chatOn,
      controlOn,
      mainMode,
      routeMode,
      inScope,
      store,
      client,
      alerts,
      watch,
      control,
    })
  },
}
