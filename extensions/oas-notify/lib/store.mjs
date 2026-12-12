// 存储层：原子 JSON 读写、JSONL 滚动截断、黑名单与实例策略读取（零宿主 API 耦合）。

import { MAX_ACTIONS, MAX_ALERTS } from './constants.mjs'
import { appendJsonl, loadJson, num, readJsonl, saveJsonAtomic, writeTextAtomic } from './utils.mjs'

function defaultState() {
  return {
    seq: 0,
    blSeq: 0,
    actSeq: 0,
    recent: {},
    lastAlert: null,
    watch: {},
    donePending: {},
    doneSession: { active: {}, finished: {}, failed: {} },
    doneSummaryAt: 0,
    lastWatchAt: 0,
    lastSummaryDay: '',
    pendingConfirm: null,
  }
}

function normalizeState(raw) {
  const state = raw && typeof raw === 'object' ? raw : defaultState()
  if (!state.recent || typeof state.recent !== 'object') state.recent = {}
  if (!state.watch || typeof state.watch !== 'object') state.watch = {}
  if (!state.donePending || typeof state.donePending !== 'object') state.donePending = {}
  if (!state.doneSession || typeof state.doneSession !== 'object') {
    state.doneSession = { active: {}, finished: {}, failed: {} }
  }
  for (const key of ['active', 'finished', 'failed']) {
    if (!state.doneSession[key] || typeof state.doneSession[key] !== 'object') state.doneSession[key] = {}
  }
  state.doneSummaryAt = num(state.doneSummaryAt, 0)
  return state
}

function appendCappedJsonl(file, row, maxRows) {
  appendJsonl(file, row)
  const all = readJsonl(file)
  if (all.length > maxRows) {
    writeTextAtomic(file, all.slice(-maxRows).map((r) => JSON.stringify(r)).join('\n') + '\n')
  }
}

/** 创建 OAS 扩展本地存储，零宿主 API 依赖。 */
export function createOasStore({ dataDir, maxAlerts = MAX_ALERTS, maxActions = MAX_ACTIONS }) {
  const rootDir = dataDir()
  const stateFile = dataDir('state.json')
  const alertsFile = dataDir('alerts.jsonl')
  const actionsFile = dataDir('actions.jsonl')
  const blackFile = dataDir('blacklist.json')
  const policyFile = dataDir('instance-policy.json')

  const state = normalizeState(loadJson(stateFile, defaultState()))
  const black = loadJson(blackFile, { items: [] })
  if (!Array.isArray(black.items)) black.items = []

  function saveState(now = Date.now()) {
    const cutoff = now - 24 * 3600_000
    for (const [sig, rec] of Object.entries(state.recent)) {
      if (num(rec?.lastAt, 0) < cutoff) delete state.recent[sig]
    }
    return saveJsonAtomic(stateFile, state)
  }

  function saveBlack() {
    return saveJsonAtomic(blackFile, black)
  }

  function readAlerts() {
    return readJsonl(alertsFile)
  }

  function appendAlert(row) {
    appendCappedJsonl(alertsFile, row, maxAlerts)
  }

  function readActions() {
    return readJsonl(actionsFile)
  }

  function appendAction(row) {
    appendCappedJsonl(actionsFile, row, maxActions)
  }

  // 每次读盘，面板/手改文件都能立刻生效；文件不存在/解析失败 = 空策略 = 不限制。
  function readPolicyMap() {
    const p = loadJson(policyFile, { instances: {} })
    return p && typeof p.instances === 'object' && p.instances ? p.instances : {}
  }

  return {
    rootDir,
    policyFile,
    state,
    black,
    saveState,
    saveBlack,
    readAlerts,
    appendAlert,
    readActions,
    appendAction,
    readPolicyMap,
  }
}
