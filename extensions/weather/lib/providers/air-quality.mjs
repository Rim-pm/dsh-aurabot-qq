// Open-Meteo 免费空气质量源：全球可用、免 Key、异常静默返回 null。

import { num } from '../format.mjs'
import { getJson } from './http.mjs'

/** 将 AQI 数值映射为中文空气质量分档。 */
export function classifyAqi(value) {
  const v = num(value, -1)
  if (v <= 0) return ''
  if (v <= 50) return '优'
  if (v <= 100) return '良'
  if (v <= 150) return '轻度污染'
  if (v <= 200) return '中度污染'
  if (v <= 300) return '重度污染'
  return '严重污染'
}

/** 按经纬度查询 Open-Meteo 空气质量实况；失败或无效返回 null。 */
export async function fetchOpenMeteoAqi(lat, lon, fetchOpts = {}) {
  if (!Number.isFinite(Number(lat)) || !Number.isFinite(Number(lon))) return null
  try {
    const u = new URL('https://air-quality-api.open-meteo.com/v1/air-quality')
    u.searchParams.set('latitude', String(lat))
    u.searchParams.set('longitude', String(lon))
    u.searchParams.set('current', 'us_aqi,pm2_5,pm10')
    u.searchParams.set('timezone', 'auto')
    const j = await getJson(u.href, { retries: 0, timeoutMs: 4000, ...fetchOpts })
    const c = j && j.current
    if (!c || c.us_aqi === undefined || c.us_aqi === null) return null
    const value = Math.round(Number(c.us_aqi))
    if (!Number.isFinite(value) || value <= 0 || value > 500) return null
    return {
      value,
      label: classifyAqi(value),
      pm25: Number.isFinite(Number(c.pm2_5)) ? Number(c.pm2_5) : null,
      pm10: Number.isFinite(Number(c.pm10)) ? Number(c.pm10) : null,
      source: 'open-meteo-aqi',
    }
  } catch {
    return null
  }
}
