// 本地轻量状态持久化：记录 lastSeq、最近投递的提醒快照与活跃控制状态。

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const MAX_RECENT_DELIVERED = 30

function defaultState() {
  return {
    lastSeq: 0,
    lastReminder: null,
    activeControls: [],
    recentDelivered: [],
  }
}

export function createNotifyStore({ dataDir }) {
  const dirOf = () => (typeof dataDir === 'function' ? dataDir() : String(dataDir || ''))
  const stateFile = () => join(dirOf(), 'state.json')

  let state = defaultState()

  function load() {
    const file = stateFile()
    if (!file || !existsSync(file)) {
      state = defaultState()
      return state
    }
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'))
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        state = {
          lastSeq: Number.isInteger(parsed.lastSeq) && parsed.lastSeq >= 0 ? parsed.lastSeq : 0,
          lastReminder: parsed.lastReminder && typeof parsed.lastReminder === 'object' ? parsed.lastReminder : null,
          activeControls: Array.isArray(parsed.activeControls) ? parsed.activeControls : [],
          recentDelivered: Array.isArray(parsed.recentDelivered) ? parsed.recentDelivered.slice(0, MAX_RECENT_DELIVERED) : [],
        }
      }
    } catch {
      state = defaultState()
    }
    return state
  }

  function save() {
    const dir = dirOf()
    if (!dir) return
    mkdirSync(dir, { recursive: true })
    const dest = stateFile()
    const tmp = `${dest}.${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', 'utf8')
    renameSync(tmp, dest)
  }

  function setLastSeq(seq) {
    const n = Number(seq)
    if (Number.isInteger(n) && n > state.lastSeq) {
      state.lastSeq = n
      save()
    }
  }

  function recordDelivered(reminder, meta = {}) {
    if (!reminder || typeof reminder !== 'object') return null
    const seq = Number(reminder.seq)
    if (Number.isInteger(seq) && seq > state.lastSeq) {
      state.lastSeq = seq
    }
    const entry = {
      reminderId: String(reminder.reminderId || ''),
      seq: Number.isInteger(seq) ? seq : 0,
      trigger: String(reminder.trigger || 'muse_notify'),
      scope: String(reminder.scope || ''),
      cycleDate: String(reminder.cycleDate || ''),
      type: String(reminder.type || ''),
      title: String(reminder.title || ''),
      body: String(reminder.body || ''),
      priority: String(reminder.priority || 'normal'),
      data: reminder.data && typeof reminder.data === 'object' ? reminder.data : {},
      url: reminder.url || null,
      snoozeCount: Number(reminder.snoozeCount) || 0,
      expiresAt: reminder.expiresAt || null,
      deliveredAt: meta.deliveredAt || new Date().toISOString(),
      sentText: String(meta.sentText || ''),
      style: String(meta.style || 'direct'),
      messageId: meta.messageId ?? null,
      queued: Boolean(meta.queued),
    }
    state.lastReminder = entry
    state.recentDelivered = [
      entry,
      ...state.recentDelivered.filter((x) => x.reminderId !== entry.reminderId),
    ].slice(0, MAX_RECENT_DELIVERED)
    save()
    return entry
  }

  function setControls(list) {
    state.activeControls = Array.isArray(list) ? list.filter((c) => c && typeof c === 'object') : []
    save()
    return state.activeControls
  }

  function upsertControl(ctrl) {
    if (!ctrl || typeof ctrl !== 'object') return state.activeControls
    const scope = String(ctrl.scope || '')
    const cycleDate = String(ctrl.cycleDate || '')
    if (!scope || !cycleDate) return state.activeControls
    const rest = state.activeControls.filter((c) => !(c.scope === scope && c.cycleDate === cycleDate))
    if (ctrl.status && ctrl.status !== 'idle') {
      rest.unshift(ctrl)
    }
    state.activeControls = rest
    save()
    return state.activeControls
  }

  function getState() {
    return state
  }

  load()

  return {
    load,
    save,
    setLastSeq,
    recordDelivered,
    setControls,
    upsertControl,
    getState,
  }
}
