// 小本本开放接口路由：挂载 /little-notes/*（读写 modules-data/little-notes/notes.json）。

import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import * as littleNotes from './little-notes-data.mjs'

export function mountLittleNotesRoutes(kit, api, { modulesDataRoot, dataRoot } = {}) {
  const { open, openWrite, readBody, query } = kit
  const baseDataDir = api.dataDir()
  const modDataRoot = modulesDataRoot || dirname(baseDataDir)
  const rootDir = dataRoot || dirname(modDataRoot)

  const notesDir = () => join(modDataRoot, 'little-notes')
  const notesSettings = () => littleNotes.settingsOf(api.config?.()?.ext?.['little-notes'])
  const notesInstalled = () => ['index.mjs', 'index.js']
    .some((name) => existsSync(join(rootDir, 'modules', 'little-notes', name)))

  const notesOff = () => {
    const c = api.config?.() || {}
    if (c.modules?.['little-notes']?.enabled === false) return '小本本模块没加载'
    if (notesSettings().enabled === false) return '小本本功能没开'
    if (!notesInstalled()) return '小本本模块没装'
    if (!api.has?.('little-notes')) return '小本本模块没在运行'
    return ''
  }

  const warming = new Set()
  const hub = api.core?.hub
  const groupLabel = (gid) => {
    const cached = hub?.groupNames?.get?.(gid)
    if (cached) return cached
    if (gid && !warming.has(gid)) {
      warming.add(gid)
      try {
        Promise.resolve(hub?.groupName?.(gid)).catch(() => {}).finally(() => warming.delete(gid))
      } catch {
        warming.delete(gid)
      }
    }
    return `群 ${String(gid).slice(-4)}`
  }

  const notebooksOf = (db) => littleNotes.notebookStats(db, {
    ownerName: String(api.config?.()?.ownerName || '主人'),
    labelOf: groupLabel,
  })

  const defaultChatId = (db) => {
    const owner = String(api.config?.()?.ownerQQ || '')
    if (owner) return `private:${owner}`
    return Object.keys(db).find((id) => id.startsWith('private:')) || ''
  }

  const intOf = (value, fallback, min, max) => {
    const n = Math.floor(Number(value))
    if (!Number.isFinite(n)) return fallback
    return Math.max(min, Math.min(max, n))
  }
  const boolOf = (value) => value === true || value === '1' || value === 'true' || value === 'yes'

  open('/little-notes/overview', async () => {
    const off = notesOff()
    const settings = notesSettings()
    const { db, rev } = littleNotes.readState(notesDir())
    const notebooks = off ? [] : notebooksOf(db)
    return {
      ok: true,
      enabled: !off,
      moduleOff: Boolean(off),
      ...(off ? { reason: off } : {}),
      settings: {
        maxPerChat: settings.maxPerChat,
        nightlyTidy: settings.nightlyTidy !== false,
        tidyHour: settings.tidyHour,
        dueRemind: settings.dueRemind !== false,
      },
      notebooks,
      total: notebooks.reduce((n, item) => n + item.count, 0),
      rev,
    }
  })

  open('/little-notes/notes', async (req) => {
    const off = notesOff()
    if (off) return { ok: false, moduleOff: true, message: off }
    const q = query(req)
    const { db, rev } = littleNotes.readState(notesDir())
    const chatId = String(q.chatId || '').trim() || defaultChatId(db)
    if (!chatId) return { ok: false, code: 400, message: '缺少 chatId' }
    const offset = intOf(q.offset, 0, 0, Number.MAX_SAFE_INTEGER)
    const { items, total } = littleNotes.listNotes(db, {
      chatId,
      keyword: String(q.q || '').trim(),
      kind: String(q.kind || '').trim(),
      about: String(q.about || '').trim(),
      day: String(q.day || '').trim(),
      includeDeleted: boolOf(q.includeDeleted),
      limit: intOf(q.limit, 40, 1, 100),
      offset,
    })
    return { ok: true, items, total, hasMore: offset + items.length < total, rev }
  })

  const writeRoute = (path, fn, { max = 30, bucket = 'little-notes:write' } = {}) => openWrite(path, fn, { max, bucket })
  const bodyObj = async (req) => {
    const b = await readBody(req)
    return b && typeof b === 'object' ? b : {}
  }
  const conflictOf = (db, chatId, id, rev) => {
    const current = littleNotes.findEntry(db, chatId, id)
    const item = current ? littleNotes.entryView(current, chatId) : undefined
    return { ok: false, code: 409, message: '本子刚被别处改过', ...(item ? { item } : {}), rev }
  }
  const entryResult = (db, chatId, id, rev, patch = {}) => {
    const current = littleNotes.findEntry(db, chatId, id)
    return { ok: true, ...patch, rev, ...(current ? { item: littleNotes.entryView(current, chatId) } : {}) }
  }

  writeRoute('/little-notes/add', async (req) => {
    const off = notesOff()
    if (off) return { ok: false, moduleOff: true, message: off }
    const b = await bodyObj(req)
    const chatId = String(b.chatId || '').trim()
    const text = String(b.text || '').trim()
    if (!chatId) return { ok: false, code: 400, message: '缺少 chatId' }
    if (!text) return { ok: false, code: 400, message: '内容是空的' }
    const { db } = littleNotes.readState(notesDir())
    const out = littleNotes.addNote(db, { ...b, chatId, text }, { max: notesSettings().maxPerChat })
    if (!out) return { ok: false, code: 400, message: '内容是空的' }
    const rev = littleNotes.writeDb(notesDir(), db)
    api.log?.info?.(`[little-notes] App 记了一笔（${chatId}）`)
    return { ok: true, entry: littleNotes.entryView(out.entry, chatId), rev, evicted: out.evicted }
  }, { max: 20, bucket: 'little-notes:add' })

  const entryWrite = (path, mutate, patchOf) => writeRoute(path, async (req) => {
    const off = notesOff()
    if (off) return { ok: false, moduleOff: true, message: off }
    const b = await bodyObj(req)
    const chatId = String(b.chatId || '').trim()
    const id = String(b.id || '').trim()
    if (!chatId || !id) return { ok: false, code: 400, message: '缺少 chatId 或 id' }
    const { db, rev: currentRev } = littleNotes.readState(notesDir())
    const sentRev = b.rev === undefined || b.rev === null ? '' : String(b.rev)
    if (sentRev && sentRev !== currentRev) return conflictOf(db, chatId, id, currentRev)
    const entry = mutate(db, chatId, id)
    if (!entry) return { ok: false, code: 404, message: '没找到这条' }
    const rev = littleNotes.writeDb(notesDir(), db)
    return entryResult(db, chatId, id, rev, patchOf ? patchOf(entry) : {})
  })

  entryWrite('/little-notes/delete', (db, chatId, id) => littleNotes.setDeleted(db, chatId, id, true), () => ({ gone: true }))
  entryWrite('/little-notes/restore', (db, chatId, id) => littleNotes.setDeleted(db, chatId, id, false), () => ({ gone: false }))
  entryWrite('/little-notes/pin', (db, chatId, id) => littleNotes.togglePin(db, chatId, id), (e) => ({ important: e.important === true }))
  entryWrite('/little-notes/lock', (db, chatId, id) => littleNotes.toggleLock(db, chatId, id), (e) => ({ locked: e.locked === true }))
}
