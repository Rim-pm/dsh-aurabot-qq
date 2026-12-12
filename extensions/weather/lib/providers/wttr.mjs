// wttr.in 备用天气源：WWO 天气码映射与统一快照构建。

import {
  CODE_TEXT,
  RAIN_CODES,
  SNOW_CODES,
  SEVERE_CODES,
  bjNow,
  dayKey,
  num,
  r0,
} from '../format.mjs'
import { getJson } from './http.mjs'

/** wttr.in WWO 天气码 → Open-Meteo WMO 近似映射，保持统一文案与建议逻辑。 */
export function mapWttrCode(raw) {
  const w = num(raw)
  if (w === 113) return 0
  if (w === 116) return 1
  if (w === 119) return 2
  if (w === 122) return 3
  if (w === 143 || w === 248 || w === 260) return 45
  if (w === 176 || w === 263 || w === 266 || w === 293 || w === 296 || w === 353) return 61
  if (w === 299 || w === 302 || w === 356) return 63
  if (w === 305 || w === 308 || w === 359) return 65
  if (w === 179 || w === 182 || w === 185 || w === 281 || w === 284 || w === 311 || w === 314) return 56
  if (w === 227 || w === 320 || w === 323 || w === 326 || w === 368) return 71
  if (w === 230 || w === 329 || w === 332 || w === 335 || w === 338 || w === 371) return 75
  if (w === 200 || w === 386 || w === 389 || w === 392 || w === 395) return 95
  return 2
}

export async function fetchWttr(name, fetchOpts) {
  const clean = String(name || '').trim()
  const url = `https://wttr.in/${encodeURIComponent(clean)}?format=j1&lang=zh`
  const j = await getJson(url, { retries: 0, ...fetchOpts })
  const cur = j && Array.isArray(j.current_condition) ? j.current_condition[0] : null
  const list = j && Array.isArray(j.weather) ? j.weather : []
  if (!cur || !list.length) throw new Error('备用天气源返回无效数据')

  const area = j.nearest_area && j.nearest_area[0]
  const resolvedCity = (area && area.areaName && area.areaName[0] && area.areaName[0].value) || clean
  const code = mapWttrCode(cur.weatherCode)
  const temp = num(cur.temp_C)
  const feels = num(cur.FeelsLikeC, temp)
  const humidity = cur.humidity !== undefined ? num(cur.humidity, null) : null
  const wind = num(cur.windspeedKmph)
  const zhDesc = cur.lang_zh && cur.lang_zh[0] && cur.lang_zh[0].value

  const days = list.slice(0, 5).map((d) => {
    const hourly = Array.isArray(d.hourly) ? d.hourly : []
    const pops = hourly.map((h) => num(h.chanceofrain))
    const mid = hourly[Math.floor(hourly.length / 2)] || {}
    const dc = mapWttrCode(mid.weatherCode || cur.weatherCode)
    return {
      date: String(d.date || ''),
      min: num(d.mintempC, temp),
      max: num(d.maxtempC, temp),
      pop: pops.length ? Math.max(...pops) : 0,
      code: dc,
      desc: CODE_TEXT[dc] || '天气不明',
      uvMax: d.uvIndex !== undefined ? num(d.uvIndex, null) : null,
    }
  })

  const today = days[0]
  const nowHour = bjNow().getUTCHours()
  const todayHourly = Array.isArray(list[0].hourly) ? list[0].hourly : []
  const upcomingPops = todayHourly
    .filter((h) => Math.floor(num(h.time) / 100) >= nowHour && Math.floor(num(h.time) / 100) <= nowHour + 6)
    .map((h) => num(h.chanceofrain))
  const pop6 = upcomingPops.length ? Math.max(...upcomingPops) : today.pop
  const rainNow = RAIN_CODES.has(code) || num(cur.precipMM) > 0.1
  const snowNow = SNOW_CODES.has(code)
  const severe = SEVERE_CODES.has(code) || wind >= 35 || today.max >= 35 || today.min <= 0

  return {
    at: Date.now(),
    day: dayKey(bjNow()),
    source: 'wttr',
    utcOffsetSeconds: 8 * 3600,
    city: resolvedCity || clean,
    admin: '',
    desc: zhDesc || CODE_TEXT[code] || '天气不明',
    code,
    temp,
    feels,
    humidity,
    uvMax: today.uvMax,
    min: today.min,
    max: today.max,
    pop: today.pop,
    pop6,
    pop3: pop6,
    rainWindow: null,
    days,
    wind,
    rainNow,
    snowNow,
    severe,
    tempDropTomorrow: days[1] ? r0(today.max - days[1].max) : 0,
  }
}
