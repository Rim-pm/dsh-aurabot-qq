import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'

const APP_SUBPATH = /^\/aurabot\/api\/open\/app\/([a-z0-9-]+)(\/.+)$/
const OAS_ID = 'oas-notify'

// 即使没安装 OAS，也要保留旧版休眠概览的字段、脱敏规则和设置版本号。
function oasOverviewDefaults(config) {
  const ext = config.ext?.[OAS_ID] || {}
  const mode = ['paused', 'off'].includes(ext.mainMode) ? ext.mainMode : 'on'
  const routeMode = ['app', 'both', 'split'].includes(ext.routeMode) ? ext.routeMode : 'qq'
  const switches = {
    receiveEnabled: ext.receiveEnabled !== false,
    pushEnabled: ext.pushEnabled !== false,
    chatEnabled: ext.chatEnabled !== false,
    controlEnabled: ext.controlEnabled !== false,
  }
  const rawTarget = String(ext.target || '').trim()
  let target
  if (rawTarget.startsWith('group:')) {
    const suffix = rawTarget.slice(6).slice(-4)
    target = { kind: 'group', label: suffix ? `群 ${suffix}` : '群' }
  } else if (rawTarget.startsWith('private:') || /^\d{5,}$/.test(rawTarget)) {
    target = { kind: 'private', label: '私聊' }
  } else if (!rawTarget && config.ownerQQ) {
    target = { kind: 'private', label: '主人私聊' }
  }
  const num = (value, fallback) => Number.isFinite(Number(value)) ? Number(value) : fallback
  const settings = {
    ...switches, routeMode,
    notifyMode: String(ext.mode || 'direct'),
    target,
    dedupeSec: num(ext.dedupeSec, 120),
    quiet: { from: String(ext.quietFrom || ''), to: String(ext.quietTo || '') },
    watchSec: num(ext.watchSec, 60),
    confirmControl: ext.confirmControl === true,
  }
  const state = { mainMode: mode, routeMode, ...switches }
  const rev = 'sha1:' + createHash('sha1').update(JSON.stringify(state)).digest('hex').slice(0, 16)
  return { mode, settings, rev }
}

export function createOpenAppFallback({ kit, getConfig, mods, dataDir }) {
  function handleFallback(path, req) {
    const match = APP_SUBPATH.exec(path)
    if (!match || mods.routeAccess(path) === 'open') return undefined
    if (!kit.authorized(req)) return kit.unauthorizedBody()

    const [, ns, rest] = match
    const config = getConfig()
    const id = ns === 'oas' ? OAS_ID : ns
    const list = mods.status()
    const mod = list.find((item) => item.id === id) || (ns !== 'oas' && list.find((item) => (
      item.openNamespace === ns || item.routes?.some((route) => route.startsWith(`/open/app/${ns}/`))
    )))
    const name = ns === 'oas' ? 'OAS 联动模块' : `${mod?.name || ns} 模块`
    const enabled = config.modules?.[mod?.id || id]?.enabled !== false && mod?.enabled !== false
    if (enabled && mod?.running) return { ok: false, message: '开放接口不存在' }
    const installed = Boolean(mod) || (ns === 'oas' && ['index.mjs', 'index.js']
      .some((entry) => existsSync(dataDir('modules', id, entry))))
    const reason = name + (!enabled ? '没加载' : installed ? '没在运行' : '没装')
    if (rest !== '/overview') return { ok: false, moduleOff: true, message: reason }
    return {
      ok: true, moduleOff: true, reason,
      ...(ns === 'oas' ? oasOverviewDefaults(config) : {}),
      instances: [], counts: {}, seq: { latest: 0, oldest: 0, lastAlertAt: 0 }, updatedAt: Date.now(),
    }
  }

  return { handleFallback }
}
