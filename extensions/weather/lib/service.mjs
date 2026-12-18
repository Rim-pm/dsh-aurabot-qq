// 领域服务层：多城缓存隔离、并发去重、单城冷却、旧缓存降级与隐私地名保护（零宿主耦合）。

import {
  localNow,
  dayKey,
  num,
  r0,
  contextBlock,
} from './format.mjs'
import { CityNotFoundError } from './providers/index.mjs'

export const TTL_MS = 30 * 60_000
export const STALE_MAX_MS = 6 * 3600_000
export const FAIL_COOL_MS = 5 * 60_000
export const CACHE_MAX_CITIES = 32

/** 创建天气领域服务。 */
export function createWeatherService({
  settings,
  store,
  resolver,
  log,
  ttlMs = TTL_MS,
  staleMaxMs = STALE_MAX_MS,
  failCoolMs = FAIL_COOL_MS,
  maxCities = CACHE_MAX_CITIES,
}) {
  const cacheMap = new Map()
  const inflightMap = new Map()
  const failMap = new Map()
  let lastError = ''

  const normKey = (name) => String(name || '').trim().toLowerCase()
  const cityName = () => String(settings().city || '').trim()
  const areaName = () => String(settings().district || '').trim()
  const pct = () => {
    const v = Number(settings().umbrella)
    return Number.isFinite(v) ? Math.max(0, Math.min(100, v)) : 40
  }

  function isSameLocalDay(data) {
    if (!data) return false
    return data.day === dayKey(localNow(Date.now(), data.utcOffsetSeconds))
  }

  // 启动时从磁盘预热默认城市同日缓存，首轮对话不必等待联网
  const diskCache = store && typeof store.readDiskCache === 'function' ? store.readDiskCache() : null
  const initCity = cityName()
  if (
    diskCache &&
    initCity &&
    normKey(diskCache.requestedCity) === normKey(initCity) &&
    diskCache.data &&
    isSameLocalDay(diskCache.data) &&
    Date.now() - num(diskCache.at) < staleMaxMs
  ) {
    cacheMap.set(normKey(initCity), { at: num(diskCache.at), city: initCity, data: diskCache.data })
  }

  function setCityCache(name, data) {
    const key = normKey(name)
    const entry = { at: Date.now(), city: name, data }
    cacheMap.delete(key)
    cacheMap.set(key, entry)
    if (cacheMap.size > maxCities) {
      const oldest = cacheMap.keys().next().value
      if (oldest !== undefined) cacheMap.delete(oldest)
    }
    if (key === normKey(cityName()) && store && typeof store.writeDiskCache === 'function') {
      store.writeDiskCache({ at: entry.at, requestedCity: name, data })
    }
  }

  /** 仅在明确允许且确为默认城市时才附带区/街道名，防止群聊或查外地时泄密/错配。 */
  function displayPlace(requestedCity, resolvedCity, allowDistrict = true) {
    const target = String(resolvedCity || requestedCity || '').trim()
    if (!allowDistrict) return target
    const def = cityName()
    const a = areaName()
    if (!a || !def) return target
    const reqKey = normKey(requestedCity)
    const defKey = normKey(def)
    const defEntry = cacheMap.get(defKey)
    const defResolvedKey = defEntry && defEntry.data ? normKey(defEntry.data.city) : ''
    const isDefault = !reqKey || reqKey === defKey || (defResolvedKey && reqKey === defResolvedKey) || normKey(target) === defKey
    return isDefault ? `${target} · ${a}` : target
  }

  function ownerCache() {
    const name = cityName()
    if (!name) return null
    const hit = cacheMap.get(normKey(name))
    if (!hit || !isSameLocalDay(hit.data)) return null
    return hit
  }

  function isDefaultCity(name) {
    const def = cityName()
    if (!def) return false
    const reqKey = normKey(name)
    const defKey = normKey(def)
    if (!reqKey || reqKey === defKey) return true
    const defEntry = cacheMap.get(defKey)
    const defResolvedKey = defEntry && defEntry.data ? normKey(defEntry.data.city) : ''
    return Boolean(defResolvedKey && reqKey === defResolvedKey)
  }

  function refresh(city, force = false) {
    const name = String(city || '').trim() || cityName()
    if (!name) return Promise.reject(new Error('还没填城市（面板「天气」页填一下）'))
    const key = normKey(name)
    const fail = failMap.get(key)
    if (!force && fail && Date.now() - fail.at < failCoolMs) {
      return Promise.reject(new Error(fail.msg || '天气接口刚才没连上'))
    }
    const existing = inflightMap.get(key)
    if (existing) return existing

    const district = isDefaultCity(name) ? areaName() : ''
    const p = (async () => {
      const data = await resolver.resolve(name, { district })
      setCityCache(name, data)
      failMap.delete(key)
      lastError = ''
      log?.debug?.('天气已更新：', `${data.city} ${data.desc} ${r0(data.temp)}℃ [${data.source}]`)
      return data
    })()

    inflightMap.set(key, p)
    p.catch((error) => {
      if (error instanceof CityNotFoundError) return
      const msg = String((error && error.message) || error).slice(0, 120)
      const prev = failMap.get(key)
      if (!prev) log?.warn?.('天气没拉到：', `${name} - ${msg}`)
      failMap.set(key, { at: Date.now(), msg })
      lastError = msg
    }).finally(() => {
      if (inflightMap.get(key) === p) inflightMap.delete(key)
    })
    return p
  }

  async function ensureWeather(city, force = false) {
    const name = String(city || '').trim() || cityName()
    if (!name) throw new Error('还没填城市（面板「天气」页填一下）')
    const hit = cacheMap.get(normKey(name))
    if (!force && hit && isSameLocalDay(hit.data) && Date.now() - hit.at < ttlMs) {
      return hit.data
    }
    try {
      return await refresh(name, force)
    } catch (error) {
      if (error instanceof CityNotFoundError) throw error
      if (hit && isSameLocalDay(hit.data) && Date.now() - hit.at < staleMaxMs) {
        return { ...hit.data, stale: true }
      }
      throw error
    }
  }

  function weatherLine() {
    const name = cityName()
    if (!name) return ''
    const hit = ownerCache()
    if (hit) {
      if (Date.now() - hit.at > ttlMs) refresh(name).catch(() => {})
      return contextBlock(hit.data, pct(), displayPlace(name, hit.data.city, true))
    }
    refresh(name).catch(() => {})
    return ''
  }

  function cacheStatus() {
    const hit = ownerCache()
    return {
      city: cityName(),
      district: areaName(),
      cache: hit
        ? {
          city: hit.data.city,
          source: hit.data.source || 'open-meteo',
          updatedAt: hit.at,
          stale: Date.now() - hit.at > ttlMs,
          summary: `${hit.data.desc} ${r0(hit.data.temp)}℃`,
          warnings: Array.isArray(hit.data.warnings) ? hit.data.warnings : [],
          aqi: hit.data.aqi || null,
          liveSource: hit.data.liveSource || '',
        }
        : null,
      lastError,
    }
  }

  return {
    cityName,
    areaName,
    pct,
    normKey,
    ownerCache,
    displayPlace,
    refresh,
    ensureWeather,
    weatherLine,
    cacheStatus,
  }
}
