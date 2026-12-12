// 内容寻址归档存储：对象去重落盘、快照读写、GFS 淘汰、孤儿对象 GC 与按日期导出。
// 零宿主耦合，本机归档和家用电脑 Pull 端共用同一套对象库格式。

import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { planRetention } from './retention.mjs'
import { MEMORY_FILES, memoryRel, scanDataRoot, sha256Buffer } from './scanner.mjs'
import { SCHEMA, writeBackupZip } from './zip.mjs'

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const HASH_RE = /^[a-f0-9]{64}$/

export const objectsDirOf = (archiveDir) => join(archiveDir, 'objects')
export const snapshotsDirOf = (archiveDir) => join(archiveDir, 'snapshots')
export const headFileOf = (archiveDir) => join(archiveDir, 'head.json')

/** 解析归档根目录：留空回落 <dataRoot>/archive，兼容老版本默认路径。 */
export function resolveArchiveDir(dataRoot, customDir = '') {
  const raw = String(customDir || '').trim()
  if (!raw) return join(dataRoot, 'archive')
  return isAbsolute(raw) ? resolve(raw) : resolve(dataRoot, raw)
}

/** 计算 extraSkip：如果自定义归档目录设在 dataRoot 内部，归档时必须跳过它防递归。 */
export function extraSkipFor(dataRoot, archiveDir) {
  if (!dataRoot || !archiveDir) return []
  const rel = relative(resolve(dataRoot), resolve(archiveDir)).replace(/\\/g, '/')
  if (!rel || rel === '.' || rel.startsWith('..') || isAbsolute(rel)) return []
  return [rel]
}

export function hasObject(archiveDir, hash) {
  return HASH_RE.test(String(hash || '')) && existsSync(join(objectsDirOf(archiveDir), hash))
}

export async function readObject(archiveDir, hash) {
  if (!HASH_RE.test(String(hash || ''))) return null
  try { return await readFile(join(objectsDirOf(archiveDir), hash)) } catch { return null }
}

/** 原子写入对象：内容已存在直接复用；并发下改名遇 EEXIST 时清理临时文件并复用。 */
export async function putObject(archiveDir, buf, expectedHash = '') {
  const hash = sha256Buffer(buf)
  if (expectedHash && hash !== expectedHash) {
    throw new Error(`对象校验失败：期望 ${expectedHash.slice(0, 12)}，实际 ${hash.slice(0, 12)}`)
  }
  const objDir = objectsDirOf(archiveDir)
  const target = join(objDir, hash)
  if (existsSync(target)) return { hash, reused: true }
  await mkdir(objDir, { recursive: true })
  const tmp = join(objDir, hash + '.tmp-' + randomUUID())
  await writeFile(tmp, buf)
  try {
    await rename(tmp, target)
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => {})
    if (error.code !== 'EEXIST' && !existsSync(target)) throw error
  }
  return { hash, reused: false }
}

export function listSnapshots(archiveDir) {
  try {
    return readdirSync(snapshotsDirOf(archiveDir))
      .filter((n) => /^\d{4}-\d{2}-\d{2}\.json$/.test(n))
      .map((n) => n.slice(0, 10))
      .sort()
  } catch { return [] }
}

export function readSnapshot(archiveDir, date) {
  if (!DATE_RE.test(String(date || ''))) return null
  try {
    return JSON.parse(readFileSync(join(snapshotsDirOf(archiveDir), date + '.json'), 'utf8'))
  } catch { return null }
}

export function latestSnapshot(archiveDir) {
  try {
    const head = JSON.parse(readFileSync(headFileOf(archiveDir), 'utf8'))
    const snap = readSnapshot(archiveDir, head?.date)
    if (snap) return snap
  } catch { /* head 缺失或损坏时回退最新日期快照 */ }
  const dates = listSnapshots(archiveDir)
  return dates.length ? readSnapshot(archiveDir, dates[dates.length - 1]) : null
}

export async function writeSnapshot(archiveDir, snapshot) {
  await mkdir(objectsDirOf(archiveDir), { recursive: true })
  await mkdir(snapshotsDirOf(archiveDir), { recursive: true })
  const snapPath = join(snapshotsDirOf(archiveDir), snapshot.date + '.json')
  const tmpSnap = snapPath + '.tmp-' + randomUUID()
  await writeFile(tmpSnap, JSON.stringify(snapshot, null, 2))
  await rename(tmpSnap, snapPath)

  const dates = listSnapshots(archiveDir)
  const headDate = dates.length ? dates[dates.length - 1] : snapshot.date
  const headPath = headFileOf(archiveDir)
  const tmpHead = headPath + '.tmp-' + randomUUID()
  await writeFile(tmpHead, JSON.stringify({ date: headDate, createdAt: snapshot.createdAt }, null, 2))
  await rename(tmpHead, headPath)
}

/** 执行一次本机归档：扫描目录 → 新增/变更对象去重入库 → 落盘当日快照与 head。 */
export async function runArchive({
  dataRoot,
  archiveDir,
  dshHomeDir = '',
  workspaceDir = '',
  captureMemory = null,
  excludeMedia = false,
  version = '',
  now = new Date(),
  onProgress = () => {},
} = {}) {
  const extraSkip = extraSkipFor(dataRoot, archiveDir)
  const scanned = await scanDataRoot({
    dataRoot,
    dshHomeDir,
    workspaceDir,
    captureMemory,
    excludeMedia,
    extraSkip,
    hashFiles: false,
    now,
    onProgress: (p) => onProgress({ phase: 'scan', ...p }),
  })

  await mkdir(objectsDirOf(archiveDir), { recursive: true })
  await mkdir(snapshotsDirOf(archiveDir), { recursive: true })

  const files = []
  const sessions = []
  const skipped = [...scanned.skipped]
  let objects = 0
  let reused = 0
  let bytes = 0
  let done = 0
  const total = scanned.files.length + scanned.sessions.length

  for (const item of scanned.files) {
    const isMemory = MEMORY_FILES.includes(memoryRel(item.rel))
    let data
    if (isMemory && scanned.memoryBuffers.has(item.rel)) {
      data = scanned.memoryBuffers.get(item.rel)
    } else {
      try { data = await readFile(join(dataRoot, item.rel)) }
      catch { skipped.push(item.rel); onProgress({ done: ++done, total }); continue }
    }
    const { hash, reused: wasReused } = await putObject(archiveDir, data)
    if (wasReused) reused++
    else objects++
    bytes += data.length
    files.push({ rel: item.rel, hash, size: data.length, mtime: item.mtime })
    onProgress({ done: ++done, total })
    await new Promise((r) => setImmediate(r))
  }

  for (const item of scanned.sessions) {
    const full = join(dshHomeDir, scanned.sessionRel, item.rel)
    try {
      const data = await readFile(full)
      const { hash, reused: wasReused } = await putObject(archiveDir, data)
      if (wasReused) reused++
      else objects++
      bytes += data.length
      sessions.push({ rel: item.rel, hash, size: data.length, mtime: item.mtime })
    } catch {
      skipped.push(scanned.sessionRel + '/' + item.rel)
    }
    onProgress({ done: ++done, total })
    await new Promise((r) => setImmediate(r))
  }

  const date = now.toISOString().slice(0, 10)
  const snapshot = {
    schema: SCHEMA,
    app: 'aurabot',
    date,
    createdAt: now.toISOString(),
    version,
    workspaceDir,
    market: scanned.market,
    files,
    sessions,
    bytes,
    skipped,
  }
  await writeSnapshot(archiveDir, snapshot)
  return { date, files: files.length, sessions: sessions.length, objects, reused, bytes, skipped }
}

/** 孤儿对象垃圾回收：清掉没有任何快照引用的对象，返回 { removed, kept }。 */
export async function compactArchive(archiveDir) {
  await mkdir(objectsDirOf(archiveDir), { recursive: true })
  const referenced = new Set()
  for (const date of listSnapshots(archiveDir)) {
    const snap = readSnapshot(archiveDir, date)
    if (!snap) continue
    for (const f of snap.files ?? []) referenced.add(f.hash)
    for (const s of snap.sessions ?? []) referenced.add(s.hash)
  }
  let removed = 0
  let kept = 0
  for (const name of readdirSync(objectsDirOf(archiveDir))) {
    if (!HASH_RE.test(name)) continue
    if (referenced.has(name)) { kept++; continue }
    await rm(join(objectsDirOf(archiveDir), name), { force: true }).catch(() => {})
    removed++
  }
  return { removed, kept }
}

/** 按 GFS 留存策略淘汰旧快照并自动执行孤儿对象回收。 */
export async function pruneSnapshots(archiveDir, policy = {}) {
  const all = listSnapshots(archiveDir)
  const { keep, drop } = planRetention(all, policy)
  for (const date of drop) {
    await rm(join(snapshotsDirOf(archiveDir), date + '.json'), { force: true }).catch(() => {})
  }
  if (drop.length && keep.length) {
    const headDate = keep[keep.length - 1]
    const headSnap = readSnapshot(archiveDir, headDate)
    const headPath = headFileOf(archiveDir)
    const tmpHead = headPath + '.tmp-' + randomUUID()
    await writeFile(tmpHead, JSON.stringify({ date: headDate, createdAt: headSnap?.createdAt || new Date().toISOString() }, null, 2))
    await rename(tmpHead, headPath)
  }
  const gc = await compactArchive(archiveDir)
  return { keptSnapshots: keep.length, droppedSnapshots: drop, removedObjects: gc.removed, keptObjects: gc.kept }
}

/**
 * 整体导出：按指定日期（或最新快照）遍历对象库物化为标准备份 zip。
 * 产出的 zip 与核心 backup.js 格式完全一致，可直接走面板恢复。
 */
export async function exportArchive({
  archiveDir,
  targetDir,
  dataRoot = '',
  date = '',
  version = '',
  now = new Date(),
  onProgress = () => {},
} = {}) {
  let snap
  if (date) {
    if (!DATE_RE.test(String(date))) throw new Error('日期格式不对，需要 YYYY-MM-DD')
    snap = readSnapshot(archiveDir, date)
    if (!snap) throw new Error(`找不到 ${date} 的归档快照`)
  } else {
    snap = latestSnapshot(archiveDir)
    if (!snap) throw new Error('归档库还没有快照，先跑一次归档')
  }

  const dir = targetDir || join(archiveDir, 'exports')
  await mkdir(dir, { recursive: true })
  const sources = [
    ...(snap.files || []).map((f) => ({ name: 'data/' + f.rel, mtime: new Date(f.mtime), read: () => readObject(archiveDir, f.hash) })),
    ...(snap.sessions || []).map((s) => ({ name: 'dsh-sessions/' + s.rel, mtime: new Date(s.mtime), read: () => readObject(archiveDir, s.hash) })),
  ]
  const stamp = now.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 13)
  const name = date ? `aurabot-archive-${date.replace(/-/g, '')}-${stamp.slice(-4)}.zip` : `aurabot-archive-${stamp}.zip`
  const target = join(dir, name)
  const result = await writeBackupZip(target, sources, ({ files, bytes, skipped }) => ({
    schema: SCHEMA,
    app: 'aurabot',
    version: version || snap.version || '',
    createdAt: now.toISOString(),
    configOnly: false,
    dataDir: dataRoot,
    home: homedir(),
    workspaceDir: snap.workspaceDir || '',
    market: snap.market || [],
    sessions: (snap.sessions || []).length,
    platform: process.platform,
    files,
    bytes,
    skipped,
    excluded: [],
  }), { onProgress, now })
  return { file: target, name, date: snap.date, ...result }
}

/** 读取归档库摘要状态与快照明细（最新在前）。 */
export function archiveStatus(archiveDir) {
  try {
    mkdirSync(objectsDirOf(archiveDir), { recursive: true })
  } catch { /* 只读目录容错 */ }
  try {
    const objDir = objectsDirOf(archiveDir)
    const objs = existsSync(objDir) ? readdirSync(objDir).filter((n) => HASH_RE.test(n)) : []
    let bytes = 0
    for (const n of objs) {
      try { bytes += statSync(join(objDir, n)).size } catch { /* 并发清理中忽略 */ }
    }
    const dates = listSnapshots(archiveDir)
    let headDate = null
    try { headDate = JSON.parse(readFileSync(headFileOf(archiveDir), 'utf8')).date || null } catch { /* 无 head */ }
    const items = [...dates].reverse().map((d) => {
      const s = readSnapshot(archiveDir, d)
      return s
        ? { date: d, files: (s.files || []).length, sessions: (s.sessions || []).length, bytes: Number(s.bytes) || 0, createdAt: s.createdAt || '' }
        : { date: d, files: 0, sessions: 0, bytes: 0, createdAt: '' }
    })
    return { archiveDir, objects: objs.length, bytes, snapshots: dates.length, latest: dates[dates.length - 1] || null, headDate, items }
  } catch {
    return { archiveDir, objects: 0, bytes: 0, snapshots: 0, latest: null, headDate: null, items: [] }
  }
}
