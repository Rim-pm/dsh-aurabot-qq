// 天气数据源编排：优先 Open-Meteo，网络故障时自动回退 wttr.in；
// 中国城市并发叠加中央气象台官方预警与地面观测实况，全球城市按需补齐空气质量 AQI。

import { isSevereWeather } from '../format.mjs'
import { CityNotFoundError } from './http.mjs'
import { fetchOpenMeteo } from './open-meteo.mjs'
import { fetchWttr } from './wttr.mjs'
import { normalizeProvince, parseChinesePlace } from './cn-geo.mjs'
import { createNmcAlarmFetcher } from './nmc-alarm.mjs'
import { createNmcLiveFetcher } from './nmc-live.mjs'
import { fetchOpenMeteoAqi } from './air-quality.mjs'

export { CityNotFoundError }

/** 用 NMC 地面观测实况校准主快照当前气象字段（保留 Open-Meteo 预报与降雨概率）。 */
function mergeNmcLive(snap, live) {
  if (!live || typeof live !== 'object') return
  if (live.temp !== null) snap.temp = live.temp
  if (live.feels !== null) snap.feels = live.feels
  if (live.humidity !== null) snap.humidity = live.humidity
  if (live.desc) snap.desc = live.desc
  if (live.wind !== null) snap.wind = live.wind
  if (live.windDir !== null) snap.windDir = live.windDir
  if (live.rain !== null && live.rain > 0.1) snap.rainNow = true
  if (live.aqi) snap.aqi = live.aqi
  snap.severe = isSevereWeather(snap)
  snap.liveSource = live.source || 'nmc'
}

/** 创建天气解析器。 */
export function createWeatherResolver({ store, settings = null, fetchImpl = null, log, fetchOpts = {} } = {}) {
  const baseOpts = fetchImpl ? { ...fetchOpts, fetchImpl } : fetchOpts
  const nmcAlarm = createNmcAlarmFetcher({ fetchOpts: baseOpts })
  const nmcLive = createNmcLiveFetcher({ fetchOpts: baseOpts })

  async function resolve(name, opts = {}) {
    const geo = store ? store.geo : {}
    const saveGeo = store && typeof store.saveGeo === 'function' ? () => store.saveGeo() : null
    let snap
    try {
      snap = await fetchOpenMeteo(name, geo, saveGeo, baseOpts)
    } catch (err) {
      if (err instanceof CityNotFoundError) throw err
      try {
        snap = await fetchWttr(name, baseOpts)
        log?.info?.('主天气源不可用，已切换备用源：', `${name} (${snap.source})`)
      } catch {
        throw err
      }
    }

    const st = typeof settings === 'function' ? (settings() || {}) : {}
    const parsed = parseChinesePlace(name)
    const province = normalizeProvince(snap.admin) || parsed.province || normalizeProvince(snap.city)
    const isCn = snap.countryCode === 'CN' || Boolean(province) || (!snap.countryCode && /[\u4e00-\u9fff]/.test(name))
    const cnEnabled = isCn && Boolean(province) && st.cnLiveOn !== false
    const hasCoords = Number.isFinite(Number(snap.lat)) && Number.isFinite(Number(snap.lon))

    if (cnEnabled) {
      const [warnRes, liveRes] = await Promise.allSettled([
        nmcAlarm.fetchWarnings({
          province,
          city: snap.city || parsed.city || name,
          district: opts.district || '',
        }),
        nmcLive.fetchLive({
          province,
          city: snap.city || parsed.city || name,
        }),
      ])
      if (warnRes.status === 'fulfilled' && Array.isArray(warnRes.value)) {
        snap.warnings = warnRes.value
      }
      if (liveRes.status === 'fulfilled' && liveRes.value) {
        mergeNmcLive(snap, liveRes.value)
      }
    }

    // NMC 未返回有效 AQI（海外城市、站点缺测或关闭国内校准）时，按经纬度回退 Open-Meteo AQI
    if (!snap.aqi && hasCoords) {
      const aqi = await fetchOpenMeteoAqi(snap.lat, snap.lon, baseOpts)
      if (aqi) snap.aqi = aqi
    }

    return snap
  }

  return { resolve }
}
