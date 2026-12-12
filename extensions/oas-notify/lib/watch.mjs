import { DONE_CONFIRM_MS, DONE_FUTURE_MS, DONE_MAX_AGE_MS, DONE_RECENT_ERROR_MS, STATE_LABEL } from './constants.mjs'
import { clean, dayKey, num } from './utils.mjs'

/** 状态变化 → 主动告警。第一次看到实例（prev 为空）不报；恢复默认报 info。 */
export function buildWatchAlert(name, prev, next, now = Date.now(), { recover = true } = {}) {
  if (!prev || !next) return null
  const wasRunning = prev.state === 'running'
  const isDown = next.state === 'warning' || next.state === 'inactive'
  if (wasRunning && isDown) {
    const task = next.runningTask || prev.runningTask || ''
    return {
      title: `${name} ${STATE_LABEL[next.state] || next.state}`,
      content: `${name} 从运行中变成${STATE_LABEL[next.state] || next.state}${task ? '（任务 ' + task + '）' : ''}。`,
      instance: name,
      task,
      kind: next.state === 'warning' ? 'error' : 'fatal',
      eventId: `oas-watch-${name}-${next.state}-${next.startedAt || now}`,
      at: now,
    }
  }
  if (recover && (prev.state === 'warning' || prev.state === 'inactive') && next.state === 'running') {
    return {
      title: `${name} 恢复了`,
      content: `${name} 已经恢复了，正在运行${next.runningTask ? '（任务 ' + next.runningTask + '）' : ''}。`,
      instance: name,
      task: next.runningTask || '',
      kind: 'info',
      eventId: `oas-watch-${name}-recover-${next.startedAt || now}`,
      at: now,
    }
  }
  return null
}

/** OAS 的 nextRun 是 `YYYY-MM-DD HH:MM[:SS]` 本地时间，按本地时区解析。 */
export function parseRunAt(value) {
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/.exec(String(value || '').trim())
  if (!m) return null
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6] || 0))
  return Number.isNaN(d.getTime()) ? null : d.getTime()
}

/** 当前是否处于收工状态：没有任务在跑、没有到期任务、下次执行明显在将来。 */
export function isDoneIdle(next, now = Date.now(), { futureMs = DONE_FUTURE_MS } = {}) {
  if (!next || typeof next !== 'object') return false
  if (next.state !== 'running' && next.state !== 'inactive') return false
  if (clean(next.runningTask, 80)) return false
  if (next.pending != null && num(next.pending, 0) > 0) return false
  if (num(next.lastErrorAt, 0) && now - num(next.lastErrorAt, 0) < DONE_RECENT_ERROR_MS) return false
  // pending 已经为空，nextRun 可能是旧的（OAS 在 inactive 时会取 pending[0]），
  // 所以取 nextRun / waiting 里更晚的那个来判断真正的下次执行。
  const times = [parseRunAt(next.nextRun), parseRunAt(next.waitingNext)].filter((x) => x != null)
  if (times.length) return Math.max(...times) > now + futureMs
  // 没有下次执行时间：只有确认过调度为空才算收工；缺 schedule 时宁可不报。
  return next.pending === 0
}

/** 今天晚些时候还有排期（waiting 里的 next_run 是今天且尚未到点）。 */
export function scheduledLaterToday(value, now = Date.now()) {
  const at = parseRunAt(value)
  return at != null && at > now && dayKey(at) === dayKey(now)
}

/** 本轮所有跑过任务的实例都收工后合成一条汇总，避免每个实例各推一条。 */
export function buildDoneSummary(finished, now = Date.now()) {
  const entries = Object.entries(finished && typeof finished === 'object' ? finished : {})
    .filter(([name]) => clean(name, 80))
    .sort(([a], [b]) => a.localeCompare(b, 'zh'))
  if (!entries.length) return null
  const lines = entries.map(([name, info]) => {
    const nextRun = clean(info?.nextRun, 40)
    return `- ${name}${nextRun ? ' · 下次 ' + nextRun : ''}`
  })
  return {
    title: 'OAS 今天的任务都做完了',
    content: `今天的任务都做完了：\n${lines.join('\n')}`,
    instance: '',
    task: '',
    kind: 'info',
    eventId: `oas-watch-done-all-${now}`,
    at: now,
    done: true,
  }
}

const NOOP_LOG = { info() {}, warn() {}, error() {}, debug() {} }

export function createWatchService({ settings, store, mainMode, fetchStatus, handleNotify, log = NOOP_LOG }) {
  const { state } = store
  // 连续失败次数（只在内存里，重启归零）。OAS 没开/连不上时用它做指数退避，
  // 避免每 30s 刷一条 ECONNREFUSED；一旦连上立刻回到 watchSec 的正常频率。
  let watchFail = 0

  async function applyWatch(json, now = Date.now(), { down = true, done = true } = {}) {
    const list = Array.isArray(json?.instances) ? json.instances : []
    const alerts = []
    for (const it of list) {
      if (!it || !clean(it.name, 80)) continue
      const name = clean(it.name, 80)
      const prev = state.watch[name]
      const schedule = it.schedule && typeof it.schedule === 'object' ? it.schedule : null
      const next = {
        state: clean(it.state, 40),
        runningTask: clean(it.runningTask, 80),
        startedAt: num(it.taskStartedAt ?? it.startedAt, 0),
        instanceStartedAt: num(it.instanceStartedAt, 0),
        nextRun: clean(it.nextRun, 40),
        pending: schedule && Array.isArray(schedule.pending) ? schedule.pending.length : null,
        waitingNext: schedule && Array.isArray(schedule.waiting) && schedule.waiting[0]
          ? clean(schedule.waiting[0].next_run, 40)
          : '',
        lastErrorAt: num(it.lastError?.at, 0),
        at: now,
      }
      if (down) {
        const payload = buildWatchAlert(name, prev, next, now, { recover: settings().watchRecover !== false })
        if (payload) alerts.push(payload)
      }
      if (done) {
        // 全局聚合：只把本轮真正跑过任务的实例算进来；还没跑、但今天晚些时候
        // 还有排期的实例也先占住，避免提前报「全部完成」。
        const session = state.doneSession
        const running = Boolean(next.runningTask)
        const scheduledToday = scheduledLaterToday(next.waitingNext, now)
        if (running) {
          const entry = session.active[name] || { since: now }
          entry.lastRunAt = now
          delete entry.scheduled
          session.active[name] = entry
          delete session.finished[name]
          delete session.failed[name]
          delete state.donePending[name]
        } else {
          const active = session.active[name]
          if (active && !active.scheduled) {
            // 真正跑过任务的实例
            if (isDoneIdle(next, now) && !scheduledToday) {
              if (now - num(active.lastRunAt, 0) > DONE_MAX_AGE_MS) {
                // 太久没跑过才空闲：静默丢弃，不补报「完成」。
                delete state.donePending[name]
                delete session.active[name]
              } else {
                // 连续两次空闲才确认，避开任务之间的短暂空档；又开始跑任务会撤销候选。
                const waiting = state.donePending[name]
                if (!waiting) {
                  state.donePending[name] = { at: now, nextRun: next.nextRun || next.waitingNext }
                } else if (now - num(waiting.at, 0) >= DONE_CONFIRM_MS) {
                  delete state.donePending[name]
                  delete session.active[name]
                  session.finished[name] = { at: now, nextRun: next.nextRun || next.waitingNext }
                }
              }
            } else {
              delete state.donePending[name]
              if (!scheduledToday) {
                const recentError = num(next.lastErrorAt, 0) && now - num(next.lastErrorAt, 0) < DONE_RECENT_ERROR_MS
                // 异常/停止就结束本轮，避免永远等；任务之间的空档（仍在 running）继续等。
                if (next.state === 'warning' || next.state === 'inactive' || recentError) {
                  delete session.active[name]
                  session.failed[name] = { at: now }
                }
              }
              // scheduledToday：今天还有任务，继续等，不算失败。
            }
          } else if (scheduledToday) {
            // 还没跑、但今天晚些有排期：占住等待集合，等它真正跑完。
            if (!active) session.active[name] = { since: now, scheduled: true, lastRunAt: 0 }
            delete state.donePending[name]
          } else if (active && active.scheduled) {
            // 排期时间已过：仍显示「已到期且进程在跑」才继续等，否则放弃这条计划。
            const stillExpected = num(next.pending, 0) > 0 && next.state === 'running'
            if (!stillExpected) {
              delete state.donePending[name]
              delete session.active[name]
            }
          }
        }
      }
      state.watch[name] = next
    }
    if (done && list.length) {
      // 实例从 /home/status 里消失时不能让它一直占着「还没结束」。
      const present = new Set(list.map((it) => clean(it?.name, 80)).filter(Boolean))
      for (const name of Object.keys(state.doneSession.active)) {
        if (!present.has(name)) {
          const wasScheduled = state.doneSession.active[name]?.scheduled
          delete state.doneSession.active[name]
          delete state.donePending[name]
          // 只是「今天有排期」的实例消失不算失败，别因此压掉本轮汇总。
          if (!wasScheduled) state.doneSession.failed[name] = { at: now }
        }
      }
      const session = state.doneSession
      const finished = Object.keys(session.finished)
      const failed = Object.keys(session.failed)
      // 等最后一个在跑的实例也收工后，只合成一条；有实例异常结束就不报「全部完成」。
      if (Object.keys(session.active).length === 0 && (finished.length || failed.length)) {
        if (finished.length && !failed.length) {
          // 最后再等一个轮询窗口，防止刚确认完又有实例晚一步启动。
          if (!state.doneSummaryAt) {
            state.doneSummaryAt = now
          } else if (now - num(state.doneSummaryAt, 0) >= DONE_CONFIRM_MS) {
            const summary = buildDoneSummary(session.finished, now)
            if (summary) alerts.push(summary)
            state.doneSession = { active: {}, finished: {}, failed: {} }
            state.donePending = {}
            state.doneSummaryAt = 0
          }
        } else {
          // 有异常结束：错误已单独报过，不再补「全部完成」，直接清掉本轮。
          state.doneSession = { active: {}, finished: {}, failed: {} }
          state.donePending = {}
          state.doneSummaryAt = 0
        }
      } else {
        state.doneSummaryAt = 0
      }
    }
    state.lastWatchAt = now
    store.saveState(now)
    for (const payload of alerts) await handleNotify(payload, { forceQq: payload.done === true })
    return alerts
  }

  async function tickWatch(now = Date.now()) {
    if (mainMode() !== 'on') return []
    const sec = num(settings().watchSec, 60)
    // 主动观察关了也可能要收工提示：单独用 60 秒轮询，只判完成，不发异常告警。
    const doneOn = settings().doneNotify !== false
    if (sec <= 0 && !doneOn) return []
    const baseSec = sec > 0 ? sec : 60
    // 正常按 watchSec 轮询；连续失败时指数退避（60s → 120s → …），最长 6 小时一次。
    // 之前失败不更新 lastWatchAt，导致 OAS 一挂就退化成每 30s 重试刷屏，这里一并修掉。
    // 只靠收工提示轮询时把上限压到 15 分钟：否则 OAS 停机几小时后重新上线，
    // 可能要等很久才恢复轮询，错过「刚跑完」的窗口。
    const maxBackoff = sec > 0 ? 21600 : 900
    const backoff = Math.min(baseSec * 2 ** Math.min(watchFail, 12), maxBackoff)
    if (num(state.lastWatchAt, 0) && now - num(state.lastWatchAt, 0) < backoff * 1000) return []
    let json
    try {
      json = await fetchStatus()
    } catch (error) {
      watchFail += 1
      state.lastWatchAt = now
      store.saveState(now)
      log.debug?.('OAS 状态轮询失败：', error.message)
      return []
    }
    watchFail = 0
    return applyWatch(json, now, { down: sec > 0, done: doneOn })
  }

  return { applyWatch, tickWatch }
}
