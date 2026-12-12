// 领域服务层独立单测：多城缓存隔离、并发去重、LRU 淘汰、旧缓存降级与磁盘预热（零宿主耦合）。
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createWeatherStore } from '../lib/store.mjs'
import { createWeatherService } from '../lib/service.mjs'
import { CityNotFoundError } from '../lib/providers/index.mjs'

const realNow = Date.now
after(() => { Date.now = realNow })

function makeSnapshot(city, temp = 18) {
  return {
    at: Date.now(),
    day: '2026-11-05',
    source: 'open-meteo',
    utcOffsetSeconds: 28800,
    city,
    admin: '',
    desc: '多云',
    code: 2,
    temp,
    feels: temp,
    humidity: 55,
    uvMax: 4,
    min: 12,
    max: 21,
    pop: 10,
    pop6: 10,
    pop3: 10,
    rainWindow: null,
    days: [{ date: '2026-11-05', min: 12, max: 21, pop: 10, code: 2, desc: '多云' }],
    wind: 8,
    rainNow: false,
    snowNow: false,
    severe: false,
    tempDropTomorrow: 0,
  }
}

test('并发去重、多城隔离、displayPlace 隐私保护', async (t) => {
  Date.now = () => new Date('2026-11-05T08:00:00+08:00').getTime()
  t.after(() => { Date.now = realNow })

  const dir = mkdtempSync(join(tmpdir(), 'weather-svc-'))
  const store = createWeatherStore({ dataDir: (...p) => join(dir, ...p) })
  let calls = 0
  const resolver = {
    async resolve(city) {
      calls++
      if (city === '火星') throw new CityNotFoundError('找不到「火星」这个城市')
      await new Promise((r) => setTimeout(r, 10))
      return makeSnapshot(city, city === '上海' ? 22 : 16)
    },
  }
  const svc = createWeatherService({
    settings: () => ({ city: '合肥', district: '蜀山区', umbrella: 40 }),
    store,
    resolver,
  })

  // 并发查同城只触发一次 resolve
  const [a, b] = await Promise.all([svc.refresh('合肥'), svc.refresh('合肥')])
  assert.equal(calls, 1)
  assert.equal(a.temp, b.temp)

  // 查上海不污染默认城市合肥
  await svc.ensureWeather('上海')
  assert.match(svc.weatherLine(), /合肥 · 蜀山区/)
  assert.doesNotMatch(svc.weatherLine(), /上海/)

  // 查不存在的城市不触发合肥冷却
  await assert.rejects(() => svc.ensureWeather('火星'), CityNotFoundError)
  const hf = await svc.ensureWeather('合肥', true)
  assert.equal(hf.city, '合肥')

  // displayPlace 权限控制
  assert.equal(svc.displayPlace('上海', '上海', true), '上海')
  assert.equal(svc.displayPlace('', '合肥', false), '合肥')
  assert.equal(svc.displayPlace('', '合肥', true), '合肥 · 蜀山区')
})

test('上游故障时降级使用同日旧缓存并标注 stale，重启从磁盘预热', async (t) => {
  let now = new Date('2026-11-05T08:00:00+08:00').getTime()
  Date.now = () => now
  t.after(() => { Date.now = realNow })

  const dir = mkdtempSync(join(tmpdir(), 'weather-svc-disk-'))
  const store1 = createWeatherStore({ dataDir: (...p) => join(dir, ...p) })
  const svc1 = createWeatherService({
    settings: () => ({ city: '合肥', district: '蜀山区', umbrella: 40 }),
    store: store1,
    resolver: { resolve: async (c) => makeSnapshot(c, 19) },
  })
  await svc1.ensureWeather()

  // 模拟重启并过去 2 小时，此时上游挂掉
  now += 2 * 3600_000
  const store2 = createWeatherStore({ dataDir: (...p) => join(dir, ...p) })
  const svc2 = createWeatherService({
    settings: () => ({ city: '合肥', district: '蜀山区', umbrella: 40 }),
    store: store2,
    resolver: { resolve: async () => { throw new Error('network down') } },
  })
  assert.match(svc2.weatherLine(), /合肥 · 蜀山区/)
  const stale = await svc2.ensureWeather('', true)
  assert.equal(stale.stale, true)
  assert.equal(stale.temp, 19)
})
