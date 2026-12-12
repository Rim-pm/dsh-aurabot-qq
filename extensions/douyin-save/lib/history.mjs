// 本地轻量历史（最近 50 条）、今日保存计数与短时解析缓存。

import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs'
import { dirname } from 'node:path'

function atomicWriteJson(file, data) {
  mkdirSync(dirname(file), { recursive: true })
  const next = `${file}.next`
  writeFileSync(next, JSON.stringify(data), 'utf8')
  renameSync(next, file)
}

function readJson(file) {
  try {
    if (!existsSync(file)) return null
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

export function todayKey(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

/** 创建历史、今日计数与短时解析缓存存储。 */
export function createHistoryStore({ api, maxEntries = 50, cacheTtlMs = 5 * 60 * 1000, maxCache = 100 } = {}) {
  const statsFile = () => api.dataDir('douyin-saved.json')
  const historyFile = () => api.dataDir('history.json')
  const cache = new Map()

  const savedToday = () => {
    const cur = readJson(statsFile())
    return cur && cur.day === todayKey() ? Math.max(0, Number(cur.saved) || 0) : 0
  }

  const bumpSaved = () => {
    const day = todayKey()
    const cur = readJson(statsFile())
    const saved = (cur && cur.day === day ? Number(cur.saved) || 0 : 0) + 1
    try {
      atomicWriteJson(statsFile(), { day, saved })
    } catch (error) {
      api.log?.debug?.('今日保存计数没写下来：', error.message)
    }
    return saved
  }

  const readHistory = () => {
    const raw = readJson(historyFile())
    return Array.isArray(raw) ? raw : []
  }

  const record = (entry) => {
    const list = readHistory()
    const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
    const item = {
      id,
      at: Date.now(),
      action: String(entry.action || 'save'),
      platform: String(entry.platform || ''),
      kind: String(entry.kind || ''),
      contentId: String(entry.contentId || ''),
      url: String(entry.url || ''),
      title: String(entry.title || ''),
      author: String(entry.author || ''),
      cover: String(entry.cover || ''),
      durationMs: Number(entry.durationMs) || 0,
      chatId: String(entry.chatId || ''),
      ok: entry.ok !== false,
      summary: String(entry.summary || ''),
    }
    const next = [item, ...list].slice(0, Math.max(1, maxEntries))
    try {
      atomicWriteJson(historyFile(), next)
    } catch (error) {
      api.log?.debug?.('历史记录没写下来：', error.message)
    }
    return item
  }

  const list = (limit = maxEntries) => readHistory().slice(0, Math.max(1, Number(limit) || maxEntries))

  const get = (id) => readHistory().find((x) => x.id === String(id || '')) || null

  const clear = () => {
    try {
      atomicWriteJson(historyFile(), [])
    } catch {}
  }

  const getCached = (key) => {
    const k = String(key || '')
    const hit = cache.get(k)
    if (!hit) return null
    if (Date.now() - hit.at > cacheTtlMs) {
      cache.delete(k)
      return null
    }
    return hit.post
  }

  const setCached = (key, post) => {
    const k = String(key || '')
    if (!k || !post) return
    cache.set(k, { at: Date.now(), post })
    if (cache.size > maxCache) {
      cache.delete(cache.keys().next().value)
    }
  }

  const clearCache = () => cache.clear()

  return {
    savedToday,
    bumpSaved,
    record,
    list,
    get,
    clear,
    getCached,
    setCached,
    clearCache,
  }
}
