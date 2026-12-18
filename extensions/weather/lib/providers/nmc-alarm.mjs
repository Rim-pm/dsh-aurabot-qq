// 中央气象台官方实时预警接入：按省拉取并执行「区县 -> 地市 -> 省」三级穿透匹配，失败静默降级。

import { getJson } from './http.mjs'
import { normalizeProvince, stripCitySuffix, stripDistrictSuffix } from './cn-geo.mjs'

const LEVEL_MAP = {
  红色: { level: '红', severity: 4 },
  橙色: { level: '橙', severity: 3 },
  黄色: { level: '黄', severity: 2 },
  蓝色: { level: '蓝', severity: 1 },
}

const TITLE_RE = /^(.*?)气象台发布(.+?)(红色|橙色|黄色|蓝色)预警信号/

/** 解析单条中央气象台预警记录。 */
export function parseNmcAlarmItem(item, forceLevel = '') {
  if (!item || typeof item !== 'object') return null
  const id = String(item.alertid || item.id || '').trim()
  const title = String(item.title || '').trim()
  if (!id && !title) return null

  const m = TITLE_RE.exec(title)
  const issuer = m ? m[1].trim() : ''
  const type = m ? m[2].trim() : ''
  const levelText = m ? `${m[3]}色` : ''
  const lvInfo = LEVEL_MAP[levelText] || { level: '', severity: 1 }

  const adcodeMatch = /^(\d{6})/.exec(id)
  const adcode = adcodeMatch ? adcodeMatch[1] : ''

  let rawLevel = forceLevel || ''
  if (!rawLevel) {
    if (adcode.endsWith('0000')) rawLevel = 'province'
    else if (adcode.endsWith('00')) rawLevel = 'city'
    else if (adcode) rawLevel = 'county'
    else if (/(?:区|县|旗|自治县|特区)$/.test(issuer)) rawLevel = 'county'
    else if (/(?:市|州|盟|地区)$/.test(issuer)) rawLevel = 'city'
    else rawLevel = 'province'
  }

  return {
    id: id || title,
    title,
    type: type || '气象灾害',
    level: lvInfo.level,
    levelText: levelText || '预警',
    severity: lvInfo.severity,
    issuer,
    adcode,
    rawLevel,
    issuedAt: String(item.issuetime || '').trim(),
  }
}

/** 从发证机关里提取末段区县名并去除后缀，便于精确比对区县本级预警。 */
function extractIssuerCountyShort(issuer) {
  const s = String(issuer || '').trim()
  if (!s) return ''
  const m = /(?:省|自治区|市|州|盟|地区)([^省市州盟]+?(?:新区|区|县|市|旗))$/.exec(s)
  const tail = m ? m[1] : s
  return stripDistrictSuffix(tail)
}

/**
 * 按「区县 -> 地市 -> 省」三级穿透匹配预警，严格防止同省其他无关市/县误报。
 */
export function matchWarnings(items, { province = '', city = '', district = '' } = {}) {
  if (!Array.isArray(items) || !items.length) return []
  const prov = normalizeProvince(province)
  const cityShort = stripCitySuffix(city)
  const cityDistShort = stripDistrictSuffix(city)
  const distShort = stripDistrictSuffix(district)

  const byId = new Map()
  for (const w of items) {
    if (!w || !w.id) continue
    const issuer = w.issuer || w.title || ''
    let scope = ''

    if (w.rawLevel === 'province') {
      if (prov && issuer.includes(prov)) scope = 'province'
    } else if (w.rawLevel === 'city') {
      if (cityShort && issuer.includes(cityShort)) scope = 'city'
    } else {
      const issuerCounty = extractIssuerCountyShort(issuer)
      // 显式查询目标就是区县（例如用户直接查「肥西」或「朝阳区」）
      if (cityDistShort && cityDistShort !== cityShort && issuerCounty && issuerCounty === cityDistShort) {
        scope = 'city'
      } else if (cityDistShort && issuerCounty && issuerCounty === cityDistShort) {
        scope = 'city'
      } else if (distShort && issuerCounty && issuerCounty === distShort) {
        // 属于主人隐私区/街道设置；需确保不命中明确属于其他地级市的同名区县
        if (!cityShort || issuer.includes(cityShort) || !/市/.test(issuer.slice(0, Math.max(0, issuer.length - distShort.length - 1)))) {
          scope = 'district'
        }
      }
    }

    if (!scope) continue
    const prev = byId.get(w.id)
    if (!prev || prev.scope === 'district') {
      byId.set(w.id, {
        id: w.id,
        title: w.title,
        type: w.type,
        level: w.level,
        levelText: w.levelText,
        severity: w.severity,
        issuer: w.issuer,
        issuedAt: w.issuedAt,
        scope,
      })
    }
  }

  return [...byId.values()]
    .sort((a, b) => (b.severity - a.severity) || String(b.issuedAt).localeCompare(String(a.issuedAt)))
    .slice(0, 5)
}

/** 创建带 15 分钟按省缓存与并发去重的中央气象台预警拉取器。 */
export function createNmcAlarmFetcher({ fetchOpts = {}, ttlMs = 15 * 60_000 } = {}) {
  const provCache = new Map()
  const inflight = new Map()

  async function fetchProvinceItems(province) {
    const prov = normalizeProvince(province)
    if (!prov) return []
    const hit = provCache.get(prov)
    if (hit && Date.now() - hit.at < ttlMs) return hit.items

    const existing = inflight.get(prov)
    if (existing) return existing

    const p = (async () => {
      try {
        const url = `https://www.nmc.cn/rest/findAlarm?pageNo=1&pageSize=100&signaltype=&signallevel=&province=${encodeURIComponent(prov)}`
        const j = await getJson(url, { retries: 0, timeoutMs: 4000, ...fetchOpts })
        const data = j && j.data
        if (!data || typeof data !== 'object') return []
        const list = Array.isArray(data.page && data.page.list) ? data.page.list : []
        const provList = Array.isArray(data.provinceAlarms) ? data.provinceAlarms : []
        const items = []
        for (const raw of provList) {
          const parsed = parseNmcAlarmItem(raw, 'province')
          if (parsed) items.push(parsed)
        }
        for (const raw of list) {
          const parsed = parseNmcAlarmItem(raw)
          if (parsed) items.push(parsed)
        }
        provCache.set(prov, { at: Date.now(), items })
        return items
      } catch {
        return []
      }
    })().finally(() => {
      if (inflight.get(prov) === p) inflight.delete(prov)
    })

    inflight.set(prov, p)
    return p
  }

  async function fetchWarnings({ province = '', city = '', district = '' } = {}) {
    const prov = normalizeProvince(province)
    if (!prov) return []
    const items = await fetchProvinceItems(prov)
    return matchWarnings(items, { province: prov, city, district })
  }

  return { fetchProvinceItems, fetchWarnings }
}
