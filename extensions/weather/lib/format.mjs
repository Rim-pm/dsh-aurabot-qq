// 天气时间、穿衣/带伞策略、文本格式化与命令参数解析。

export const CODE_TEXT = {
  0: '晴', 1: '晴间多云', 2: '多云', 3: '阴',
  45: '有雾', 48: '有雾',
  51: '毛毛雨', 53: '毛毛雨', 55: '毛毛雨',
  56: '冻雨', 57: '冻雨',
  61: '小雨', 63: '中雨', 65: '大雨',
  66: '冻雨', 67: '冻雨',
  71: '小雪', 73: '中雪', 75: '大雪', 77: '雪粒',
  80: '阵雨', 81: '阵雨', 82: '强阵雨',
  85: '阵雪', 86: '阵雪',
  95: '雷阵雨', 96: '雷阵雨伴冰雹', 99: '雷阵雨伴冰雹',
}

export const RAIN_CODES = new Set([51, 53, 55, 56, 57, 61, 63, 65, 66, 67, 80, 81, 82, 95, 96, 99])
export const SNOW_CODES = new Set([71, 73, 75, 77, 85, 86])
export const SEVERE_CODES = new Set([56, 57, 65, 66, 67, 75, 82, 95, 96, 99])
export const WEEK = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']

const WIND_DIRS = ['北风', '东北风', '东风', '东南风', '南风', '西南风', '西风', '西北风']
const BEAUFORT_LIMITS = [1, 5, 11, 19, 28, 38, 49, 61, 74, 88, 102, 117]

const pad2 = (n) => String(n).padStart(2, '0')
export const num = (v, fallback = 0) => (Number.isFinite(Number(v)) ? Number(v) : fallback)
export const r0 = (v) => Math.round(num(v))

/** 角度（0~360°）→ 8 方位中文风向；缺失返回空串。 */
export function windDirection(deg) {
  if (deg === null || deg === undefined || deg === '' || !Number.isFinite(Number(deg))) return ''
  const norm = ((Number(deg) % 360) + 360) % 360
  return WIND_DIRS[Math.round(norm / 45) % 8]
}

/** 风速（km/h）→ 蒲福风力等级。 */
export function beaufortScale(kmh) {
  const v = Math.max(0, num(kmh))
  let level = 12
  for (let i = 0; i < BEAUFORT_LIMITS.length; i++) {
    if (v <= BEAUFORT_LIMITS[i]) {
      level = i
      break
    }
  }
  const label = level === 0 ? '无风' : (level <= 2 ? '微风' : `${level} 级`)
  return { level, label }
}

/** 生成本地化风力简报；风小且无明显阵风时返回空串，避免刷屏。 */
export function formatWindText(windKmh, windDirDeg = null, windGustKmh = null) {
  const w = num(windKmh)
  const g = windGustKmh !== null && windGustKmh !== undefined ? num(windGustKmh) : 0
  if (w < 20 && g < 39) return ''
  const dir = windDirection(windDirDeg) || '风'
  const bf = beaufortScale(w)
  let text = `${dir} ${bf.label}`
  if (g >= 39) {
    const gbf = beaufortScale(g)
    if (gbf.level > bf.level) text += `（阵风 ${gbf.level} 级）`
  }
  return text
}

/** 判断当前实况是否属于突发恶劣天气（强天气码或大风/强阵风；日常冬夏极温不归入突变恶劣天气）。 */
export function isSevereWeather(s) {
  if (!s) return false
  const wind = num(s.wind)
  const gust = s.windGust !== null && s.windGust !== undefined ? num(s.windGust) : 0
  return SEVERE_CODES.has(num(s.code, -1)) || wind >= 35 || gust >= 50
}

/** 过滤可见预警（群聊/非主人场景剔除主人隐私区县 scope='district' 预警）。 */
export function visibleWarnings(s, allowDistrict = true) {
  const list = Array.isArray(s && s.warnings) ? s.warnings : []
  if (allowDistrict) return list
  return list.filter((w) => w && w.scope !== 'district')
}

/** 生成极简预警摘要行（最多展示 2 条，超过追加「等 N 项」）。 */
export function formatWarningsLine(warnings) {
  if (!Array.isArray(warnings) || !warnings.length) return ''
  const top = warnings.slice(0, 2).map((w) => `${w.type || '气象'}${w.levelText || '预警'}`)
  const more = warnings.length > 2 ? ` 等 ${warnings.length} 项` : ''
  return `预警：${top.join('、')}${more}`
}

/** 格式化空气质量摘要；缺失或无效返回空串。 */
export function formatAqiText(aqi) {
  if (!aqi || !Number.isFinite(Number(aqi.value)) || Number(aqi.value) <= 0) return ''
  const val = Math.round(Number(aqi.value))
  const label = aqi.label || (val <= 50 ? '优' : val <= 100 ? '良' : val <= 150 ? '轻度污染' : val <= 200 ? '中度污染' : val <= 300 ? '重度污染' : '严重污染')
  if (val <= 100) return `空气${label}`
  return `空气${label}（AQI ${val}）`
}

/** 北京时间（宿主时区不一定是 +8，统一按 UTC+8 算）。 */
export const bjNow = (ms = Date.now()) => new Date(Number(ms) + 8 * 3600_000)

/** 按目标城市 UTC 偏移算当地时间；缺失偏移时退回北京时间。 */
export const localNow = (ms = Date.now(), utcOffsetSeconds = 8 * 3600) => {
  const offset = Number.isFinite(Number(utcOffsetSeconds)) ? Number(utcOffsetSeconds) : 8 * 3600
  return new Date(Number(ms) + offset * 1000)
}

export const dayKey = (d) => `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`
export const minutesOf = (d) => d.getUTCHours() * 60 + d.getUTCMinutes()
export const hhmm = (d) => `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}`

export function slotOf(h) {
  if (h < 5) return '深夜'
  if (h < 8) return '早上'
  if (h < 11) return '上午'
  if (h < 13) return '中午'
  if (h < 17) return '下午'
  if (h < 19) return '傍晚'
  if (h < 23) return '晚上'
  return '深夜'
}

/** 「11月5日 周四 早上」——不带分钟，系统提示词不容易因为时间抖动而失效。 */
export function dayText(d = bjNow()) {
  return `${d.getUTCMonth() + 1}月${d.getUTCDate()}日 ${WEEK[d.getUTCDay()]} ${slotOf(d.getUTCHours())}`
}

/** 主动问候用的完整时间（带分钟）。 */
export function nowText(d = bjNow()) {
  return `${dayText(d)} ${hhmm(d)}`
}

/** 每天固定的随机偏移：同一天重启也不会变。 */
export function hash32(s) {
  let h = 2166136261
  for (const ch of String(s)) {
    h ^= ch.codePointAt(0)
    h = Math.imul(h, 16777619)
  }
  return h >>> 0
}

export function parseHM(s, fallback) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(s || '').trim())
  if (!m) return fallback
  const v = Number(m[1]) * 60 + Number(m[2])
  return v >= 0 && v < 1440 ? v : fallback
}

/** 傍晚以后聊的是明天：夜里再拿「今天」的温度和降雨去建议穿衣，就驴唇不对马嘴了。 */
export function dayOf(s, now = localNow(Date.now(), s && s.utcOffsetSeconds)) {
  const tomorrow = now.getUTCHours() >= 18
  const list = Array.isArray(s.days) ? s.days : []
  const raw = (tomorrow ? list[1] : list[0]) || list[0] || null
  const code = raw ? raw.code : s.code
  return {
    tomorrow,
    label: tomorrow ? '明天' : '今天',
    desc: (raw && raw.desc) || CODE_TEXT[code] || s.desc,
    min: raw ? raw.min : s.min,
    max: raw ? raw.max : s.max,
    pop: raw ? raw.pop : s.pop,
    uvMax: raw && raw.uvMax !== undefined ? raw.uvMax : (s.uvMax ?? null),
    code,
  }
}

/** 体感温度 → 穿几件；仅在明显越界时补 1~2 条提醒，平时保持精简。 */
export function outfit(s, day = dayOf(s)) {
  const f = day.tomorrow ? (num(day.min) + num(day.max)) / 2 : num(s.feels, s.temp)
  let base
  if (f >= 26) base = '一件短袖'
  else if (f >= 22) base = '一件短袖或薄长袖'
  else if (f >= 18) base = '一件长袖'
  else if (f >= 14) base = '两件：长袖 + 薄外套'
  else if (f >= 9) base = '两件：毛衣或卫衣 + 外套'
  else if (f >= 3) base = '三件：保暖内衣 + 毛衣 + 大衣'
  else base = '三件起步：保暖内衣 + 毛衣 + 羽绒服'

  const extra = []
  if (num(day.max) - num(day.min) >= 9) extra.push(`早晚温差 ${r0(day.max - day.min)} 度，带件能脱的`)
  if (!day.tomorrow && (num(s.wind) >= 25 || num(s.windGust) >= 45)) extra.push('风有点大，外套挑防风的')

  const isRainDay = RAIN_CODES.has(day.code) || num(day.pop) >= 50
  if (day.uvMax !== null && day.uvMax !== undefined && num(day.uvMax) >= 7 && !isRainDay) {
    extra.push('紫外线较强，注意防晒')
  }
  if (num(day.max) >= 35) extra.push('天气偏热，注意防暑补水')
  else if (num(day.min) <= 0) extra.push('气温偏低，注意保暖防滑')

  if (!day.tomorrow && s.humidity !== null && s.humidity !== undefined) {
    const hum = num(s.humidity)
    if (hum >= 85 && num(s.temp) >= 24) extra.push('湿度偏高，体感偏闷')
    else if (hum > 0 && hum <= 25) extra.push('空气偏干，多喝水')
  }

  if (!day.tomorrow && s.aqi && num(s.aqi.value) > 100) {
    const av = num(s.aqi.value)
    if (av >= 151) extra.push('空气污染较重，出门戴口罩')
    else extra.push('空气一般，敏感的话戴个口罩')
  }

  const notes = extra.slice(0, 2)
  return `穿${base}${notes.length ? '；' + notes.join('；') : ''}`
}

/** 带不带伞。pct 是面板里设的「提醒带伞」阈值。 */
export function umbrella(s, day = dayOf(s), now = localNow(Date.now(), s && s.utcOffsetSeconds), pct = 40) {
  if (!day.tomorrow) {
    if (s.snowNow) return '外面在下雪，带伞，路上慢点'
    if (s.rainNow) return '外面在下雨，出门记得带伞'
  }
  // 上午看全天 + 接下来 6 小时；下午以后只看接下来 6 小时，别拿早上已经下过的雨吓人
  const morning = now.getUTCHours() < 12
  const p = day.tomorrow ? num(day.pop) : (morning ? Math.max(num(day.pop), num(s.pop6)) : num(s.pop6))
  const t = Math.max(0, Math.min(100, num(pct, 40)))
  const when = day.tomorrow ? '明天' : ''
  const win = !day.tomorrow && s.rainWindow && s.rainWindow.label ? `（主要在${s.rainWindow.label}）` : ''
  if (p >= Math.min(95, t + 30)) return `${when}大概率下雨${win}，带伞`
  if (p >= t) return `${when}可能会下雨${win}，带把伞保险`
  if (p >= Math.max(10, t - 20)) return `${when}雨不一定下，带把折叠伞也行`
  return '不用带伞'
}

export function advice(s, day = dayOf(s), pct = 40, now = localNow(Date.now(), s && s.utcOffsetSeconds)) {
  return `出门：${umbrella(s, day, now, pct)}；${outfit(s, day)}`
}

export function tomorrowHint(s) {
  const list = Array.isArray(s.days) ? s.days : []
  if (list.length < 2) return ''
  const today = list[0]
  const next = list[1]
  const drop = r0(num(today.max) - num(next.max))
  const minDrop = r0(num(today.min) - num(next.min))
  const severeNext = SEVERE_CODES.has(next.code)
  const notes = []
  if (drop >= 5) notes.push(`比今天降温 ${drop}℃`)
  else if (minDrop >= 6) notes.push(`明早最低温降 ${minDrop}℃`)
  if (severeNext) notes.push(`有${next.desc || CODE_TEXT[next.code] || '强天气'}`)
  if (!notes.length) return ''
  return `明天提示：${next.desc || CODE_TEXT[next.code] || ''} ${r0(next.min)}~${r0(next.max)}℃（${notes.join('，')}）`
}

function formatDateTag(dateStr) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr || ''))
  if (!m) return String(dateStr || '')
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])))
  return `${Number(m[2])}月${Number(m[3])}日 ${WEEK[d.getUTCDay()]}`
}

/** 给工具 / 命令 / 预览看的一小段。 */
export function formatPlain(s, pct = 40, place = '', opts = {}) {
  const now = opts.now || localNow(Date.now(), s && s.utcOffsetSeconds)
  const day = dayOf(s, now)
  const where = place || s.city
  const allowDistrict = opts.allowDistrict !== false
  const staleTag = s.stale && s.at ? `（缓存于 ${hhmm(localNow(s.at, s.utcOffsetSeconds))}）` : ''
  const aqiText = formatAqiText(s.aqi)
  const aqiTag = aqiText ? ` · ${aqiText}` : ''
  const windText = !day.tomorrow ? formatWindText(s.wind, s.windDir, s.windGust) : ''
  const wind = windText ? `，${windText}` : ''
  const lines = [
    `${where}：现在${s.desc}，${r0(s.temp)}℃（体感 ${r0(s.feels)}℃）${aqiTag}${staleTag}`,
    `${day.label} ${r0(day.min)}~${r0(day.max)}℃，降雨概率 ${r0(day.pop)}%${wind}`,
    advice(s, day, pct, now),
  ]
  const warnLine = formatWarningsLine(visibleWarnings(s, allowDistrict))
  if (warnLine) lines.push(warnLine)
  const hint = !day.tomorrow ? tomorrowHint(s) : ''
  if (hint) lines.push(hint)

  const maxDays = Math.max(1, Math.min(7, num(opts.days, 1)))
  if (maxDays > 1 && Array.isArray(s.days) && s.days.length > 1) {
    const slice = s.days.slice(0, maxDays)
    lines.push('未来几天：')
    for (const d of slice) {
      const label = formatDateTag(d.date)
      const desc = d.desc || CODE_TEXT[d.code] || '天气不明'
      lines.push(`· ${label || '次日'} ${desc} ${r0(d.min)}~${r0(d.max)}℃，降水 ${r0(d.pop)}%`)
    }
  }
  return lines.join('\n')
}

/** 进系统提示词的那一段：像她自己刚看了眼手机，不是数据播报。 */
export function contextBlock(s, pct = 40, place = '', now = localNow(Date.now(), s && s.utcOffsetSeconds)) {
  const day = dayOf(s, now)
  const where = place || s.city
  const lines = [
    '【你手机上的天气】',
    `${where} · 现在${s.desc} · ${r0(s.temp)}℃（体感 ${r0(s.feels)}℃）`,
    `${day.label} ${r0(day.min)}~${r0(day.max)}℃，降雨概率 ${r0(day.pop)}%`,
    advice(s, day, pct, now),
  ]
  const warnLine = formatWarningsLine(visibleWarnings(s, true))
  if (warnLine) lines.push(warnLine)
  if (s.aqi && num(s.aqi.value) > 100) {
    lines.push(formatAqiText(s.aqi))
  }
  if (!day.tomorrow && Array.isArray(s.days) && s.days[1]) {
    const next = s.days[1]
    const nextDesc = next.desc || CODE_TEXT[next.code] || '天气不明'
    const drop = r0(num(s.days[0].max) - num(next.max))
    const dropText = drop >= 5 ? `（比今天降温 ${drop}℃）` : ''
    lines.push(`明天：${nextDesc} ${r0(next.min)}~${r0(next.max)}℃${dropText}`)
  }
  lines.push('（你刚查到的。他要是说早、或者问出门穿什么，就顺口提一句带不带伞、穿几件；别照念、别列条目）')
  return lines.join('\n')
}

/** 天气查不到时的兜底早安，别让主动问候变成哑巴。 */
export function fallbackGreeting(s, pct = 40, place = '') {
  if (!s) return '早呀～新的一天，起来了吗'
  const day = dayOf(s)
  const where = place || s.city
  return `早呀～${day.label}${where}${day.desc}，${r0(day.min)}~${r0(day.max)}度，${umbrella(s, day, localNow(Date.now(), s.utcOffsetSeconds), pct)}，${outfit(s, day)}。`
}

/** 解析 /天气 命令参数，提取城市名与预报天数（1~7）。 */
export function parseCommandArgs(arg) {
  let raw = String(arg || '').trim()
  if (!raw) return { city: '', days: 1 }

  let days = 1
  const tailNum = /(?:^|\s)(\d+)\s*天?$/.exec(raw)
  if (tailNum) {
    days = Math.max(1, Math.min(7, Number(tailNum[1])))
    raw = raw.slice(0, tailNum.index).trim()
  } else {
    const kwMatch = /(?:^|\s)(未来几天|未来|多日|几天|一周|下周|周末|后天|大后天|明天)$/.exec(raw)
    if (kwMatch) {
      const kw = kwMatch[1]
      if (kw === '明天') days = 2
      else if (kw === '后天') days = 3
      else if (kw === '大后天' || kw === '周末') days = 4
      else if (kw === '一周' || kw === '下周') days = 7
      else days = 5
      raw = raw.slice(0, kwMatch.index).trim()
    }
  }
  return { city: raw, days }
}
