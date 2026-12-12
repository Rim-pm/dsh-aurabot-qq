// 小本本（little-notes）的 App 开放接口数据层。
//
// 模块本身装在用户模块目录、只提供面板本地路由；这里按 docs/fork/MOBILE-APP-CONSOLE.md
// 的方案 B 做宿主适配：读写同一份 modules-data/little-notes/notes.json，社区模块一行不改。
// 逻辑与模块 index.mjs 的 add/trim/match 保持一致，避免 App 记的和面板记的长得不一样。

import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { randomBytes, createHash } from 'node:crypto'

export const KINDS = ['said', 'promise', 'fact', 'note']
export const KIND_LABEL = { said: '他说过', promise: '答应过', fact: '他的事', note: '随手记' }
export const DEFAULT_MAX = 500
export const DEFAULT_SETTINGS = { maxPerChat: DEFAULT_MAX, enabled: true, nightlyTidy: true, tidyHour: 23, dueRemind: true }

export function settingsOf(ext) {
  return { ...DEFAULT_SETTINGS, ...(ext || {}) }
}

export function capOf(value) {
  const n = Number(value)
  return Number.isFinite(n) && n >= 10 ? Math.floor(n) : DEFAULT_MAX
}

export function dayOf(at) {
  const t = new Date(at)
  const pad = (n) => String(n).padStart(2, '0')
  return `${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())}`
}

export function todayKey(now = new Date()) {
  return dayOf(now.getTime())
}

export function dueStateOf(due, today = todayKey()) {
  const s = String(due || '').trim()
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return ''
  if (s === today) return 'today'
  return s < today ? 'past' : 'future'
}

export function revOfRaw(raw) {
  return raw ? 'sha1:' + createHash('sha1').update(raw).digest('hex').slice(0, 16) : ''
}

export function readState(dir) {
  const p = join(dir, 'notes.json')
  let raw = ''
  try { if (existsSync(p)) raw = readFileSync(p, 'utf8') } catch (error) {}
  let db = {}
  try {
    const obj = JSON.parse(raw)
    if (obj && typeof obj === 'object' && !Array.isArray(obj)) db = obj
  } catch (error) {}
  return { db, rev: revOfRaw(raw) }
}

export function writeDb(dir, db) {
  mkdirSync(dir, { recursive: true })
  const raw = JSON.stringify(db, null, 2)
  writeFileSync(join(dir, 'notes.json'), raw, 'utf8')
  return revOfRaw(raw)
}

function newId() {
  return Date.now().toString(36) + randomBytes(2).toString('hex')
}

// 与模块 index.mjs 的 trim 完全一致：普通 → 标星 → locked 永不丢 → 刚写入的 protectId 永不丢。
export function trim(list, max, protectId) {
  if (list.length <= max) return list
  const over = list.length - max
  const free = (e) => !e.locked && e.id !== protectId
  const normals = list.filter((e) => free(e) && !e.important)
  const stars = list.filter((e) => free(e) && e.important)
  const dropFrom = normals.length >= over ? normals : normals.concat(stars)
  const drop = new Set(dropFrom.slice(0, over).map((e) => e.id))
  if (!drop.size) return list
  return list.filter((e) => !drop.has(e.id))
}

// 与模块 index.mjs 的 match 完全一致：关键词查正文/标签/关于谁，日期查写入日。
export function match(e, q = {}) {
  if (q.kind && e.kind !== q.kind) return false
  if (q.about) {
    const a = String(e.about || '')
    if (!(a.includes(q.about) || q.about.includes(a))) return false
  }
  if (q.day) {
    const d = dayOf(e.at)
    if (!d.startsWith(q.day)) return false
  }
  if (q.keyword) {
    const kw = q.keyword.toLowerCase()
    const hay = `${String(e.text || '')} ${(Array.isArray(e.tags) ? e.tags : []).join(' ')} ${String(e.about || '')}`.toLowerCase()
    if (!hay.includes(kw)) return false
  }
  return true
}

export function entryView(e, chatId, today = todayKey()) {
  const view = {
    id: e.id,
    chatId,
    at: e.at,
    kind: e.kind,
    kindLabel: KIND_LABEL[e.kind] || KIND_LABEL.note,
    text: e.text,
    about: e.about || '',
    tags: Array.isArray(e.tags) ? e.tags : [],
    important: e.important === true,
    locked: e.locked === true,
    due: e.due || '',
    deletedAt: e.deletedAt || null,
    remindAt: e.remindAt || null,
    // 模块本身没有 updatedAt；宿主写操作会补，QQ/模型侧写入不会，兜底用 at。
    updatedAt: e.updatedAt || e.at,
  }
  const dueState = dueStateOf(e.due, today)
  if (dueState) view.dueState = dueState
  return view
}

// 本子列表：只列 private:/group:，私聊在前，群本按最近活跃排。
export function notebookStats(db, { ownerName = '', labelOf = null } = {}) {
  const out = []
  for (const [chatId, list] of Object.entries(db)) {
    if (!chatId.startsWith('private:') && !chatId.startsWith('group:')) continue
    if (!Array.isArray(list)) continue
    const active = list.filter((e) => !e.deletedAt)
    const deleted = list.length - active.length
    const due = active.filter((e) => String(e.due || '').trim()).length
    const lastAt = active.reduce((m, e) => Math.max(m, Number(e.at) || 0), 0)
    const kind = chatId.startsWith('group:') ? 'group' : 'private'
    const label = kind === 'private'
      ? `和${ownerName || '主人'}的私聊`
      : (labelOf ? labelOf(chatId.slice(6)) : `群 ${chatId.slice(6).slice(-4)}`)
    out.push({
      chatId,
      kind,
      kindLabel: kind === 'group' ? '群聊' : '私聊',
      label,
      count: active.length,
      deleted,
      due,
      lastAt,
    })
  }
  out.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'private' ? -1 : 1
    return (b.lastAt - a.lastAt) || a.chatId.localeCompare(b.chatId)
  })
  return out
}

// 按 at 正序（旧在前），软删条目留在原位置；offset/total 都按过滤后的集合算。
export function listNotes(db, {
  chatId = '',
  keyword = '',
  kind = '',
  about = '',
  day = '',
  includeDeleted = false,
  limit = 40,
  offset = 0,
  today = todayKey(),
} = {}) {
  const list = Array.isArray(db[chatId]) ? db[chatId] : []
  const filtered = []
  for (let i = 0; i < list.length; i++) {
    const e = list[i]
    if (!includeDeleted && e.deletedAt) continue
    if (!match(e, { keyword, kind, about, day })) continue
    filtered.push({ e, i })
  }
  filtered.sort((a, b) => (a.e.at - b.e.at) || (a.i - b.i))
  const total = filtered.length
  const start = Math.max(0, Math.floor(Number(offset) || 0))
  const n = Math.max(1, Math.min(100, Math.floor(Number(limit) || 40)))
  const items = filtered.slice(start, start + n).map(({ e }) => entryView(e, chatId, today))
  return { items, total }
}

// 与面板 /add 同口径：about 缺省字面量「主人」，kind 非法落 note，tags 最多 6。
export function addNote(db, input, { max = DEFAULT_MAX } = {}) {
  const chatId = String(input?.chatId || '').trim()
  const text = String(input?.text || '').trim()
  if (!chatId || !text) return null
  const list = Array.isArray(db[chatId]) ? db[chatId] : (db[chatId] = [])
  const before = list.length
  const entry = {
    id: newId(),
    at: Date.now(),
    about: String(input.about || '').trim() || '主人',
    kind: KINDS.includes(input.kind) ? input.kind : 'note',
    text,
    tags: Array.isArray(input.tags) ? input.tags.map(String).filter(Boolean).slice(0, 6) : [],
    important: input.important === true,
    due: String(input.due || '').trim(),
  }
  list.push(entry)
  const trimmed = trim(list, capOf(max), entry.id)
  db[chatId] = trimmed
  return { entry, evicted: Math.max(0, before + 1 - trimmed.length) }
}

export function findEntry(db, chatId, id) {
  const list = Array.isArray(db[chatId]) ? db[chatId] : []
  return list.find((e) => e.id === id) || null
}

export function setDeleted(db, chatId, id, deleted) {
  const e = findEntry(db, chatId, id)
  if (!e) return null
  if (deleted) e.deletedAt = Date.now()
  else delete e.deletedAt
  e.updatedAt = Date.now()
  return e
}

export function togglePin(db, chatId, id) {
  const e = findEntry(db, chatId, id)
  if (!e) return null
  e.important = !e.important
  e.updatedAt = Date.now()
  return e
}

export function toggleLock(db, chatId, id) {
  const e = findEntry(db, chatId, id)
  if (!e) return null
  e.locked = !e.locked
  e.updatedAt = Date.now()
  return e
}
