// 数据源层独立单测：仅注入 fetchImpl 与 store，无需构造宿主 api。
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createWeatherStore } from '../lib/store.mjs'
import { createWeatherResolver, CityNotFoundError } from '../lib/providers/index.mjs'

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
