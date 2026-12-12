import { existsSync } from 'node:fs'
import { join } from 'node:path'
import * as littleNotes from '../../features/little-notes-open.js'

export function mountLittleNotesAdapter(kit, deps) {
  const { open, openWrite } = kit
  const { getConfig, readBody, query, dataDir, mods, hub, log } = deps

  // 模块是社区模块，只提供面板本地路由；这里按 docs/fork/MOBILE-APP-CONSOLE.md 方案 B
  // 在宿主侧开 /open/app/little-notes/*，读写同一份 notes.json，社区模块一行不改。
  const littleNotesDir = () => dataDir('modules-data', 'little-notes')
  const littleNotesSettings = () => littleNotes.settingsOf(getConfig().ext?.['little-notes'])
  const littleNotesInstalled = () => ['index.mjs', 'index.js']
    .some((name) => existsSync(join(dataDir('modules'), 'little-notes', name)))
  const littleNotesOff = () => {
    const c = getConfig()
    if (c.modules?.['little-notes']?.enabled === false) return '小本本模块没加载'
    if (littleNotesSettings().enabled === false) return '小本本功能没开'
    if (!littleNotesInstalled()) return '小本本模块没装'
    if (!mods?.has?.('little-notes')) return '小本本模块没在运行'
    return ''
  }
  // 群名优先用 hub 缓存；取不到先用「群 后4位」，后台再 warm 一次（不阻塞 overview）。
  const littleNotesWarming = new Set()
  const littleNotesGroupLabel = (gid) => {
    const cached = hub?.groupNames?.get?.(gid)
    if (cached) return cached
    if (gid && !littleNotesWarming.has(gid)) {
      littleNotesWarming.add(gid)
      try {
        Promise.resolve(hub?.groupName?.(gid)).catch(() => {}).finally(() => littleNotesWarming.delete(gid))
      } catch (error) {
        littleNotesWarming.delete(gid)
      }
    }
    return `群 ${String(gid).slice(-4)}`
  }
  const littleNotesNotebooks = (db) => littleNotes.notebookStats(db, {
    ownerName: String(getConfig().ownerName || '主人'),
    labelOf: littleNotesGroupLabel,
  })
  const littleNotesDefaultChatId = (db) => {
    const owner = String(getConfig().ownerQQ || '')
    if (owner) return `private:${owner}`
    return Object.keys(db).find((id) => id.startsWith('private:')) || ''
  }
  const littleNotesInt = (value, fallback, min, max) => {
    const n = Math.floor(Number(value))
    if (!Number.isFinite(n)) return fallback
    return Math.max(min, Math.min(max, n))
  }
  const littleNotesBool = (value) => value === true || value === '1' || value === 'true' || value === 'yes'

  open('/app/little-notes/overview', async () => {
    const off = littleNotesOff()
    const settings = littleNotesSettings()
    const { db, rev } = littleNotes.readState(littleNotesDir())
    const notebooks = off ? [] : littleNotesNotebooks(db)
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

  open('/app/little-notes/notes', async (req) => {
    const off = littleNotesOff()
    if (off) return { ok: false, moduleOff: true, message: off }
    const q = query(req)
    const { db, rev } = littleNotes.readState(littleNotesDir())
    const chatId = String(q.chatId || '').trim() || littleNotesDefaultChatId(db)
    if (!chatId) return { ok: false, code: 400, message: '缺少 chatId' }
    const offset = littleNotesInt(q.offset, 0, 0, Number.MAX_SAFE_INTEGER)
    const { items, total } = littleNotes.listNotes(db, {
      chatId,
      keyword: String(q.q || '').trim(),
      kind: String(q.kind || '').trim(),
      about: String(q.about || '').trim(),
      day: String(q.day || '').trim(),
      includeDeleted: littleNotesBool(q.includeDeleted),
      limit: littleNotesInt(q.limit, 40, 1, 100),
      offset,
    })
    return { ok: true, items, total, hasMore: offset + items.length < total, rev }
  })

  const littleNotesWrite = (path, fn, { max = 30, bucket = 'little-notes:write' } = {}) => openWrite(path, fn, { max, bucket })
  const littleNotesBody = async (req) => {
    const b = await readBody(req)
    return b && typeof b === 'object' ? b : {}
  }
  const littleNotesConflict = (db, chatId, id, rev) => {
    const current = littleNotes.findEntry(db, chatId, id)
    const item = current ? littleNotes.entryView(current, chatId) : undefined
    return { ok: false, code: 409, message: '本子刚被别处改过', ...(item ? { item } : {}), rev }
  }
  const littleNotesEntryResult = (db, chatId, id, rev, patch = {}) => {
    const current = littleNotes.findEntry(db, chatId, id)
    return { ok: true, ...patch, rev, ...(current ? { item: littleNotes.entryView(current, chatId) } : {}) }
  }

  littleNotesWrite('/app/little-notes/add', async (req) => {
    const off = littleNotesOff()
    if (off) return { ok: false, moduleOff: true, message: off }
    const b = await littleNotesBody(req)
    const chatId = String(b.chatId || '').trim()
    const text = String(b.text || '').trim()
    if (!chatId) return { ok: false, code: 400, message: '缺少 chatId' }
    if (!text) return { ok: false, code: 400, message: '内容是空的' }
    const { db } = littleNotes.readState(littleNotesDir())
    const out = littleNotes.addNote(db, { ...b, chatId, text }, { max: littleNotesSettings().maxPerChat })
    if (!out) return { ok: false, code: 400, message: '内容是空的' }
    const rev = littleNotes.writeDb(littleNotesDir(), db)
    log.info(`[little-notes] App 记了一笔（${chatId}）`)
    return { ok: true, entry: littleNotes.entryView(out.entry, chatId), rev, evicted: out.evicted }
  }, { max: 20, bucket: 'little-notes:add' })

  const littleNotesEntryWrite = (path, mutate, patchOf) => littleNotesWrite(path, async (req) => {
    const off = littleNotesOff()
    if (off) return { ok: false, moduleOff: true, message: off }
    const b = await littleNotesBody(req)
    const chatId = String(b.chatId || '').trim()
    const id = String(b.id || '').trim()
    if (!chatId || !id) return { ok: false, code: 400, message: '缺少 chatId 或 id' }
    const { db, rev: currentRev } = littleNotes.readState(littleNotesDir())
    const sentRev = b.rev === undefined || b.rev === null ? '' : String(b.rev)
    if (sentRev && sentRev !== currentRev) return littleNotesConflict(db, chatId, id, currentRev)
    const entry = mutate(db, chatId, id)
    if (!entry) return { ok: false, code: 404, message: '没找到这条' }
    const rev = littleNotes.writeDb(littleNotesDir(), db)
    return littleNotesEntryResult(db, chatId, id, rev, patchOf ? patchOf(entry) : {})
  })

  littleNotesEntryWrite('/app/little-notes/delete', (db, chatId, id) => littleNotes.setDeleted(db, chatId, id, true), () => ({ gone: true }))
  littleNotesEntryWrite('/app/little-notes/restore', (db, chatId, id) => littleNotes.setDeleted(db, chatId, id, false), () => ({ gone: false }))
  littleNotesEntryWrite('/app/little-notes/pin', (db, chatId, id) => littleNotes.togglePin(db, chatId, id), (e) => ({ important: e.important === true }))
  littleNotesEntryWrite('/app/little-notes/lock', (db, chatId, id) => littleNotes.toggleLock(db, chatId, id), (e) => ({ locked: e.locked === true }))
}
