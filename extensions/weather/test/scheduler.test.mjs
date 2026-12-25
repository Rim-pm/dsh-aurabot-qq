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

function makeSchedulerEnv({ settings = {}, config = {}, snapshot = null, muted = false, wrapUpMuted = false, pushError = null, lastOwnerChatAt = 0 } = {}) {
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
  const state = { wrapUpMuted, pushError }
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
    pushToSession: async (chat, content, _tag, opts) => {
      if (state.pushError) throw state.pushError
      if (state.wrapUpMuted && !opts?.bypassProactiveMute) {
        opts?.onTurnEnd?.({ ok: false, error: '收尾主动静音中', muted: true })
        return
      }
      pushed.push({ chat, text: content[0].text, opts })
    },
    ask: async () => '早呀～',
    getPersona: () => '你是琳。',
    isMuted: () => muted,
    getLastOwnerChatAt: () => lastOwnerChatAt,
  })
  return { scheduler, pushed, store, st, cfg, state }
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

test('wrapUp 主动静音拦截普通预警时不误记已发出，解除后可正常补发', async (t) => {
  Date.now = () => new Date('2026-11-05T16:30:00+08:00').getTime()
  t.after(() => { Date.now = realNow })

  const snap = {
    at: Date.now(),
    day: '2026-11-05',
    source: 'open-meteo',
    utcOffsetSeconds: 28800,
    city: '合肥',
    desc: '小雪',
    code: 71,
    temp: 1,
    feels: -2,
    min: -1,
    max: 3,
    pop: 80,
    pop6: 80,
    pop3: 80,
    wind: 15,
    rainNow: false,
    snowNow: true,
    severe: false,
    warnings: [
      { id: '340100_yellow_1', title: '安徽省气象台发布暴雪黄色预警', type: '暴雪', level: '黄', levelText: '黄色预警', severity: 2, scope: 'province' },
    ],
    days: [{ date: '2026-11-05', min: -1, max: 3, pop: 80, code: 71, desc: '小雪' }],
  }

  const env = makeSchedulerEnv({ snapshot: snap, wrapUpMuted: true })
  assert.equal(await env.scheduler.checkAlert(), false)
  assert.equal(env.pushed.length, 0)
  assert.equal(env.store.state.alertDone, undefined)
  assert.equal(env.store.state.notifiedWarnings, undefined)
  assert.equal(env.store.state.alertAt, undefined)
  assert.equal(env.store.state.alertReason, undefined)

  // 解除静音后可正常发出并落盘
  env.state.wrapUpMuted = false
  assert.equal(await env.scheduler.checkAlert(), true)
  assert.equal(env.pushed.length, 1)
  assert.match(env.pushed[0].text, /暴雪黄色预警/)
  assert.equal(env.store.state.alertDone, '2026-11-05')
  assert.equal(env.store.state.notifiedWarnings['340100_yellow_1'], '2026-11-05')
  assert.ok(env.store.state.alertAt > 0)
  assert.match(env.store.state.alertReason, /暴雪黄色预警/)
})

test('wrapUp 主动静音下橙/红严重预警带 bypassProactiveMute 穿透发出', async (t) => {
  Date.now = () => new Date('2026-11-05T16:30:00+08:00').getTime()
  t.after(() => { Date.now = realNow })

  const snap = {
    at: Date.now(),
    day: '2026-11-05',
    source: 'open-meteo',
    utcOffsetSeconds: 28800,
    city: '合肥',
    desc: '暴雨',
    code: 65,
    temp: 20,
    feels: 20,
    min: 18,
    max: 24,
    pop: 95,
    pop6: 95,
    pop3: 95,
    wind: 30,
    rainNow: true,
    snowNow: false,
    severe: true,
    warnings: [
      { id: '340100_red_1', title: '安徽省合肥市气象台发布暴雨红色预警信号', type: '暴雨', level: '红', levelText: '红色预警', severity: 4, scope: 'city' },
    ],
    days: [{ date: '2026-11-05', min: 18, max: 24, pop: 95, code: 65, desc: '暴雨' }],
  }

  const env = makeSchedulerEnv({ snapshot: snap, wrapUpMuted: true })
  assert.equal(await env.scheduler.checkAlert(), true)
  assert.equal(env.pushed.length, 1)
  assert.equal(env.pushed[0].opts?.bypassProactiveMute, true)
  assert.equal(env.store.state.notifiedWarnings['340100_red_1'], '2026-11-05')
})

test('pushToSession 抛错时不污染 alertDone 与 notifiedWarnings', async (t) => {
  Date.now = () => new Date('2026-11-05T16:30:00+08:00').getTime()
  t.after(() => { Date.now = realNow })

  const snap = {
    at: Date.now(),
    day: '2026-11-05',
    source: 'open-meteo',
    utcOffsetSeconds: 28800,
    city: '合肥',
    desc: '小雨',
    code: 61,
    temp: 12,
    feels: 11,
    min: 9,
    max: 14,
    pop: 70,
    pop6: 70,
    pop3: 70,
    wind: 10,
    rainNow: true,
    snowNow: false,
    severe: false,
    warnings: [
      { id: '340100_blue_1', title: '合肥市气象台发布大风蓝色预警信号', type: '大风', level: '蓝', levelText: '蓝色预警', severity: 1, scope: 'city' },
    ],
    days: [{ date: '2026-11-05', min: 9, max: 14, pop: 70, code: 61, desc: '小雨' }],
  }

  const env = makeSchedulerEnv({ snapshot: snap, pushError: new Error('gateway down') })
  assert.equal(await env.scheduler.checkAlert(), false)
  assert.equal(env.store.state.alertDone, undefined)
  assert.equal(env.store.state.notifiedWarnings, undefined)
})

test('greet 被 wrapUp 主动静音拦截时返回 muted 标记且不报成功', async (t) => {
  Date.now = () => new Date('2026-11-05T07:30:00+08:00').getTime()
  t.after(() => { Date.now = realNow })

  const env = makeSchedulerEnv({ wrapUpMuted: true })
  const res = await env.scheduler.greet()
  assert.deepEqual(res, { ok: false, muted: true, warnedRain: false })
  assert.equal(env.pushed.length, 0)
})

test('白天突变提醒：晴天低温（含旧缓存 severe: true）不误报，强阵风提示防风，强天气码报恶劣天气', async (t) => {
  Date.now = () => new Date('2026-12-25T10:00:00+08:00').getTime()
  t.after(() => { Date.now = realNow })

  const winterClear = makeSchedulerEnv({
    snapshot: {
      at: Date.now(),
      day: '2026-12-25',
      source: 'open-meteo',
      utcOffsetSeconds: 28800,
      city: '合肥',
      desc: '晴',
      code: 0,
      temp: 3,
      feels: -1,
      min: -2,
      max: 6,
      pop: 0,
      pop6: 0,
      pop3: 0,
      wind: 24,
      windDir: 351,
      windGust: 47,
      rainNow: false,
      snowNow: false,
      severe: true,
      days: [{ date: '2026-12-25', min: -2, max: 6, pop: 0, code: 0, desc: '晴' }],
    },
  })
  assert.equal(await winterClear.scheduler.checkAlert(), false)
  assert.equal(winterClear.pushed.length, 0)

  const windyClear = makeSchedulerEnv({
    snapshot: {
      at: Date.now(),
      day: '2026-12-25',
      source: 'open-meteo',
      utcOffsetSeconds: 28800,
      city: '合肥',
      desc: '晴',
      code: 0,
      temp: 5,
      feels: 0,
      min: -1,
      max: 7,
      pop: 0,
      pop6: 0,
      pop3: 0,
      wind: 24,
      windDir: 351,
      windGust: 55,
      rainNow: false,
      snowNow: false,
      severe: true,
      days: [{ date: '2026-12-25', min: -1, max: 7, pop: 0, code: 0, desc: '晴' }],
    },
  })
  assert.equal(await windyClear.scheduler.checkAlert(), true)
  assert.equal(windyClear.pushed.length, 1)
  assert.match(windyClear.pushed[0].text, /防风/)
  assert.match(windyClear.pushed[0].text, /阵风/)
  assert.doesNotMatch(windyClear.pushed[0].text, /恶劣天气（晴）/)

  const thunder = makeSchedulerEnv({
    snapshot: {
      at: Date.now(),
      day: '2026-12-25',
      source: 'open-meteo',
      utcOffsetSeconds: 28800,
      city: '合肥',
      desc: '雷阵雨',
      code: 95,
      temp: 22,
      feels: 22,
      min: 18,
      max: 26,
      pop: 90,
      pop6: 90,
      pop3: 90,
      wind: 12,
      rainNow: true,
      snowNow: false,
      severe: true,
      days: [{ date: '2026-12-25', min: 18, max: 26, pop: 90, code: 95, desc: '雷阵雨' }],
    },
  })
  assert.equal(await thunder.scheduler.checkAlert(), true)
  assert.equal(thunder.pushed.length, 1)
  assert.match(thunder.pushed[0].text, /外面可能出现恶劣天气（雷阵雨）/)
})
