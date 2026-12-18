// 中央气象台国内地面站实况与空气质量校准（免 Key，失败静默返回 null）。

import { getJson } from './http.mjs'
import { getNmcProvinceCode, stripCitySuffix } from './cn-geo.mjs'
import { classifyAqi } from './air-quality.mjs'

/** 过滤 NMC 接口中的 9999 哨兵值和非法数值。 */
export function isValidNmcNum(v) {
  if (v === null || v === undefined || v === '') return false
  const n = Number(v)
  if (!Number.isFinite(n)) return false
  if (Math.abs(n) >= 9000) return false
  return true
}

/** 过滤 NMC 接口中的 9999 / '-' 等占位文本。 */
export function isValidNmcText(v) {
  const s = String(v ?? '').trim()
  if (!s || s === '9999' || s === '-') return false
  return true
}

/** 创建带省级站点表缓存的 NMC 地面观测实况拉取器。 */
export function createNmcLiveFetcher({ fetchOpts = {}, stationTtlMs = 7 * 24 * 3600_000 } = {}) {
  const stationCache = new Map()
  const inflight = new Map()

  async function getProvinceStations(nmcCode) {
    if (!nmcCode) return []
    const hit = stationCache.get(nmcCode)
    if (hit && Date.now() - hit.at < stationTtlMs) return hit.list

    const existing = inflight.get(nmcCode)
    if (existing) return existing

    const p = (async () => {
      try {
        const url = `https://www.nmc.cn/rest/province/${encodeURIComponent(nmcCode)}`
        const list = await getJson(url, { retries: 0, timeoutMs: 4000, ...fetchOpts })
        if (!Array.isArray(list)) return []
        stationCache.set(nmcCode, { at: Date.now(), list })
        return list
      } catch {
        return []
      }
    })().finally(() => {
      if (inflight.get(nmcCode) === p) inflight.delete(nmcCode)
    })

    inflight.set(nmcCode, p)
    return p
  }

  async function fetchLive({ province = '', city = '' } = {}) {
    const nmcCode = getNmcProvinceCode(province)
    const cityShort = stripCitySuffix(city)
    if (!nmcCode || !cityShort) return null

    try {
      const stations = await getProvinceStations(nmcCode)
      const hit = stations.find((s) => s && stripCitySuffix(s.city) === cityShort)
      if (!hit || !hit.code) return null

      const url = `https://www.nmc.cn/rest/weather?stationid=${encodeURIComponent(hit.code)}`
      const j = await getJson(url, { retries: 0, timeoutMs: 4000, ...fetchOpts })
      const data = j && j.data
      if (!data || typeof data !== 'object') return null

      const rw = (data.real && data.real.weather) || {}
      const rwind = (data.real && data.real.wind) || {}
      const air = data.air || {}

      const temp = isValidNmcNum(rw.temperature) ? Number(rw.temperature) : null
      const feels = isValidNmcNum(rw.feelst) ? Number(rw.feelst) : null
      const humidity = isValidNmcNum(rw.humidity) && Number(rw.humidity) >= 0 && Number(rw.humidity) <= 100
        ? Number(rw.humidity)
        : null
      const rain = isValidNmcNum(rw.rain) && Number(rw.rain) >= 0 ? Number(rw.rain) : null
      const desc = isValidNmcText(rw.info) ? String(rw.info).trim() : ''
      const wind = isValidNmcNum(rwind.speed) && Number(rwind.speed) >= 0
        ? Math.round(Number(rwind.speed) * 3.6 * 10) / 10
        : null
      const windDir = isValidNmcNum(rwind.degree) && Number(rwind.degree) >= 0 && Number(rwind.degree) <= 360
        ? Number(rwind.degree)
        : null
      const windDirText = isValidNmcText(rwind.direct) ? String(rwind.direct).trim() : ''
      const windPowerText = isValidNmcText(rwind.power) ? String(rwind.power).trim() : ''

      let aqi = null
      if (isValidNmcNum(air.aqi)) {
        const val = Math.round(Number(air.aqi))
        if (val > 0 && val <= 500) {
          aqi = {
            value: val,
            label: isValidNmcText(air.text) ? String(air.text).trim() : classifyAqi(val),
            source: 'nmc',
          }
        }
      }

      if (temp === null && feels === null && !desc && wind === null && !aqi) return null
      return {
        temp,
        feels,
        humidity,
        rain,
        desc,
        wind,
        windDir,
        windDirText,
        windPowerText,
        aqi,
        source: 'nmc',
      }
    } catch {
      return null
    }
  }

  return { getProvinceStations, fetchLive }
}
