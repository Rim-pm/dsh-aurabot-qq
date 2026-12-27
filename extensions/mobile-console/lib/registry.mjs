// 扩展命名空间反转挂载注册表与休眠兜底（替代宿主侧 api.openRoute + fallback.js）。

import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const RESERVED_NAMESPACES = new Set([
  'info', 'send', 'overview', 'self', 'memory', 'memories', 'expression',
  'platforms', 'system', 'logs', 'persona', 'backup', 'stickers', 'sticker',
  'gallery', 'image', 'little-notes', 'network', 'usage', 'budget', 'models',
  'magpie',
])

const OAS_ID = 'oas-notify'
const OAS_SLOTS = [
  { subpath: '/overview', opts: {} },
  { subpath: '/status', opts: {} },
  { subpath: '/alerts', opts: {} },
  { subpath: '/stats', opts: {} },
  { subpath: '/settings', opts: { write: true, json: true, max: 20, bucket: 'oas:settings' } },
  { subpath: '/mute', opts: { write: true, json: true, max: 30, bucket: 'oas:mute' } },
  { subpath: '/unmute', opts: { write: true, json: true, max: 30, bucket: 'oas:mute' } },
  { subpath: '/control/catalog', opts: {} },
  { subpath: '/control', opts: { write: true, json: true, max: 60, bucket: 'oas:control' } },
  { subpath: '/actions', opts: {} },
]

const MUSE_ID = 'muse-notify'
const MUSE_SLOTS = [
  { subpath: '/overview', opts: { max: 60, bucket: 'muse-notify:overview' } },
  { subpath: '/reminders', opts: { max: 60, bucket: 'muse-notify:reminders' } },
  { subpath: '/control', opts: { write: true, json: true, max: 30, bucket: 'muse-notify:control' } },
]

const DOUYIN_ID = 'douyin-save'
const DOUYIN_SLOTS = [
  { subpath: '/overview', opts: { max: 60, bucket: 'douyin:overview' } },
  { subpath: '/drafts', opts: { max: 60, bucket: 'douyin:drafts' } },
  { subpath: '/drafts/detail', opts: { max: 60, bucket: 'douyin:detail' } },
  { subpath: '/drafts/create', opts: { write: true, json: true, max: 15, bucket: 'douyin:create' } },
  { subpath: '/drafts/file', opts: { binary: true, max: 120, bucket: 'douyin:file', rateMessage: '下载太频繁，请稍后再试' } },
  { subpath: '/drafts/action', opts: { write: true, json: true, max: 20, bucket: 'douyin:action' } },
  { subpath: '/drafts/delete', opts: { write: true, json: true, max: 30, bucket: 'douyin:delete' } },
  { subpath: '/drafts/prune', opts: { write: true, json: true, max: 6, bucket: 'douyin:prune' } },
]

const AGY_ID = 'agy-console'
const AGY_SLOTS = [
  { subpath: '/overview', opts: { max: 60, bucket: 'agy:overview' } },
  { subpath: '/sessions', opts: { max: 60, bucket: 'agy:sessions' } },
  { subpath: '/events', opts: { max: 60, bucket: 'agy:events' } },
  { subpath: '/watch', opts: { write: true, json: true, max: 30, bucket: 'agy:watch' } },
  { subpath: '/settings', opts: { write: true, json: true, max: 20, bucket: 'agy:settings' } },
]

export function oasOverviewDefaults(config = {}) {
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
  const num = (value, fallback) => (Number.isFinite(Number(value)) ? Number(value) : fallback)
  const settings = {
    ...switches,
    routeMode,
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

function normSubpath(subpath) {
  if (typeof subpath !== 'string') throw new Error('开放接口子路径必须是字符串')
  const norm = '/' + subpath.trim().replace(/^\/+|\/+$/g, '')
  if (norm === '/' || /\.\.|[?#\s\\]/.test(norm) || /\/(?:\.|%2e){1,2}(?:\/|$)/i.test(norm)) {
    throw new Error(`开放接口子路径不合法：${norm}`)
  }
  return norm
}

export function createNamespaceRegistry(kit, api, { dataRoot } = {}) {
  const rootDir = dataRoot || dirname(dirname(api.dataDir()))
  const activeNamespaces = new Map() // ns -> { moduleId, offs, routes }

  const moduleState = (moduleId) => {
    const config = api.config?.() || {}
    const list = api.core?.modules?.status?.() || []
    const mod = list.find((item) => item.id === moduleId)
    const enabled = config.modules?.[moduleId]?.enabled !== false && mod?.enabled !== false
    const installed = Boolean(mod) || ['index.mjs', 'index.js'].some((entry) => existsSync(join(rootDir, 'modules', moduleId, entry)))
    return { config, enabled, installed }
  }

  const oasOffResponse = (subpath) => {
    const { config, enabled, installed } = moduleState(OAS_ID)
    const reason = 'OAS 联动模块' + (!enabled ? '没加载' : installed ? '没在运行' : '没装')
    if (subpath !== '/overview') return { ok: false, moduleOff: true, message: reason }
    return {
      ok: true,
      moduleOff: true,
      reason,
      ...oasOverviewDefaults(config),
      instances: [],
      counts: {},
      seq: { latest: 0, oldest: 0, lastAlertAt: 0 },
      updatedAt: Date.now(),
    }
  }

  const museOffResponse = (subpath) => {
    const { enabled, installed } = moduleState(MUSE_ID)
    const reason = 'Muse 提醒模块' + (!enabled ? '没加载' : installed ? '没在运行' : '没装')
    if (subpath !== '/overview') return { ok: false, moduleOff: true, message: reason }
    return {
      ok: true,
      moduleOff: true,
      reason,
      online: false,
      degraded: false,
      sseConnected: false,
      lastError: '',
      cycleDate: null,
      health: null,
      controls: [],
      pendingReminders: [],
      lastReminder: null,
      updatedAt: Date.now(),
    }
  }

  const douyinOffResponse = (subpath, _req, res) => {
    const { enabled, installed } = moduleState(DOUYIN_ID)
    const reason = '抖音 / B 站转存模块' + (!enabled ? '没加载' : installed ? '没在运行' : '没装')
    if (subpath === '/drafts/file') {
      return kit.send(res, 503, { ok: false, moduleOff: true, message: reason })
    }
    if (subpath !== '/overview') return { ok: false, moduleOff: true, message: reason }
    return {
      ok: true,
      moduleOff: true,
      reason,
      capabilities: null,
      storage: null,
      todaySaved: null,
      updatedAt: Date.now(),
    }
  }

  const agyOffResponse = (subpath) => {
    const { enabled, installed } = moduleState(AGY_ID)
    const reason = 'Antigravity 控制台模块' + (!enabled ? '没加载' : installed ? '没在运行' : '没装')
    if (subpath !== '/overview') return { ok: false, moduleOff: true, message: reason }
    return {
      ok: true,
      moduleOff: true,
      reason,
      workstationOnline: false,
      lastHeartbeatAt: 0,
      counts: { running: 0, waiting: 0, chatWait: 0, attention: 0, watched: 0, idle: 0 },
      watchedSessions: [],
      recentEvents: [],
      updatedAt: Date.now(),
    }
  }

  const slottedNamespaces = new Map([
    ['oas', { slots: new Map(), defs: OAS_SLOTS, offResponse: oasOffResponse }],
    ['muse-notify', { slots: new Map(), defs: MUSE_SLOTS, offResponse: museOffResponse }],
    ['douyin', { slots: new Map(), defs: DOUYIN_SLOTS, offResponse: douyinOffResponse }],
    ['agy', { slots: new Map(), defs: AGY_SLOTS, offResponse: agyOffResponse }],
  ])

  // 预先注册精确槽位（模块路由器是精确匹配，提前占位才能在停用时返回带鉴权的 moduleOff 休眠态）。
  for (const [ns, group] of slottedNamespaces.entries()) {
    for (const slot of group.defs) {
      group.slots.set(slot.subpath, null)
      kit.open(`/${ns}${slot.subpath}`, async (req, res) => {
        const live = group.slots.get(slot.subpath)
        if (!live) return group.offResponse(slot.subpath, req, res)
        const guarded = kit.guard(live.handler, {
          ...slot.opts,
          ...(live.opts || {}),
          bucket: live.opts?.bucket || `${ns}:${slot.subpath}`,
        })
        return guarded(req, res)
      }, slot.opts?.binary ? { binary: true } : {}) // 鉴权在 kit.open 统一先过（binary 槽位透传 binary:true 以回真 401），写参数与限流由实时槽位或透传处理
    }
  }

  const unregisterNamespace = (ns) => {
    const key = String(ns || '').trim()
    const slotted = slottedNamespaces.get(key)
    if (slotted) {
      for (const subpath of slotted.slots.keys()) slotted.slots.set(subpath, null)
    }
    const entry = activeNamespaces.get(key)
    if (!entry) return false
    for (const off of entry.offs) {
      try { off() } catch {}
    }
    activeNamespaces.delete(key)
    return true
  }

  const registerNamespace = (ns, defs = [], meta = {}) => {
    const key = String(ns || '').trim()
    if (!/^[a-z0-9-]+$/.test(key)) throw new Error(`开放接口命名空间不合法：${key}`)
    if (RESERVED_NAMESPACES.has(key)) throw new Error(`开放接口命名空间已保留：${key}`)
    if (!Array.isArray(defs)) throw new Error('defs 必须是路由定义数组')

    unregisterNamespace(key)
    const moduleId = String(meta.moduleId || key)
    const offs = []

    const slotted = slottedNamespaces.get(key)
    if (slotted) {
      for (const def of defs) {
        const sub = normSubpath(def.path || def.subpath)
        if (!slotted.slots.has(sub)) {
          const off = kit.open(`/${key}${sub}`, def.handler, { ...(def.opts || {}), bucket: def.opts?.bucket || `${moduleId}:${sub}` })
          if (typeof off === 'function') offs.push(off)
        } else {
          slotted.slots.set(sub, { handler: def.handler, opts: def.opts || {} })
        }
      }
      activeNamespaces.set(key, { moduleId, offs, routes: defs.map((d) => normSubpath(d.path || d.subpath)) })
      return () => unregisterNamespace(key)
    }

    for (const def of defs) {
      const sub = normSubpath(def.path || def.subpath)
      const opts = def.opts || {}
      const off = kit.open(`/${key}${sub}`, def.handler, { ...opts, bucket: opts.bucket || `${moduleId}:${sub}` })
      if (typeof off === 'function') offs.push(off)
    }
    activeNamespaces.set(key, { moduleId, offs, routes: defs.map((d) => normSubpath(d.path || d.subpath)) })
    return () => unregisterNamespace(key)
  }

  api.on?.('module/stop', (stoppedId) => {
    for (const [ns, entry] of [...activeNamespaces.entries()]) {
      if (entry.moduleId === stoppedId) unregisterNamespace(ns)
    }
  })

  api.onDispose?.(() => {
    for (const ns of [...activeNamespaces.keys()]) unregisterNamespace(ns)
  })

  const listNamespaces = () => [...activeNamespaces.entries()].map(([ns, entry]) => ({
    namespace: ns,
    moduleId: entry.moduleId,
    routes: entry.routes.slice(),
  }))

  return { registerNamespace, unregisterNamespace, listNamespaces }
}
