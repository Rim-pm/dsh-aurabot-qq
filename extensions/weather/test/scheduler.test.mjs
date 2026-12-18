// 调度层独立单测：早安时间窗、周末顺延上限、防打扰与突变天气提醒（零宿主耦合）。
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createWeatherStore } from '../lib/store.mjs'
import { createScheduler } from '../lib/scheduler.mjs'

const realNow = Date.now
after(() => { Date.now = realNow })

function makeSchedulerEnv({ settings = {}, config = {}, snapshot = null, muted = false, lastOwnerChatAt = 0 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'weather-sch-'))
  const store = createWeatherStore({ dataDir: (...p) => join(dir, ...p) })
  const st = {
    city: '合肥', district: '蜀山区', umbrella: 40,
    morningOn: true, morningFrom: '07:00', morningTo: '08:30',
    weekendLater: true, skipIfChatted: true, alertOn: true,
    ...settings,
  }
  const cfg = { ownerQQ: '10001', ownerName: '教主', enabled: true, dryRun: false, ...config }
  const pushed = []
  const defaultSnap = snapshot || {
    at: Date.now(),
    day: '2026-11-05',
    source: 'open-meteo',
    utcOffsetSeconds: 28800,
    city: '合肥',
    desc: '晴',
    code: 0,
    temp: 18,
    feels: 18,
    min: 10,
    max: 22,
    pop: 10,
    pop6: 10,
    pop3: 10,
    wind: 6,
    rainNow: false,
    snowNow: false,
    severe: false,
    days: [
      { date: '2026-11-05', min: 10, max: 22, pop: 10, code: 0, desc: '晴' },
      { date: '2026-11-06', min: 4, max: 14, pop: 10, code: 2, desc: '多云' },
    ],
  }

  const service = {
    pct: () => st.umbrella,
    displayPlace: (_req, resolved) => `${resolved} · 蜀山区`,
    ensureWeather: async () => defaultSnap,
    cacheStatus: () => ({ city: st.city, district: st.district, cache: { city: defaultSnap.city, source: 'open-meteo', updatedAt: defaultSnap.at, stale: false, summary: `${defaultSnap.desc} ${defaultSnap.temp}℃` }, lastError: '' }),
  }

  const scheduler = createScheduler({
    settings: () => st,
    config: () => cfg,
    store,
    service,
    pushToSession: async (chat, content) => { pushed.push({ chat, text: content[0].text }) },
    ask: async () => '早呀～',
    getPersona: () => '你是琳。',
    isMuted: () => muted,
    getLastOwnerChatAt: () => lastOwnerChatAt,
  })
  return { scheduler, pushed, store, st, cfg }
}

test('windowOf 周末顺延与 23:59 上限保护', () => {
  const { scheduler } = makeSchedulerEnv()
  const sat = new Date('2026-11-07T08:00:00+08:00')
  const satLocal = new Date(sat.getTime() + 8 * 3600_000)
  assert.deepEqual(scheduler.windowOf({ morningFrom: '07:00', morningTo: '08:30', weekendLater: true }, satLocal), [510, 600])
  assert.deepEqual(scheduler.windowOf({ morningFrom: '23:00', morningTo: '23:30', weekendLater: true }, satLocal), [1439, 1439])
})

test('静音 / dryRun / 静默时段不触发突变提醒；正常晚间降温触发且状态同步更新', async (t) => {
  // 静默时段 22:30 不触发
  Date.now = () => new Date('2026-11-05T22:30:00+08:00').getTime()
  t.after(() => { Date.now = realNow })
  const quiet = makeSchedulerEnv()
  assert.equal(await quiet.scheduler.checkAlert(), false)

  // 静音不触发
  Date.now = () => new Date('2026-11-05T19:30:00+08:00').getTime()
  const muted = makeSchedulerEnv({ muted: true })
  assert.equal(await muted.scheduler.checkAlert(), false)

  // 正常晚间降温 8℃ 触发 1 次，并同步反映在 getStatus()
  const ok = makeSchedulerEnv()
  assert.equal(await ok.scheduler.checkAlert(), true)
  assert.equal(ok.pushed.length, 1)
  assert.match(ok.pushed[0].text, /降温 8℃/)
  const status = ok.scheduler.getStatus()
  assert.equal(status.alert.sentToday, true)
  assert.match(status.alert.reason, /降温 8℃/)
})

test('官方预警提醒：橙/红预警可突破每日一次与早安 90 分钟避让，并按 alertid 去重', async (t) => {
  Date.now = () => new Date('2026-11-05T07:30:00+08:00').getTime()
  t.after(() => { Date.now = realNow })

  const snap = {
    at: Date.now(),
    day: '2026-11-05',
    source: 'open-meteo',
    utcOffsetSeconds: 28800,
    city: '合肥',
    desc: '大风',
    code: 3,
    temp: 12,
    feels: 9,
    min: 5,
    max: 14,
    pop: 10,
    pop6: 10,
    pop3: 10,
    wind: 32,
    rainNow: false,
    snowNow: false,
    severe: false,
    warnings: [
      { id: '340100_orange_1', title: '安徽省合肥市气象台发布寒潮橙色预警信号', type: '寒潮', level: '橙', levelText: '橙色预警', severity: 3, scope: 'city' },
    ],
    days: [{ date: '2026-11-05', min: 5, max: 14, pop: 10, code: 3, desc: '阴' }],
  }

  const env = makeSchedulerEnv({ snapshot: snap })
  // 模拟刚刚发过早安，且当天普通 alertDone 已完成
  env.store.state.greetedAt = Date.now() - 10 * 60_000
  env.store.state.alertDone = '2026-11-05'

  assert.equal(await env.scheduler.checkAlert(), true)
  assert.equal(env.pushed.length, 1)
  assert.match(env.pushed[0].text, /寒潮橙色预警/)

  // 同一个 alertid 不重复发送
  assert.equal(await env.scheduler.checkAlert(), false)
  assert.equal(env.pushed.length, 1)
})
