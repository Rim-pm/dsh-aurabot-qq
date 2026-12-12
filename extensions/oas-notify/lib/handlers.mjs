// 宿主适配层：把 OAS 领域服务挂载到 Aurabot 命令、消息钩子、面板路由、定时任务与可选 App 开放路由。

import { CATALOG } from './constants.mjs'
import { decideAlert, matchBlacklist, normalizePayload } from './alerts.mjs'
import { buildDoneSummary, buildWatchAlert, isDoneIdle } from './watch.mjs'
import {
  formatActions, formatAlert, formatErrors, formatStatus, helpText, parseControl, summarizeActions,
} from './format.mjs'
import { mountOasAppRoutes } from './app-routes.mjs'

/** 挂载所有宿主能力并返回模块导出。 */
export function registerOasHandlers({
  api, settings, ownerQQ, receiveOn, chatOn, controlOn, mainMode, routeMode, inScope,
  store, client, alerts, watch, control,
}) {
  async function readBody(req) {
    if (typeof api.core?.http?.body === 'function') {
      try { return (await api.core.http.body(req)) || {} } catch {}
    }
    return req?.body && typeof req.body === 'object' ? req.body : {}
  }

  function isOwner(userId) {
    if (typeof api.isOwner === 'function') return Boolean(api.isOwner(userId))
    const owner = ownerQQ()
    return Boolean(owner) && String(userId || '') === owner
  }

  async function handleCommand(arg, msg = {}) {
    if (!inScope(msg)) return ''
    if (!chatOn()) return ''
    // off 是「完全不处理」；paused 只停主动推送，显式命令/问答仍然回。
    if (mainMode() === 'off') return ''
    const parts = String(arg || '').trim().split(/\s+/).filter(Boolean)
    const cmd = String(parts.shift() || 'help').toLowerCase()
    const meta = { chatId: msg.chatId || '', userId: msg.userId || '' }
    if (cmd === 'status' || cmd === '状态') {
      try { return formatStatus(await client.fetchStatus()) } catch (error) { return `查不到 OAS 状态：${error.message}` }
    }
    if (cmd === 'errors' || cmd === '错误' || cmd === '报错') {
      const all = parts.includes('--all') || parts.includes('all')
      return formatErrors(alerts.readAlerts(), all)
    }
    if (cmd === 'actions' || cmd === '控制' || cmd === '记录') return formatActions(control.readActions())
    if (cmd === 'mute' || cmd === '静音') return alerts.mute(parts)
    if (cmd === 'unmute' || cmd === '取消静音') return alerts.unmute(parts)
    if (cmd === 'blacklist' || cmd === '黑名单') return alerts.listBlacklist()
    if (cmd === 'confirm' || cmd === '确认') {
      if (!controlOn()) return '控制命令已关闭。'
      const taken = control.takeConfirm(parts[0], meta)
      if (taken.error) return taken.error
      return control.control(taken.action, taken.instances, meta)
    }
    const parsed = parseControl([cmd, ...parts])
    if (parsed) {
      if (!controlOn()) return '控制命令已关闭。'
      if (settings().confirmControl === true) return control.pendingConfirmOf(parsed.action, parsed.instances, meta)
      return control.control(parsed.action, parsed.instances, meta)
    }
    return helpText()
  }

  api.command({
    name: 'oas',
    aliases: ['OAS'],
    desc: 'OAS 联动：/oas status | errors | actions | start | stop | restart | mute | blacklist',
    run: (arg, msg) => handleCommand(arg, msg),
  })

  // 主人私聊或指定群里的自然语言查询：接管并返回 noMemory 标记（原版宿主作为真值同样接管）。
  api.on('message', async (msg) => {
    if (!msg || !isOwner(msg.userId)) return false
    if (!inScope(msg) || !chatOn()) return false
    if (mainMode() === 'off') return false
    const text = String(msg.text || '').trim()
    if (!/\boas\b/i.test(text)) return false
    let reply = ''
    if (/(报错|错误)/i.test(text)) reply = formatErrors(alerts.readAlerts(), /全部|所有|--all/i.test(text))
    else if (/黑名单/i.test(text)) reply = alerts.listBlacklist()
    else if (/(状态|进度|怎么样|情况)/i.test(text)) {
      try { reply = formatStatus(await client.fetchStatus()) } catch (error) { reply = `查不到 OAS 状态：${error.message}` }
    } else {
      return false
    }
    await api.sendText(msg.chatId, reply)
    return { handled: true, noMemory: true }
  })

  // OAS custom provider 的 webhook。默认只允许本机（宿主的面板闸），同机 OAS 直接 POST 即可。
  api.route('/notify', async (req) => {
    if (!receiveOn()) return { ok: true, disabled: true, reason: 'receive' }
    const body = await readBody(req)
    try {
      return await alerts.handleNotify(body)
    } catch (error) {
      api.log?.warn?.('OAS 通知处理失败：', error.message)
      return { ok: false, message: error.message }
    }
  })

  api.route('/status', async () => {
    try { return { ok: true, ...(await client.fetchStatus()) } } catch (error) { return { ok: false, message: error.message } }
  })
  api.route('/alerts', async () => ({ ok: true, items: alerts.readAlerts().slice(-50).reverse() }))
  api.route('/actions', async () => ({ ok: true, items: control.readActions().slice(-50).reverse() }))
  api.route('/blacklist', async () => ({ ok: true, items: store.black.items }))
  api.route('/unmute', async (req) => {
    const body = await readBody(req)
    return { ok: true, message: alerts.unmute([String(body?.id || 'last')]) }
  })
  api.route('/flush', async () => { await alerts.flush(); return { ok: true } })
  api.route('/test', async () => {
    const alert = normalizePayload({ title: 'OAS 测试', content: '这是一条来自 Aurabot 面板的测试通知。', instance: '测试', task: 'Test', kind: 'info' })
    const r = await alerts.handleNotify(alert)
    const pushed = r.action === 'send' || r.action === 'escalate'
    const message = r.pushDisabled
      ? '主动推送已关闭，只在 alerts.jsonl 里记了一笔'
      : pushed ? '已发送测试通知' : '已记录，但当前主开关/分流没有推 QQ'
    return { ok: true, pushed, ...r, message }
  })

  api.every(30_000, () => watch.tickWatch().catch((error) => api.log?.warn?.('OAS 状态观察失败：', error.message)), 'OAS 状态观察')
  api.every(60_000, () => control.tickSummary().catch((error) => api.log?.warn?.('OAS 每日汇总失败：', error.message)), 'OAS 每日汇总')
  api.later(15_000, () => {
    watch.tickWatch().catch(() => {})
    control.tickSummary().catch(() => {})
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
      dataDir: store.rootDir,
      settings,
      ownerQQ,
      fetchStatus: client.fetchStatus,
      fetchConfigList: client.fetchConfigList,
      applyInstancePolicy: client.applyInstancePolicy,
      catalog,
      controlAction: control.controlAction,
      muteAlert: alerts.muteAlert,
      unmuteAlert: alerts.unmuteAlert,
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
    handleNotify: alerts.handleNotify,
    handleCommand,
    applyWatch: watch.applyWatch,
    tickWatch: watch.tickWatch,
    tickSummary: control.tickSummary,
    control: control.control,
    controlAction: control.controlAction,
    catalog,
    configList: client.fetchConfigList,
    applyInstancePolicy: client.applyInstancePolicy,
    muteAlert: alerts.muteAlert,
    unmuteAlert: alerts.unmuteAlert,
    mainMode,
    routeMode,
    flush: alerts.flush,
    status: client.fetchStatus,
    alerts: alerts.readAlerts,
    actions: control.readActions,
    black: store.black,
    state: store.state,
  }
}
