// Open-Meteo 数据源：地理编码（中文后缀兜底）与 5 日预报快照构建。

import {
  CODE_TEXT,
  RAIN_CODES,
  SNOW_CODES,
  SEVERE_CODES,
  localNow,
  dayKey,
  num,
  r0,
  slotOf,
} from '../format.mjs'
import { CityNotFoundError, getJson } from './http.mjs'

export const GEO_TTL_MS = 30 * 24 * 3600_000

const HAS_CJK = /[\u4e00-\u9fff]/
const CN_SUFFIX = /(?:特别行政区|自治区|市|省)$/

function pickGeoResult(results, query) {
  if (!Array.isArray(results) || !results.length) return null
  const q = query.trim().toLowerCase()
  const exact = results.find((r) => String((r && r.name) || '').trim().toLowerCase() === q)
  if (exact) return exact
  if (HAS_CJK.test(query)) {
    const cn = results
      .filter((r) => r && r.country_code === 'CN')
      .sort((a, b) => num(b.population) - num(a.population))
    if (cn.length) return cn[0]
  }
  return results[0]
}

/** 城市 → 经纬度，支持中文行政区后缀回退。 */
export async function locate(name, geo, saveGeo, fetchOpts) {
  const clean = String(name || '').trim()
  const key = clean.toLowerCase()
  const hit = geo[key]
  if (hit && Date.now() - num(hit.at) < GEO_TTL_MS) return hit

  const queryOne = async (q) => {
    const url = 'https://geocoding-api.open-meteo.com/v1/search?name=' +
      encodeURIComponent(q) + '&count=5&language=zh&format=json'
    const j = await getJson(url, fetchOpts)
    return pickGeoResult(j && j.results, q)
  }

  let r = await queryOne(clean)
  if (!r) {
    const stripped = clean.replace(CN_SUFFIX, '').trim()
    if (stripped && stripped !== clean) r = await queryOne(stripped)
  }
  if (!r) throw new CityNotFoundError(`找不到「${clean}」这个城市`)

  const item = {
    at: Date.now(),
    name: r.name || clean,
    admin: r.admin1 || '',
    lat: r.latitude,
    lon: r.longitude,
  }
  geo[key] = item
  if (typeof saveGeo === 'function') saveGeo(geo)
  return item
}

function detectRainWindow(hours, pops, precips, startIdx) {
  if (!hours.length || (!pops.length && !precips.length)) return null
  const startDate = String(hours[startIdx] || '').slice(0, 10)
  const segments = []
  let cur = null
  for (let i = startIdx; i < hours.length; i++) {
    const t = String(hours[i] || '')
    if (startDate && !t.startsWith(startDate)) break
    const hour = Number(t.slice(11, 13))
    if (!Number.isFinite(hour)) continue
    const pop = num(pops[i])
    const mm = num(precips[i])
    if (pop >= 40 || mm > 0.1) {
      if (!cur || hour !== cur.endHour + 1) {
        if (cur) segments.push(cur)
        cur = { startHour: hour, endHour: hour, peakPop: pop }
      } else {
        cur.endHour = hour
        cur.peakPop = Math.max(cur.peakPop, pop)
      }
    } else if (cur) {
      segments.push(cur)
      cur = null
    }
  }
  if (cur) segments.push(cur)
  if (!segments.length) return null

  segments.sort((a, b) => (b.peakPop - a.peakPop) || (a.startHour - b.startHour))
  const best = segments[0]
  const slot = slotOf(best.startHour)
  const label = best.startHour === best.endHour
    ? `${slot} ${best.startHour} 点左右`
    : `${slot} ${best.startHour}~${best.endHour} 点`
  return { ...best, label }
}

export function buildSnapshot(j, g, requestedName) {
  const c = j.current || {}
  const d = j.daily || {}
  const h = j.hourly || {}
  const utcOffsetSeconds = Number.isFinite(Number(j.utc_offset_seconds)) ? Number(j.utc_offset_seconds) : 8 * 3600
  const temp = num(c.temperature_2m)
  const feels = num(c.apparent_temperature, temp)
  const code = num(c.weather_code)
  const humidity = c.relative_humidity_2m !== undefined && c.relative_humidity_2m !== null
    ? num(c.relative_humidity_2m, null)
    : null

  const times = Array.isArray(d.time) ? d.time : []
  const days = times.map((date, i) => {
    const dc = num(d.weather_code && d.weather_code[i], code)
    const uv = d.uv_index_max && d.uv_index_max[i] !== undefined ? num(d.uv_index_max[i], null) : null
    return {
      date: String(date || ''),
      min: num(d.temperature_2m_min && d.temperature_2m_min[i], temp),
      max: num(d.temperature_2m_max && d.temperature_2m_max[i], temp),
      pop: num(d.precipitation_probability_max && d.precipitation_probability_max[i]),
      code: dc,
      desc: CODE_TEXT[dc] || '天气不明',
      uvMax: uv,
    }
  })

  const today = days[0] || { date: '', min: temp, max: temp, pop: 0, code, desc: CODE_TEXT[code] || '天气不明', uvMax: null }
  const hourKey = String(c.time || '').slice(0, 13)
  const hours = Array.isArray(h.time) ? h.time : []
  const pops = Array.isArray(h.precipitation_probability) ? h.precipitation_probability : []
  const precips = Array.isArray(h.precipitation) ? h.precipitation : []
  let idx = hours.findIndex((t) => String(t).startsWith(hourKey))
  if (idx < 0) idx = 0

  let pop6 = 0
  let pop3 = 0
  for (let i = idx; i < idx + 6; i++) {
    const p = num(pops[i])
    pop6 = Math.max(pop6, p)
    if (i < idx + 3) pop3 = Math.max(pop3, p)
  }

  const wind = num(c.wind_speed_10m)
  const rainNow = RAIN_CODES.has(code) || num(c.precipitation) > 0.1
  const snowNow = SNOW_CODES.has(code)
  const severe = SEVERE_CODES.has(code) || wind >= 35 || today.max >= 35 || today.min <= 0
  const tempDropTomorrow = days[1] ? r0(today.max - days[1].max) : 0

  return {
    at: Date.now(),
    day: dayKey(localNow(Date.now(), utcOffsetSeconds)),
    source: 'open-meteo',
    utcOffsetSeconds,
    city: g.name || requestedName,
    admin: g.admin || '',
    desc: CODE_TEXT[code] || '天气不明',
    code,
    temp,
    feels,
    humidity,
    uvMax: today.uvMax,
    min: today.min,
    max: today.max,
    pop: today.pop,
    pop6,
    pop3,
    rainWindow: detectRainWindow(hours, pops, precips, idx),
    days,
    wind,
    rainNow,
    snowNow,
    severe,
    tempDropTomorrow,
  }
}

export async function fetchOpenMeteo(name, geo, saveGeo, fetchOpts) {
  const g = await locate(name, geo, saveGeo, fetchOpts)
  const u = new URL('https://api.open-meteo.com/v1/forecast')
  u.searchParams.set('latitude', String(g.lat))
  u.searchParams.set('longitude', String(g.lon))
  u.searchParams.set('current', 'temperature_2m,apparent_temperature,relative_humidity_2m,precipitation,weather_code,wind_speed_10m')
  u.searchParams.set('daily', 'temperature_2m_max,temperature_2m_min,precipitation_probability_max,weather_code,uv_index_max')
  u.searchParams.set('hourly', 'precipitation_probability,precipitation,weather_code')
  u.searchParams.set('timezone', 'auto')
  u.searchParams.set('forecast_days', '5')
  const j = await getJson(u.href, fetchOpts)
  return buildSnapshot(j, g, name)
}
