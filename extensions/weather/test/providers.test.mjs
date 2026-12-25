// 数据源层独立单测：仅注入 fetchImpl 与 store，无需构造宿主 api。
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createWeatherStore } from '../lib/store.mjs'
import { createWeatherResolver, CityNotFoundError } from '../lib/providers/index.mjs'
import { parseChinesePlace, normalizeProvince } from '../lib/providers/cn-geo.mjs'
import { parseNmcAlarmItem, matchWarnings } from '../lib/providers/nmc-alarm.mjs'
import { windDirection, beaufortScale, formatWindText, formatPlain, outfit, contextBlock } from '../lib/format.mjs'
import { isValidNmcNum } from '../lib/providers/nmc-live.mjs'

const realNow = Date.now
after(() => { Date.now = realNow })

const reply = (obj, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => obj })

const SAMPLE_OPEN_METEO = {
  utc_offset_seconds: 28800,
  current: {
    time: '2026-11-05T07:10',
    temperature_2m: 15.2,
    apparent_temperature: 14.4,
    relative_humidity_2m: 60,
    precipitation: 0,
    weather_code: 2,
    wind_speed_10m: 6,
  },
  daily: {
    time: ['2026-11-05', '2026-11-06'],
    temperature_2m_max: [20, 14],
    temperature_2m_min: [11, 8],
    precipitation_probability_max: [80, 10],
    weather_code: [61, 3],
    uv_index_max: [4, 5],
  },
  hourly: {
    time: ['2026-11-05T07:00', '2026-11-05T08:00', '2026-11-05T09:00', '2026-11-05T10:00'],
    precipitation_probability: [70, 75, 65, 10],
  },
}

function makeTempStore() {
  const dir = mkdtempSync(join(tmpdir(), 'weather-prov-'))
  return createWeatherStore({ dataDir: (...p) => join(dir, ...p) })
}

test('Open-Meteo 解析与中文后缀回退（合肥市 → 合肥）', async (t) => {
  Date.now = () => new Date('2026-11-05T07:10:00+08:00').getTime()
  t.after(() => { Date.now = realNow })

  const queries = []
  const store = makeTempStore()
  const resolver = createWeatherResolver({
    store,
    fetchOpts: { retryDelayMs: 0 },
    fetchImpl: async (url) => {
      const u = new URL(String(url))
      if (u.hostname.includes('nmc.cn') || u.hostname.includes('air-quality-api')) {
        return reply({}, 500)
      }
      if (u.hostname.includes('geocoding')) {
        const name = u.searchParams.get('name')
        queries.push(name)
        if (name === '合肥') {
          return reply({ results: [{ name: '合肥', admin1: '安徽', country_code: 'CN', population: 5000000, latitude: 31.86, longitude: 117.28 }] })
        }
        return reply({ results: [] })
      }
      return reply(SAMPLE_OPEN_METEO)
    },
  })

  const s = await resolver.resolve('合肥市')
  assert.deepEqual(queries, ['合肥市', '合肥'])
  assert.equal(s.source, 'open-meteo')
  assert.equal(s.city, '合肥')
  assert.equal(s.tempDropTomorrow, 6)
  assert.ok(s.rainWindow && s.rainWindow.label.includes('7~9'))
})

test('5xx 重试一次成功；CityNotFoundError 绝不回退 wttr.in', async (t) => {
  Date.now = () => new Date('2026-11-05T07:10:00+08:00').getTime()
  t.after(() => { Date.now = realNow })

  let forecastCount = 0
  let wttrCalled = false
  const store = makeTempStore()
  const resolver = createWeatherResolver({
    store,
    fetchOpts: { retries: 1, retryDelayMs: 0 },
    fetchImpl: async (url) => {
      const u = new URL(String(url))
      if (u.hostname.includes('nmc.cn') || u.hostname.includes('air-quality-api')) {
        return reply({}, 500)
      }
      if (u.hostname.includes('wttr.in')) {
        wttrCalled = true
        return reply({}, 500)
      }
      if (u.hostname.includes('geocoding')) {
        const name = u.searchParams.get('name')
        if (name === '上海') return reply({ results: [{ name: '上海', latitude: 31.22, longitude: 121.46 }] })
        return reply({ results: [] })
      }
      forecastCount++
      if (forecastCount === 1) return reply({}, 503)
      return reply(SAMPLE_OPEN_METEO)
    },
  })

  const ok = await resolver.resolve('上海')
  assert.equal(forecastCount, 2)
  assert.equal(ok.source, 'open-meteo')

  await assert.rejects(() => resolver.resolve('不存在'), CityNotFoundError)
  assert.equal(wttrCalled, false, '城市不存在不应回退 wttr.in')
})

test('Open-Meteo 持续故障时自动回退 wttr.in', async (t) => {
  Date.now = () => new Date('2026-11-05T07:10:00+08:00').getTime()
  t.after(() => { Date.now = realNow })

  const store = makeTempStore()
  const resolver = createWeatherResolver({
    store,
    fetchOpts: { retries: 0, retryDelayMs: 0 },
    fetchImpl: async (url) => {
      const u = new URL(String(url))
      if (u.hostname.includes('wttr.in')) {
        return reply({
          nearest_area: [{ areaName: [{ value: '合肥' }] }],
          current_condition: [{ temp_C: '18', FeelsLikeC: '17', humidity: '50', windspeedKmph: '8', precipMM: '0', weatherCode: '113', lang_zh: [{ value: '晴' }] }],
          weather: [
            { date: '2026-11-05', mintempC: '10', maxtempC: '20', uvIndex: '4', hourly: [{ time: '900', chanceofrain: '5', weatherCode: '113' }] },
          ],
        })
      }
      return reply({}, 502)
    },
  })

  const s = await resolver.resolve('合肥')
  assert.equal(s.source, 'wttr')
  assert.equal(s.desc, '晴')
  assert.equal(s.temp, 18)
})

test('中文省市拆词与重名消歧：辽宁朝阳 vs 北京朝阳', async (t) => {
  Date.now = () => new Date('2026-11-05T07:10:00+08:00').getTime()
  t.after(() => { Date.now = realNow })

  assert.equal(normalizeProvince('安徽省'), '安徽')
  assert.equal(normalizeProvince('Anhui'), '安徽')
  assert.deepEqual(parseChinesePlace('江苏南通'), { raw: '江苏南通', province: '江苏', city: '南通', hasProvincePrefix: true })
  assert.deepEqual(parseChinesePlace('合肥市'), { raw: '合肥市', province: '', city: '合肥市', hasProvincePrefix: false })
  assert.deepEqual(parseChinesePlace('上海市'), { raw: '上海市', province: '', city: '上海市', hasProvincePrefix: false })

  const queries = []
  const store = makeTempStore()
  const resolver = createWeatherResolver({
    store,
    fetchOpts: { retryDelayMs: 0 },
    fetchImpl: async (url) => {
      const u = new URL(String(url))
      if (u.hostname.includes('nmc.cn') || u.hostname.includes('air-quality-api')) return reply({}, 500)
      if (u.hostname.includes('geocoding')) {
        const name = u.searchParams.get('name')
        queries.push(name)
        return reply({
          results: [
            { name: '朝阳', admin1: '北京市', country_code: 'CN', population: 3400000, latitude: 39.92, longitude: 116.44 },
            { name: '朝阳', admin1: '辽宁省', country_code: 'CN', population: 400000, latitude: 41.57, longitude: 120.45 },
          ],
        })
      }
      return reply(SAMPLE_OPEN_METEO)
    },
  })

  const s = await resolver.resolve('辽宁朝阳')
  assert.equal(queries[0], '朝阳')
  assert.equal(s.admin, '辽宁省')
  assert.equal(s.lat, 41.57)
})

test('中文风向、蒲福风力换算与 7 天格式化输出', (t) => {
  Date.now = () => new Date('2026-11-05T10:00:00+08:00').getTime()
  t.after(() => { Date.now = realNow })
  assert.equal(windDirection(315), '西北风')
  assert.equal(windDirection(0), '北风')
  assert.equal(beaufortScale(24).level, 4)
  assert.equal(formatWindText(10, 90, 15), '')
  assert.equal(formatWindText(24, 315, 42), '西北风 4 级（阵风 6 级）')

  const snap = {
    city: '合肥', desc: '多云', temp: 16, feels: 14, min: 10, max: 20, pop: 10, pop6: 10,
    wind: 24, windDir: 315, windGust: 42, rainNow: false, snowNow: false, utcOffsetSeconds: 28800,
    warnings: [
      { id: 'w1', type: '大风', level: '蓝', levelText: '蓝色预警', scope: 'city' },
      { id: 'w2', type: '道路结冰', level: '黄', levelText: '黄色预警', scope: 'district' },
    ],
    days: Array.from({ length: 7 }, (_, i) => ({
      date: `2026-11-${String(5 + i).padStart(2, '0')}`, min: 8, max: 18, pop: 10, code: 2, desc: '多云',
    })),
  }

  const ownerOut = formatPlain(snap, 40, '合肥 · 蜀山区', { days: 7, allowDistrict: true })
  assert.match(ownerOut, /西北风 4 级（阵风 6 级）/)
  assert.match(ownerOut, /大风蓝色预警、道路结冰黄色预警/)
  assert.match(ownerOut, /11月11日/)

  const groupOut = formatPlain(snap, 40, '合肥', { days: 3, allowDistrict: false })
  assert.match(groupOut, /大风蓝色预警/)
  assert.doesNotMatch(groupOut, /道路结冰黄色预警/, '群聊绝不透传主人区县预警')
})

test('NMC 官方预警三级穿透与同省无关区县屏蔽', async (t) => {
  Date.now = () => new Date('2026-11-05T07:10:00+08:00').getTime()
  t.after(() => { Date.now = realNow })

  const items = [
    parseNmcAlarmItem({ alertid: '340000416_1', issuetime: '2026/11/05 06:00', title: '安徽省气象台发布寒潮蓝色预警信号' }, 'province'),
    parseNmcAlarmItem({ alertid: '340100416_2', issuetime: '2026/11/05 06:30', title: '安徽省合肥市气象台发布大雾黄色预警信号' }),
    parseNmcAlarmItem({ alertid: '340104416_3', issuetime: '2026/11/05 06:45', title: '安徽省合肥市蜀山区气象台发布雷电橙色预警信号' }),
    parseNmcAlarmItem({ alertid: '341524416_4', issuetime: '2026/11/05 06:50', title: '安徽省六安市金寨县气象台发布暴雪蓝色预警信号' }),
  ]

  const matched = matchWarnings(items, { province: '安徽', city: '合肥', district: '蜀山区' })
  assert.deepEqual(matched.map((w) => [w.type, w.scope]), [
    ['雷电', 'district'],
    ['大雾', 'city'],
    ['寒潮', 'province'],
  ])
})

test('NMC 地面实况校准（9999 哨兵过滤与 m/s 换算）与 Open-Meteo AQI 回退', async (t) => {
  Date.now = () => new Date('2026-11-05T07:10:00+08:00').getTime()
  t.after(() => { Date.now = realNow })

  assert.equal(isValidNmcNum('9999'), false)
  assert.equal(isValidNmcNum(9999), false)
  assert.equal(isValidNmcNum(3.2), true)

  const store = makeTempStore()
  const resolver = createWeatherResolver({
    store,
    settings: () => ({ cnLiveOn: true }),
    fetchOpts: { retryDelayMs: 0 },
    fetchImpl: async (url) => {
      const u = new URL(String(url))
      if (u.hostname.includes('geocoding')) {
        return reply({ results: [{ name: '合肥', admin1: '安徽省', country_code: 'CN', population: 5000000, latitude: 31.86, longitude: 117.28 }] })
      }
      if (u.pathname === '/rest/province/AAH') {
        return reply([{ code: 'xqcji', province: '安徽省', city: '合肥' }])
      }
      if (u.pathname === '/rest/weather') {
        return reply({
          data: {
            real: {
              weather: { temperature: 17.5, feelst: 16.0, humidity: 82, rain: 0, info: '多云', airpressure: 9999 },
              wind: { direct: '西北风', degree: 315, power: '4级', speed: 5.0 },
            },
            air: { aqi: 135, text: '轻度污染' },
          },
        })
      }
      if (u.hostname.includes('nmc.cn')) {
        return reply({ msg: 'success', code: 0, data: { page: { list: [] }, provinceAlarms: [] } })
      }
      if (u.hostname.includes('air-quality-api')) {
        return reply({ current: { us_aqi: 45 } })
      }
      return reply(SAMPLE_OPEN_METEO)
    },
  })

  const s = await resolver.resolve('合肥')
  assert.equal(s.liveSource, 'nmc')
  assert.equal(s.temp, 17.5)
  assert.equal(s.wind, 18) // 5.0 m/s * 3.6
  assert.equal(s.pop6, 75, '保留 Open-Meteo 未来 6 小时降雨概率')
  assert.deepEqual(s.aqi, { value: 135, label: '轻度污染', source: 'nmc' })

  // 海外城市跳过 NMC，使用 Open-Meteo AQI 回退
  let nmcCalledForTokyo = false
  const store2 = makeTempStore()
  const resolver2 = createWeatherResolver({
    store: store2,
    settings: () => ({ cnLiveOn: true }),
    fetchOpts: { retryDelayMs: 0 },
    fetchImpl: async (url) => {
      const u = new URL(String(url))
      if (u.hostname.includes('nmc.cn')) {
        nmcCalledForTokyo = true
        return reply({}, 500)
      }
      if (u.hostname.includes('geocoding')) {
        return reply({ results: [{ name: 'Tokyo', admin1: 'Tokyo', country_code: 'JP', population: 13000000, latitude: 35.68, longitude: 139.76 }] })
      }
      if (u.hostname.includes('air-quality-api')) {
        return reply({ current: { us_aqi: 162, pm2_5: 75, pm10: 110 } })
      }
      return reply(SAMPLE_OPEN_METEO)
    },
  })
  const tokyo = await resolver2.resolve('Tokyo')
  assert.equal(nmcCalledForTokyo, false)
  assert.equal(tokyo.aqi.value, 162)
  assert.equal(tokyo.aqi.label, '中度污染')
  assert.match(outfit(tokyo, { tomorrow: false, min: 11, max: 20, pop: 10, code: 2 }), /戴口罩/)

  // 关闭 cnLiveOn 时不调用 nmc.cn
  let nmcCalledWhenOff = false
  const store3 = makeTempStore()
  const resolver3 = createWeatherResolver({
    store: store3,
    settings: () => ({ cnLiveOn: false }),
    fetchOpts: { retryDelayMs: 0 },
    fetchImpl: async (url) => {
      const u = new URL(String(url))
      if (u.hostname.includes('nmc.cn')) nmcCalledWhenOff = true
      if (u.hostname.includes('geocoding')) {
        return reply({ results: [{ name: '合肥', admin1: '安徽省', country_code: 'CN', latitude: 31.86, longitude: 117.28 }] })
      }
      if (u.hostname.includes('air-quality-api')) return reply({ current: { us_aqi: 40 } })
      return reply(SAMPLE_OPEN_METEO)
    },
  })
  const offSnap = await resolver3.resolve('合肥')
  assert.equal(nmcCalledWhenOff, false)
  assert.equal(offSnap.aqi.value, 40)

  // contextBlock 仅在 AQI > 100 时注入空气质量提示
  assert.doesNotMatch(contextBlock({ ...offSnap, aqi: { value: 40, label: '优' } }), /空气/)
  assert.match(contextBlock(s), /空气轻度污染（AQI 135）/)
})

test('severe 判定排除日常冬夏极温，仅响应强天气码/大风/强阵风，且 NMC 实况风速会重算 severe', async (t) => {
  Date.now = () => new Date('2026-12-25T09:00:00+08:00').getTime()
  t.after(() => { Date.now = realNow })

  const runOpenMeteo = async (currentOverrides, dailyOverrides) => {
    const store = makeTempStore()
    const resolver = createWeatherResolver({
      store,
      settings: () => ({ cnLiveOn: false }),
      fetchOpts: { retryDelayMs: 0 },
      fetchImpl: async (url) => {
        const u = new URL(String(url))
        if (u.hostname.includes('geocoding')) {
          return reply({ results: [{ name: '合肥', admin1: '安徽省', country_code: 'CN', latitude: 31.86, longitude: 117.28 }] })
        }
        if (u.hostname.includes('air-quality-api')) return reply({ current: {} })
        return reply({
          ...SAMPLE_OPEN_METEO,
          current: { ...SAMPLE_OPEN_METEO.current, ...currentOverrides },
          daily: { ...SAMPLE_OPEN_METEO.daily, ...dailyOverrides },
        })
      },
    })
    return resolver.resolve('合肥')
  }

  const winterClear = await runOpenMeteo(
    { weather_code: 0, wind_speed_10m: 24, wind_gusts_10m: 47 },
    { temperature_2m_min: [-2, -4], temperature_2m_max: [6, 2] },
  )
  assert.equal(winterClear.severe, false)

  const summerClear = await runOpenMeteo(
    { weather_code: 0, wind_speed_10m: 10, wind_gusts_10m: 18 },
    { temperature_2m_min: [27, 26], temperature_2m_max: [37, 36] },
  )
  assert.equal(summerClear.severe, false)

  const storm = await runOpenMeteo({ weather_code: 95, wind_speed_10m: 12, wind_gusts_10m: 20 }, {})
  assert.equal(storm.severe, true)

  const highWind = await runOpenMeteo({ weather_code: 0, wind_speed_10m: 36, wind_gusts_10m: 40 }, {})
  assert.equal(highWind.severe, true)

  const highGust = await runOpenMeteo({ weather_code: 0, wind_speed_10m: 24, wind_gusts_10m: 52 }, {})
  assert.equal(highGust.severe, true)

  // NMC 实况风速 10.5 m/s = 37.8 km/h，校准后重算 severe 为 true
  const nmcStore = makeTempStore()
  const nmcResolver = createWeatherResolver({
    store: nmcStore,
    settings: () => ({ cnLiveOn: true }),
    fetchOpts: { retryDelayMs: 0 },
    fetchImpl: async (url) => {
      const u = new URL(String(url))
      if (u.hostname.includes('geocoding')) {
        return reply({ results: [{ name: '合肥', admin1: '安徽省', country_code: 'CN', latitude: 31.86, longitude: 117.28 }] })
      }
      if (u.pathname === '/rest/province/AAH') {
        return reply([{ code: 'xqcji', province: '安徽省', city: '合肥' }])
      }
      if (u.pathname === '/rest/weather') {
        return reply({
          data: {
            real: {
              weather: { temperature: 6.5, feelst: 1.0, humidity: 40, rain: 0, info: '晴' },
              wind: { direct: '北风', degree: 355, power: '5级', speed: 10.5 },
            },
          },
        })
      }
      if (u.hostname.includes('nmc.cn')) return reply({ msg: 'success', code: 0, data: { page: { list: [] }, provinceAlarms: [] } })
      if (u.hostname.includes('air-quality-api')) return reply({ current: {} })
      return reply({
        ...SAMPLE_OPEN_METEO,
        current: { ...SAMPLE_OPEN_METEO.current, weather_code: 0, wind_speed_10m: 20, wind_gusts_10m: 30 },
        daily: { ...SAMPLE_OPEN_METEO.daily, temperature_2m_min: [-2, -4], temperature_2m_max: [6, 2] },
      })
    },
  })
  const nmcUpdated = await nmcResolver.resolve('合肥')
  assert.equal(nmcUpdated.wind, 37.8)
  assert.equal(nmcUpdated.severe, true)
})
