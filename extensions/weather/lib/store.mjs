// 存储层：原子 JSON 读写、状态/地理编码 LRU(64)/默认城市磁盘缓存。

import { readFileSync, writeFileSync, renameSync } from 'node:fs'
import { num } from './format.mjs'

export const GEO_MAX_ENTRIES = 64

export function loadJson(file, fallback) {
  try {
    const v = JSON.parse(readFileSync(file, 'utf8'))
    return v && typeof v === 'object' ? v : fallback
  } catch {
    return fallback
  }
}

export function saveJsonAtomic(file, data) {
  const tmp = `${file}.tmp`
  try {
    writeFileSync(tmp, JSON.stringify(data, null, 2))
    renameSync(tmp, file)
    return true
  } catch {
    return false
  }
}

function pruneGeo(geo, maxEntries = GEO_MAX_ENTRIES) {
  const entries = Object.entries(geo)
  if (entries.length <= maxEntries) return
  entries.sort((a, b) => num(a[1] && a[1].at) - num(b[1] && b[1].at))
  const drop = entries.length - maxEntries
  for (let i = 0; i < drop; i++) delete geo[entries[i][0]]
}

/** 创建天气扩展本地存储，零宿主 API 依赖。 */
export function createWeatherStore({ dataDir, geoMaxEntries = GEO_MAX_ENTRIES }) {
  const stateFile = dataDir('state.json')
  const geoFile = dataDir('geo.json')
  const cacheFile = dataDir('cache.json')

  const state = loadJson(stateFile, {})
  const geo = loadJson(geoFile, {})

  return {
    state,
    geo,
    saveState() {
      return saveJsonAtomic(stateFile, state)
    },
    saveGeo() {
      pruneGeo(geo, geoMaxEntries)
      return saveJsonAtomic(geoFile, geo)
    },
    readDiskCache() {
      return loadJson(cacheFile, null)
    },
    writeDiskCache(entry) {
      return saveJsonAtomic(cacheFile, entry)
    },
  }
}
