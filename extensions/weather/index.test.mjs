// 离线测试：fetch 换成固定数据，不打真网络。
import { test, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import mod from './index.mjs'

const realFetch = globalThis.fetch
const realNow = Date.now
after(() => { globalThis.fetch = realFetch; Date.now = realNow })

const pad = (n) => String(n).padStart(2, '0')
const CITIES = {
  合肥: { name: '合肥', admin1: '安徽', country_code: 'CN', population: 5000000, latitude: 31.86, longitude: 117.28 },
  上海: { name: '上海', admin1: '上海', country_code: 'CN', population: 24000000, latitude: 31.22, longitude: 121.46 },
}

// 两天逐小时，早上 7~9 点降雨概率 70%，其余 10%
const HOURS = []
const POPS = []
for (const day of [5, 6]) {
  for (let h = 0; h < 24; h++) {
    HOURS.push(`2026-11-${pad(day)}T${pad(h)}:00`)
    POPS.push(h >= 7 && h <= 9 ? 70 : 10)
  }
}

function makeForecast(overrides = {}) {
  return {
    utc_offset_seconds: 28800,
    current: {
      time: '2026-11-05T07:10',
      temperature_2m: 15.2,
      apparent_temperature: 14.4,
      relative_humidity_2m: 60,
      precipitation: 0,
      weather_code: 2,
      wind_speed_10m: 6,
      ...(overrides.current || {}),
    },
    daily: {
      time: ['2026-11-05', '2026-11-06', '2026-11-07', '2026-11-08', '2026-11-09'],
      temperature_2m_max: [20, 19, 18, 21, 22],
      temperature_2m_min: [11, 10, 9, 12, 13],
      precipitation_probability_max: [80, 0, 20, 30, 10],
      weather_code: [61, 3, 2, 0, 1],
      uv_index_max: [4, 5, 6, 7, 6],
      ...(overrides.daily || {}),
    },
    hourly: {
      time: HOURS,
      precipitation_probability: POPS,
      ...(overrides.hourly || {}),
    },
  }
}

const FORECAST = makeForecast()
const reply = (obj, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => obj })

let customFetch = null
beforeEach(() => {
  customFetch = null
})

globalThis.fetch = async (url) => {
  if (customFetch) return customFetch(url)
  const u = new URL(String(url))
  if (u.hostname.includes('geocoding')) {
    const found = CITIES[u.searchParams.get('name')]
    return reply({ results: found ? [found] : [] })
  }
  if (u.hostname.includes('wttr.in')) {
    return reply({}, 500)
  }
  if (u.hostname.includes('nmc.cn')) {
    return reply({ msg: 'success', code: 0, data: { page: { list: [] }, provinceAlarms: [] } })
  }
  if (u.hostname.includes('air-quality-api')) {
    return reply({ current: {} })
  }
  return reply(FORECAST)
}

/** 把「现在」钉在指定北京时间。 */
function atTime(t, iso = '2026-11-05T07:10:00+08:00') {
  Date.now = () => new Date(iso).getTime()
  t.after(() => { Date.now = realNow })
}

function makeHost({ settings = {}, lastOwnerChatAt = 0, dataDir, config = {} } = {}) {
  const dir = dataDir || mkdtempSync(join(tmpdir(), 'weather-test-'))
  const st = {
    city: '合肥', district: '蜀山区', umbrella: 40, morningOn: true,
    morningFrom: '07:00', morningTo: '08:30', weekendLater: true, skipIfChatted: true, alertOn: true, ...settings,
  }
  const reg = { contexts: [], rules: [], tools: [], commands: [], routes: new Map(), events: {} }
  const pushed = []
  const hub = {
    lastOwnerChatAt,
    pushToSession: async (chat, content) => { pushed.push({ chat, text: content[0].text }) },
  }
  const api = {
    id: 'weather',
    settings: () => st,
    config: () => ({ ownerQQ: '10001', ownerName: '教主', enabled: true, dryRun: false, ...config }),
    isOwner: (u) => String(u) === '10001',
    dataDir: (...p) => join(dir, ...p),
    log: { info() {}, warn() {}, error() {}, debug() {} },
    context: (fn) => reg.contexts.push(fn),
    rule: (fn) => reg.rules.push(fn),
    tool: (fn) => reg.tools.push(fn),
    command: (c) => reg.commands.push(c),
    route: (p, h) => reg.routes.set(p, h),
    on: (ev, fn) => { (reg.events[ev] ||= []).push(fn) },
    every: () => {}, later: () => {},
    defineTool: (t) => t,
    ask: async () => '早呀',
    core: {
      hub,
      mutes: { muted: () => false },
      personas: { current: () => '你是琳。' },
      http: {
        body: async () => ({}),
        query: () => ({}),
      },
    },
  }
  const exp = mod.setup(api)
  return { api, exp, reg, pushed, settings: st, dir }
}

const OWNER = { chat: { kind: 'private', userId: '10001' } }

// ---------- 原有 8 条核心测试（保持向后兼容） ----------

test('天气：城市、温度、降雨和出门建议', async (t) => {
  atTime(t)
  const { exp } = makeHost()
  const s = await exp.ensureWeather()
  assert.equal(s.city, '合肥')
  assert.equal(s.desc, '多云')
  assert.equal(Math.round(s.temp), 15)
  assert.equal(s.pop, 80)
  assert.equal(s.pop6, 70, '接下来 6 小时的最大降雨概率')
  assert.ok(s.rainWindow && s.rainWindow.label.includes('7~9'), '提取降雨主要时段')
  const text = exp.formatPlain(s, 40, '合肥 · 蜀山区')
  assert.match(text, /合肥 · 蜀山区/)
  assert.match(text, /带伞/)
  assert.match(text, /穿两件/)
})

test('上下文只给主人私聊', async (t) => {
  atTime(t)
  const { exp, reg } = makeHost()
  await exp.ensureWeather()
  const mine = reg.contexts[0](OWNER)
  assert.match(mine, /【你手机上的天气】/)
  assert.match(mine, /合肥/)
  assert.match(mine, /出门：/)
  assert.equal(reg.contexts[0]({ chat: { kind: 'group', userId: '2', groupId: '3' } }), '')
  assert.equal(reg.contexts[0]({ chat: { kind: 'private', userId: '2' } }), '')
})

test('群里的天气工具必须先说城市', async (t) => {
  atTime(t)
  const { reg } = makeHost()
  const groupTool = reg.tools[0]({ chat: { kind: 'group', userId: '2', groupId: '3' } })
  const noCity = await groupTool.execute({})
  assert.equal(noCity.ok, false)
  assert.match(noCity.message, /城市/)
  const shanghai = await groupTool.execute({ city: '上海' })
  assert.equal(shanghai.ok, true)
  assert.match(shanghai.message, /上海/)
  assert.doesNotMatch(shanghai.message, /蜀山区/, '群聊查询外地绝不能带主人区名')
})

test('早安触发词：早 / 早上好 / 早安，不误伤「早点睡」', async (t) => {
  atTime(t)
  const { exp, reg } = makeHost()
  await exp.ensureWeather()
  const hook = reg.events.prompt[0]
  const content = [{ type: 'text', text: '早' }]
  const hit = hook(content, { ...OWNER, queryText: '早' })
  assert.equal(hit.length, 2)
  assert.match(hit.at(-1).text, /带伞/)
  assert.ok(hook(content, { ...OWNER, queryText: '早上好呀' }))
  assert.ok(hook(content, { ...OWNER, queryText: '早安～今天要出门' }))
  assert.equal(hook(content, { ...OWNER, queryText: '早点睡' }), undefined)
  assert.equal(hook(content, { chat: { kind: 'group', userId: '2', groupId: '3' }, queryText: '早' }), undefined)
})

test('主动问候：到点发一次，同一天不重复', async (t) => {
  atTime(t)
  const { exp, pushed, settings } = makeHost({ settings: { morningTo: '07:10' } })
  exp.tick()
  await new Promise((r) => setTimeout(r, 40))
  assert.equal(pushed.length, 1)
  assert.match(pushed[0].text, /早安/)
  assert.match(pushed[0].text, /合肥 · 蜀山区/)
  exp.tick()
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(pushed.length, 1)
  assert.equal(settings.morningOn, true)
})

test('你已经说过话就不打扰', async (t) => {
  atTime(t)
  const chatted = new Date('2026-11-05T07:05:00+08:00').getTime()
  const { exp, pushed } = makeHost({ lastOwnerChatAt: chatted, settings: { morningTo: '07:10' } })
  exp.tick()
  await new Promise((r) => setTimeout(r, 40))
  assert.equal(pushed.length, 0)
})

test('带伞阈值可调', async (t) => {
  atTime(t)
  const { exp } = makeHost()
  const s = {
    city: '合肥', desc: '多云', temp: 20, feels: 20, min: 15, max: 22,
    pop: 55, pop6: 55, wind: 5, rainNow: false, snowNow: false,
    days: [{ min: 15, max: 22, pop: 55, code: 2 }],
  }
  assert.match(exp.formatPlain(s, 40), /可能会下雨/)
  assert.match(exp.formatPlain(s, 80), /不用带伞/)
})

test('找不到城市时说清楚', async (t) => {
  atTime(t)
  const { exp, reg, settings } = makeHost()
  settings.city = '不存在'
  const out = await reg.commands[0].run('')
  assert.match(out, /没查到/)
  assert.match(out, /找不到/)
  assert.equal(exp.weatherLine(), '')
})

// ---------- 新增稳定性与功能测试 ----------

test('多城缓存隔离与隐私保护：查上海不覆盖合肥，也不误挂蜀山区', async (t) => {
  atTime(t)
  const { exp, reg } = makeHost()
  await exp.ensureWeather('合肥')
  await exp.ensureWeather('上海')

  const line = exp.weatherLine()
  assert.match(line, /合肥 · 蜀山区/)
  assert.doesNotMatch(line, /上海/)

  // 查不存在的城市不触发合肥冷却
  await assert.rejects(() => exp.ensureWeather('不存在'), /找不到/)
  const again = await exp.ensureWeather('合肥', true)
  assert.equal(again.city, '合肥')

  // 主人 /天气 上海 不应该出现「上海 · 蜀山区」
  const cmdOut = await reg.commands[0].run('上海', { kind: 'private', userId: '10001' })
  assert.match(cmdOut, /上海/)
  assert.doesNotMatch(cmdOut, /蜀山区/)
})

test('下午带伞逻辑：下午只看未来 6 小时，不被早上已下过的雨误导', async (t) => {
  atTime(t, '2026-11-05T14:00:00+08:00')
  const { exp } = makeHost()
  const s = {
    city: '合肥', desc: '多云', temp: 20, feels: 20, min: 15, max: 22,
    pop: 80, pop6: 10, wind: 5, rainNow: false, snowNow: false,
    utcOffsetSeconds: 28800,
    days: [{ min: 15, max: 22, pop: 80, code: 61 }],
  }
  const afternoonNow = new Date('2026-11-05T14:00:00+08:00')
  const afternoonLocal = new Date(afternoonNow.getTime() + 8 * 3600_000)
  const day = exp.dayOf(s, afternoonLocal)
  assert.equal(exp.umbrella(s, day, afternoonLocal, 40), '不用带伞')
})

test('多日预报与命令解析：支持 /天气 上海 3天、/天气 未来 与 tool days 参数', async (t) => {
  atTime(t)
  const { exp, reg } = makeHost()
  assert.deepEqual(exp.parseCommandArgs('上海 3天'), { city: '上海', days: 3 })
  assert.deepEqual(exp.parseCommandArgs('上海 7天'), { city: '上海', days: 7 })
  assert.deepEqual(exp.parseCommandArgs('一周'), { city: '', days: 7 })
  assert.deepEqual(exp.parseCommandArgs('未来'), { city: '', days: 5 })
  assert.deepEqual(exp.parseCommandArgs(''), { city: '', days: 1 })

  const out = await reg.commands[0].run('上海 3天', { kind: 'private', userId: '10001' })
  assert.match(out, /未来几天：/)
  assert.match(out, /11月5日 周四/)
  assert.match(out, /11月7日 周六/)

  const tool = reg.tools[0](OWNER)
  const res = await tool.execute({ city: '上海', days: 4 })
  assert.equal(res.ok, true)
  assert.match(res.message, /11月8日 周日/)
})

test('地理编码中文行政后缀兜底：合肥市 → 合肥', async (t) => {
  atTime(t)
  const { exp } = makeHost({ settings: { city: '合肥市' } })
  const s = await exp.ensureWeather()
  assert.equal(s.city, '合肥')
})

test('容错链路：5xx 自动重试、主源故障切换 wttr.in、双源故障降级旧缓存、磁盘预热', async (t) => {
  atTime(t)
  const dir = mkdtempSync(join(tmpdir(), 'weather-resilience-'))

  // 1) Open-Meteo 首次 500、第二次 200 → 重试成功
  let forecastHits = 0
  customFetch = async (url) => {
    const u = new URL(String(url))
    if (u.hostname.includes('geocoding')) return reply({ results: [CITIES['合肥']] })
    if (u.hostname.includes('wttr.in')) return reply({}, 500)
    if (u.hostname.includes('nmc.cn')) return reply({ msg: 'success', code: 0, data: { page: { list: [] }, provinceAlarms: [] } })
    if (u.hostname.includes('air-quality-api')) return reply({ current: {} })
    forecastHits++
    if (forecastHits === 1) return reply({}, 500)
    return reply(FORECAST)
  }
  const h1 = makeHost({ dataDir: dir })
  const s1 = await h1.exp.ensureWeather()
  assert.equal(s1.source, 'open-meteo')
  assert.equal(forecastHits, 2)

  // 2) 重启同 dataDir 新建实例 → 未联网直接命中磁盘缓存
  customFetch = async () => reply({}, 500)
  const h2 = makeHost({ dataDir: dir })
  assert.match(h2.exp.weatherLine(), /合肥 · 蜀山区/, '重启立即命中磁盘缓存')

  // 3) 强制刷新但双源全挂 → 降级返回同日旧缓存 stale: true
  const sStale = await h2.exp.ensureWeather('', true)
  assert.equal(sStale.stale, true)
  assert.match(h2.exp.formatPlain(sStale), /缓存于/)

  // 4) Open-Meteo 持续失败但 wttr.in 正常 → 自动切到 wttr 备用源
  customFetch = async (url) => {
    const u = new URL(String(url))
    if (u.hostname.includes('wttr.in')) {
      return reply({
        nearest_area: [{ areaName: [{ value: '合肥' }] }],
        current_condition: [{ temp_C: '16', FeelsLikeC: '15', humidity: '55', windspeedKmph: '10', precipMM: '0.0', weatherCode: '116', lang_zh: [{ value: '多云' }] }],
        weather: [
          { date: '2026-11-05', mintempC: '10', maxtempC: '20', uvIndex: '4', hourly: [{ time: '900', chanceofrain: '15', weatherCode: '116' }] },
          { date: '2026-11-06', mintempC: '4', maxtempC: '12', uvIndex: '3', hourly: [{ time: '900', chanceofrain: '10', weatherCode: '119' }] },
        ],
      })
    }
    return reply({}, 500)
  }
  const sWttr = await h2.exp.ensureWeather('', true)
  assert.equal(sWttr.source, 'wttr')
  assert.equal(sWttr.temp, 16)
})

test('突变天气提醒：晚间降温 ≥6℃ 发 1 次并去重；早安未配置 ownerQQ 不误记 greetedAt', async (t) => {
  // 未配置 ownerQQ 时 greet() 返回 ok: false
  atTime(t, '2026-11-05T07:10:00+08:00')
  const noOwner = makeHost({ config: { ownerQQ: '' } })
  const gr = await noOwner.exp.greet()
  assert.equal(gr.ok, false)

  // 晚间 19:30，明天最高温骤降 8℃（20 → 12）
  atTime(t, '2026-11-05T19:30:00+08:00')
  customFetch = async (url) => {
    const u = new URL(String(url))
    if (u.hostname.includes('geocoding')) return reply({ results: [CITIES['合肥']] })
    return reply(makeForecast({
      current: { time: '2026-11-05T19:30', weather_code: 1 },
      daily: {
        time: ['2026-11-05', '2026-11-06'],
        temperature_2m_max: [20, 12],
        temperature_2m_min: [11, 5],
        precipitation_probability_max: [10, 10],
        weather_code: [1, 2],
      },
    }))
  }
  const h = makeHost()
  const ok1 = await h.exp.checkAlert()
  assert.equal(ok1, true)
  assert.equal(h.pushed.length, 1)
  assert.match(h.pushed[0].text, /降温 8℃/)

  // 当天再次检查不重复发送
  const ok2 = await h.exp.checkAlert()
  assert.equal(ok2, false)
  assert.equal(h.pushed.length, 1)
})

test('突变天气提醒：早安已报过雨则白天不重复提醒降雨；未报雨突发高降水概率则提醒', async (t) => {
  // 场景 A：早晨 07:10 早安已报过雨 → 11:00 不重复提醒
  atTime(t, '2026-11-05T07:10:00+08:00')
  const h = makeHost({ settings: { morningTo: '07:10' } })
  h.exp.tick()
  await new Promise((r) => setTimeout(r, 40))
  assert.equal(h.pushed.length, 1)

  atTime(t, '2026-11-05T11:00:00+08:00')
  const skipRain = await h.exp.checkAlert()
  assert.equal(skipRain, false)
  assert.equal(h.pushed.length, 1)

  // 场景 B：早晨没开启早安，11:00 未来 3 小时降雨概率 85% → 提醒 1 次
  customFetch = async (url) => {
    const u = new URL(String(url))
    if (u.hostname.includes('geocoding')) return reply({ results: [CITIES['合肥']] })
    return reply(makeForecast({
      current: { time: '2026-11-05T11:00', weather_code: 2 },
      hourly: {
        time: ['2026-11-05T11:00', '2026-11-05T12:00', '2026-11-05T13:00'],
        precipitation_probability: [20, 85, 80],
      },
    }))
  }
  const h2 = makeHost({ settings: { morningOn: false } })
  const alertOk = await h2.exp.checkAlert()
  assert.equal(alertOk, true)
  assert.equal(h2.pushed.length, 1)
  assert.match(h2.pushed[0].text, /85%/)
})

test('面板路由与 panel.js 语法校验', async (t) => {
  atTime(t)
  const { reg } = makeHost()
  const statusHandler = reg.routes.get('/status')
  const queryHandler = reg.routes.get('/query')
  const previewHandler = reg.routes.get('/preview')

  const qRes = await queryHandler({ method: 'GET' })
  assert.equal(qRes.ok, true)
  assert.match(qRes.weather, /合肥 · 蜀山区/)

  const sRes = await statusHandler()
  assert.equal(sRes.ok, true)
  assert.equal(sRes.city, '合肥')
  assert.ok(sRes.cache && sRes.cache.city === '合肥')

  const pRes = await previewHandler({ method: 'GET' })
  assert.equal(pRes.ok, true)
  assert.equal(pRes.sample, '早呀')

  const panelSrc = readFileSync(new URL('./panel.js', import.meta.url), 'utf8')
  const fn = new Function('React', 'h', 'ui', 'call', panelSrc)
  assert.equal(typeof fn, 'function')
})

test('版本一致性与 v1.1.0 旧版缓存/地理编码升级兼容', async (t) => {
  atTime(t)
  const modJson = JSON.parse(readFileSync(new URL('./module.json', import.meta.url), 'utf8'))
  const pkgJson = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'))
  assert.equal(mod.version, '1.2.0')
  assert.equal(modJson.version, '1.2.0')
  assert.equal(pkgJson.version, '1.2.0')
  assert.equal(mod.id, modJson.id)

  // 预置 v1.1.0 形态的 cache.json（缺少 warnings / aqi / liveSource / windDir / windGust）
  // 以及旧 geo.json（缺少 countryCode，且直辖市 admin 为空）
  const dir = mkdtempSync(join(tmpdir(), 'weather-upgrade-'))
  writeFileSync(join(dir, 'cache.json'), JSON.stringify({
    at: Date.now(),
    requestedCity: '上海',
    data: {
      at: Date.now(),
      day: '2026-11-05',
      source: 'open-meteo',
      utcOffsetSeconds: 28800,
      city: '上海',
      admin: '',
      desc: '多云',
      code: 2,
      temp: 18,
      feels: 17,
      min: 12,
      max: 21,
      pop: 10,
      pop6: 10,
      pop3: 10,
      wind: 8,
      rainNow: false,
      snowNow: false,
      severe: false,
      days: [{ date: '2026-11-05', min: 12, max: 21, pop: 10, code: 2, desc: '多云' }],
    },
  }))
  writeFileSync(join(dir, 'geo.json'), JSON.stringify({
    上海: { at: Date.now(), name: '上海', admin: '', lat: 31.22, longitude: 121.46, lon: 121.46 },
  }))

  let nmcAlarmHit = false
  customFetch = async (url) => {
    const u = new URL(String(url))
    if (u.hostname.includes('nmc.cn')) {
      if (u.pathname.includes('findAlarm')) {
        nmcAlarmHit = true
        return reply({
          msg: 'success',
          code: 0,
          data: {
            page: { list: [] },
            provinceAlarms: [{ alertid: '310000_1', issuetime: '2026/11/05 07:00', title: '上海市气象台发布大风蓝色预警信号' }],
          },
        })
      }
      return reply([])
    }
    if (u.hostname.includes('air-quality-api')) return reply({ current: { us_aqi: 55 } })
    return reply(FORECAST)
  }

  const h = makeHost({ dataDir: dir, settings: { city: '上海', district: '' } })
  // 启动立即命中旧缓存且上下文格式化不崩
  assert.match(h.exp.weatherLine(), /上海/)
  // 强制刷新时，旧 geo.json 的直辖市无 admin 仍能推导出省码并触发 NMC 预警
  const refreshed = await h.exp.ensureWeather('上海', true)
  assert.equal(nmcAlarmHit, true)
  assert.equal(refreshed.warnings.length, 1)
  assert.equal(refreshed.warnings[0].type, '大风')
})

test('关闭 morningOn 时彻底停用早安穿衣提示与主动播报，但保留主动问天气与预警能力', async (t) => {
  atTime(t)
  const { exp, reg, pushed } = makeHost({ settings: { morningOn: false, morningTo: '07:10', alertOn: true } })
  await exp.ensureWeather()

  // 1. 定时 tick 不发早安播报
  exp.tick()
  await new Promise((r) => setTimeout(r, 40))
  assert.equal(pushed.filter((p) => p.text.includes('早安')).length, 0)

  // 2. 主人说「早」「早安」不再注入穿衣/带伞提示词
  const hook = reg.events.prompt[0]
  assert.equal(hook([{ type: 'text', text: '早' }], { ...OWNER, queryText: '早' }), undefined)
  assert.equal(hook([{ type: 'text', text: '早安' }], { ...OWNER, queryText: '早安' }), undefined)

  // 3. 私聊规则不再要求道早播报穿衣清单
  const privRule = reg.rules[0]('private').join('\n')
  assert.match(privRule, /不要主动播报穿衣或带伞清单/)
  assert.doesNotMatch(privRule, /他特意要的/)

  // 4. 主动查天气工具仍正常工作
  const tool = reg.tools[0](OWNER)
  const res = await tool.execute({})
  assert.equal(res.ok, true)
  assert.match(res.message, /合肥/)
})
