// OAS 联动扩展：接住 OAS 的通知、查只读状态、用黑名单降噪、主动观察、受控执行。
//
// 记忆边界（docs/fork/OAS-INTEGRATION.md §7）：
//   · 告警一律走 api.sendText()，只发送、不写聊天流水；
//   · 自然语言查询返回 { handled: true, noMemory: true }，宿主跳过 logIncoming()；
//   · 报错文本不进记忆库；只有控制成功后的「行为」可以按 memoryMode 写入。
//
// 数据文件（api.dataDir）：
//   alerts.jsonl    每条收到的告警（含被去重/黑名单忽略的）
//   actions.jsonl   控制审计（start/stop/restart）
//   blacklist.json  黑名单
//   state.json      去重窗口、状态快照、待确认操作、最近一条告警

import { CATALOG, defaults, MAIN_MODES, ROUTE_MODES, settingFields } from './lib/constants.mjs'
import { clean, loadJson, num, saveJson } from './lib/utils.mjs'
import { formatActions, formatAlert, formatErrors, formatStatus, helpText, parseControl, summarizeActions } from './lib/format.mjs'
import { createOasClient } from './lib/client.mjs'
import { createAlertService, decideAlert, matchBlacklist, normalizePayload } from './lib/alerts.mjs'
import { buildDoneSummary, buildWatchAlert, createWatchService, isDoneIdle } from './lib/watch.mjs'
import { createControlService } from './lib/control.mjs'
import { mountOasAppRoutes } from './lib/app-routes.mjs'

export { CATALOG } from './lib/constants.mjs'
export { decideAlert, inferKind, matchBlacklist, normalizePayload } from './lib/alerts.mjs'
export { buildDoneSummary, buildWatchAlert, isDoneIdle } from './lib/watch.mjs'
export { formatActions, formatAlert, formatErrors, formatStatus, parseControl, summarizeActions } from './lib/format.mjs'

/** @type {import('../../src/modules/aurabot').AurabotModule} */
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
    const stateFile = api.dataDir('state.json')
    const alertsFile = api.dataDir('alerts.jsonl')
    const actionsFile = api.dataDir('actions.jsonl')
    const blackFile = api.dataDir('blacklist.json')
    const state = loadJson(stateFile, { seq: 0, blSeq: 0, actSeq: 0, recent: {}, lastAlert: null, watch: {}, donePending: {}, doneSession: { active: {}, finished: {}, failed: {} }, doneSummaryAt: 0, lastWatchAt: 0, lastSummaryDay: '', pendingConfirm: null })
    const black = loadJson(blackFile, { items: [] })
    if (!Array.isArray(black.items)) black.items = []
    if (!state.recent || typeof state.recent !== 'object') state.recent = {}
    if (!state.watch || typeof state.watch !== 'object') state.watch = {}
    if (!state.donePending || typeof state.donePending !== 'object') state.donePending = {}
    if (!state.doneSession || typeof state.doneSession !== 'object') state.doneSession = { active: {}, finished: {}, failed: {} }
    for (const key of ['active', 'finished', 'failed']) {
      if (!state.doneSession[key] || typeof state.doneSession[key] !== 'object') state.doneSession[key] = {}
    }
    state.doneSummaryAt = num(state.doneSummaryAt, 0)
    const policyFile = api.dataDir('instance-policy.json')

    const settings = () => api.settings() || {}
    const ownerQQ = () => String(api.config()?.ownerQQ || '')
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

    function saveState() {
      const cutoff = Date.now() - 24 * 3600_000
      for (const [sig, rec] of Object.entries(state.recent)) {
        if (num(rec?.lastAt, 0) < cutoff) delete state.recent[sig]
      }
      saveJson(stateFile, state)
    }

    function targetChatId() {
      const t = clean(settings().target, 80)
      if (/^(private|group):/.test(t)) return t
      if (/^\d{5,}$/.test(t)) return `private:${t}`
      return ownerQQ() ? `private:${ownerQQ()}` : ''
    }

    // 通知、命令、自然语言共用一个聊天范围：配了 target 就只在那里用，留空回退主人私聊。
    // 没有 chatId 的调用（面板/内部）不受限，方便测试和调试。
    function inScope(msg) {
      const to = targetChatId()
      const chatId = String(msg?.chatId || '')
      if (!to || !chatId) return true
      return chatId === to
    }

    const { policyMap, applyInstancePolicy, fetchStatus, fetchConfigList, allowedInstance } = createOasClient({ settings, policyFile })
    const { readAlerts, handleNotify, flush, mute, unmute, muteAlert, unmuteAlert, listBlacklist } = createAlertService({
      api, settings, state, saveState, black, blackFile, alertsFile,
      mainMode, routeMode, pushOn, targetChatId, allowedInstance,
    })
    const { applyWatch, tickWatch } = createWatchService({ api, settings, state, saveState, mainMode, fetchStatus, handleNotify })
    const { readActions, controlAction, control, tickSummary, pendingConfirmOf, takeConfirm } = createControlService({
      api, settings, state, saveState, actionsFile, controlOn, fetchConfigList, policyMap,
    })

    async function handleCommand(arg, msg = {}) {
      if (!inScope(msg)) return ''
      if (!chatOn()) return ''
      // off 是「完全不处理」；paused 只停主动推送，显式命令/问答仍然回。
      if (mainMode() === 'off') return ''
      const parts = String(arg || '').trim().split(/\s+/).filter(Boolean)
      const cmd = String(parts.shift() || 'help').toLowerCase()
      const meta = { chatId: msg.chatId || '', userId: msg.userId || '' }
      if (cmd === 'status' || cmd === '状态') {
        try { return formatStatus(await fetchStatus()) } catch (error) { return `查不到 OAS 状态：${error.message}` }
      }
      if (cmd === 'errors' || cmd === '错误' || cmd === '报错') {
        const all = parts.includes('--all') || parts.includes('all')
        return formatErrors(readAlerts(), all)
      }
      if (cmd === 'actions' || cmd === '控制' || cmd === '记录') return formatActions(readActions())
      if (cmd === 'mute' || cmd === '静音') return mute(parts)
      if (cmd === 'unmute' || cmd === '取消静音') return unmute(parts)
      if (cmd === 'blacklist' || cmd === '黑名单') return listBlacklist()
      if (cmd === 'confirm' || cmd === '确认') {
        if (!controlOn()) return '控制命令已关闭。'
        const taken = takeConfirm(parts[0], meta)
        if (taken.error) return taken.error
        return control(taken.action, taken.instances, meta)
      }
      const parsed = parseControl([cmd, ...parts])
      if (parsed) {
        if (!controlOn()) return '控制命令已关闭。'
        if (settings().confirmControl === true) return pendingConfirmOf(parsed.action, parsed.instances, meta)
        return control(parsed.action, parsed.instances, meta)
      }
      return helpText()
    }

    api.command({
      name: 'oas',
      aliases: ['OAS'],
      desc: 'OAS 联动：/oas status | errors | actions | start | stop | restart | mute | blacklist',
      run: (arg, msg) => handleCommand(arg, msg),
    })

    // 主人私聊或指定群里的自然语言查询：接管但不写聊天流水（noMemory）。
    api.on('message', async (msg) => {
      if (!msg || !api.isOwner(msg.userId)) return false
      if (!inScope(msg) || !chatOn()) return false
      if (mainMode() === 'off') return false
      const text = String(msg.text || '').trim()
      if (!/\boas\b/i.test(text)) return false
      let reply = ''
      if (/(报错|错误)/i.test(text)) reply = formatErrors(readAlerts(), /全部|所有|--all/i.test(text))
      else if (/黑名单/i.test(text)) reply = listBlacklist()
      else if (/(状态|进度|怎么样|情况)/i.test(text)) {
        try { reply = formatStatus(await fetchStatus()) } catch (error) { reply = `查不到 OAS 状态：${error.message}` }
      } else {
        return false
      }
      await api.sendText(msg.chatId, reply)
      return { handled: true, noMemory: true }
    })

    // OAS custom provider 的 webhook。默认只允许本机（宿主的面板闸），同机 OAS 直接 POST 即可。
    api.route('/notify', async (req) => {
      if (!receiveOn()) return { ok: true, disabled: true, reason: 'receive' }
      let body = {}
      try { body = await api.core.http.body(req) } catch (error) {}
      try {
        return await handleNotify(body)
      } catch (error) {
        api.log.warn('OAS 通知处理失败：', error.message)
        return { ok: false, message: error.message }
      }
    })

    api.route('/status', async () => {
      try { return { ok: true, ...(await fetchStatus()) } } catch (error) { return { ok: false, message: error.message } }
    })
    api.route('/alerts', async () => ({ ok: true, items: readAlerts().slice(-50).reverse() }))
    api.route('/actions', async () => ({ ok: true, items: readActions().slice(-50).reverse() }))
    api.route('/blacklist', async () => ({ ok: true, items: black.items }))
    api.route('/unmute', async (req) => {
      const body = await api.core.http.body(req)
      return { ok: true, message: unmute([String(body?.id || 'last')]) }
    })
    api.route('/flush', async () => { await flush(); return { ok: true } })
    api.route('/test', async () => {
      const alert = normalizePayload({ title: 'OAS 测试', content: '这是一条来自 RimBot 面板的测试通知。', instance: '测试', task: 'Test', kind: 'info' })
      const r = await handleNotify(alert)
      const pushed = r.action === 'send' || r.action === 'escalate'
      const message = r.pushDisabled
        ? '主动推送已关闭，只在 alerts.jsonl 里记了一笔'
        : pushed ? '已发送测试通知' : '已记录，但当前主开关/分流没有推 QQ'
      return { ok: true, pushed, ...r, message }
    })

    api.every(30_000, () => tickWatch().catch((error) => api.log.warn('OAS 状态观察失败：', error.message)), 'OAS 状态观察')
    api.every(60_000, () => tickSummary().catch((error) => api.log.warn('OAS 每日汇总失败：', error.message)), 'OAS 每日汇总')
    api.later(15_000, () => {
      tickWatch().catch(() => {})
      tickSummary().catch(() => {})
    })

    // 控制总开关也要反映到目录，App 据此把按钮置灰。
    const catalog = () => {
      const list = structuredClone(CATALOG)
      if (!controlOn()) {
        for (const item of list) {
          item.enabled = false
          item.hint = item.hint || '面板里控制命令关着'
        }
      }
      return list
    }
    if (typeof api.openRoute === 'function') {
      mountOasAppRoutes(api, {
        settings, ownerQQ, fetchStatus, fetchConfigList, applyInstancePolicy, catalog,
        controlAction, muteAlert, unmuteAlert,
      })
    }

    return {
      normalizePayload,
      matchBlacklist,
      decideAlert,
      buildWatchAlert,
      isDoneIdle,
      buildDoneSummary,
      summarizeActions,
      parseControl,
      formatStatus,
      formatErrors,
      formatActions,
      formatAlert,
      handleNotify,
      handleCommand,
      applyWatch,
      tickWatch,
      tickSummary,
      control,
      controlAction,
      catalog,
      configList: fetchConfigList,
      applyInstancePolicy,
      muteAlert,
      unmuteAlert,
      mainMode,
      routeMode,
      flush,
      status: fetchStatus,
      alerts: readAlerts,
      actions: readActions,
      black,
      state,
    }
  },
}
