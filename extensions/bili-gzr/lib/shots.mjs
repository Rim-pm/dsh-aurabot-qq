// 截图库：抽帧时顺手把画面存下来，之后她自己发、或主人让她挑一张发出来。
// 存在模块专属目录 modules-data/bili-gzr/shots/：每张一个 jpg + 一个 index.json。
// 按 MD5 去重，只留最近 max 张，超了删最旧的。

import { createHash } from 'node:crypto'
import { unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ensureDir, existsSync, readJson, writeJson } from './util.mjs'

const validFile = (file) => typeof file === 'string' && /^[a-f0-9]{12}\.jpg$/.test(file)

export function loadShots(dir) {
  if (!dir) return { items: [] }
  const s = readJson(join(dir, 'index.json'), () => ({ items: [] }))
  return { items: s && Array.isArray(s.items) ? s.items.filter((i) => i && validFile(i.file)) : [] }
}

/** 截图文件在本机的绝对路径。 */
export function shotPath(dir, item) {
  return dir && validFile(item?.file) ? join(dir, item.file) : ''
}

/** 秒数 → mm:ss，给「看哪一张」和回话用。 */
export function clockOf(sec) {
  const n = Number.isFinite(Number(sec)) ? Math.max(0, Math.round(Number(sec))) : 0
  return `${Math.floor(n / 60)}:${String(n % 60).padStart(2, '0')}`
}

/** 挑一张：给了条件就按视频标题 / 备注匹配，匹配不到返回 null；不给条件就返回最近的一张。 */
export function pickShot(items, query = '') {
  const list = Array.isArray(items) ? items : []
  if (!list.length) return null
  const q = String(query || '').trim()
  if (!q) return list[0]
  let best = null
  let bestScore = 0
  for (const it of list) {
    const hay = [it.title || '', it.note || '']
    let s = 0
    for (const h of hay) {
      if (!h) continue
      if (h.includes(q)) s = Math.max(s, 10)
      else {
        const hit = [...q].filter((ch) => h.includes(ch)).length
        if (hit >= 2) s = Math.max(s, (hit / q.length) * 5)
      }
    }
    if (s > bestScore) { best = it; bestScore = s }
  }
  return bestScore >= 2 ? best : null
}

export function createShotStore({ dir, max = 300 } = {}) {
  const root = () => (typeof dir === 'function' ? dir() : dir)
  const indexFile = () => join(root(), 'index.json')
  const save = (s) => writeJson(indexFile(), s)
  const cap = () => {
    const v = typeof max === 'function' ? max() : max
    const n = Number(v)
    return Number.isFinite(n) && n > 0 ? Math.round(n) : 300
  }

  function put(buf, meta = {}) {
    try {
      const d = root()
      if (!d) return null
      const md5 = createHash('md5').update(buf).digest('hex').slice(0, 12)
      const s = loadShots(d)
      const exist = s.items.find((i) => i.md5 === md5)
      if (exist) {
        if (meta.title && !exist.title) exist.title = String(meta.title)
        if (meta.note && !exist.note) exist.note = String(meta.note)
        save(s)
        return exist
      }
      ensureDir(d)
      const file = md5 + '.jpg'
      writeFileSync(join(d, file), buf)
      const item = {
        md5,
        file,
        at: Date.now(),
        bytes: buf.length,
        bvid: String(meta.bvid || ''),
        title: String(meta.title || ''),
        sec: Number(meta.sec) || 0,
        note: String(meta.note || '').slice(0, 200),
      }
      s.items.unshift(item)
      while (s.items.length > cap()) {
        const out = s.items.pop()
        try { unlinkSync(join(d, out.file)) } catch {}
      }
      save(s)
      return item
    } catch {
      return null
    }
  }

  function list(query = '') {
    const items = loadShots(root()).items
    const q = String(query || '').trim()
    if (!q) return items
    return items.filter((i) => (i.title || '').includes(q) || (i.note || '').includes(q))
  }

  function trim() {
    const d = root()
    const s = loadShots(d)
    let n = 0
    while (s.items.length > cap()) {
      const out = s.items.pop()
      try { unlinkSync(join(d, out.file)) } catch {}
      n++
    }
    if (n) save(s)
    return n
  }

  function remove(file) {
    const name = String(file || '').trim()
    if (!name) return { ok: false, message: '没说要删哪张' }
    const d = root()
    const s = loadShots(d)
    const it = s.items.find((i) => i.file === name)
    if (!it) return { ok: false, message: '库里没有这张' }
    try { unlinkSync(shotPath(d, it)) } catch (error) {
      if (error.code !== 'ENOENT') return { ok: false, message: '截图没删掉：' + error.message }
    }
    s.items = s.items.filter((i) => i.file !== name)
    save(s)
    return { ok: true, message: `删掉了《${it.title || '截图'}》${clockOf(it.sec)} 那一张` }
  }

  function panel() {
    trim()
    return loadShots(root()).items.map((i) => ({ ...i, clock: clockOf(i.sec), limit: cap() }))
  }

  function panelPage({ limit = 25, offset = 0 } = {}) {
    trim()
    const all = loadShots(root()).items
    const start = Math.max(0, Math.trunc(Number(offset) || 0))
    const take = Math.min(200, Math.max(1, Math.trunc(Number(limit) || 25)))
    const items = all.slice(start, start + take).map((i) => ({ ...i, clock: clockOf(i.sec), limit: cap() }))
    return { items, total: all.length, hasMore: start + items.length < all.length }
  }

  return {
    put,
    list,
    trim,
    remove,
    panel,
    panelPage,
    pick: (query) => pickShot(list(), query),
    count: () => loadShots(root()).items.length,
    exists: (item) => Boolean(item && existsSync(shotPath(root(), item))),
    path: (item) => shotPath(root(), item),
    dir: root,
  }
}
