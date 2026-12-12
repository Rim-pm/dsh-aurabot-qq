// 长期归档库：内容寻址去重 + 每日快照 + 定期合并(GC) + 整体导出。
//
// 与 backup.js 的全量快照互补：全量快照解决「短期出问题回档」，这里解决「从开始到现在持续保存，
// 换电脑时合成一个无冗余的整体备份」。
//
// 结构：
//   archive/objects/<sha256>      内容寻址对象，同内容只存一份 → 跨天、跨月天然去重
//   archive/snapshots/<日期>.json 每日快照清单：路径 → 对象哈希 + 大小 + mtime（纯元数据，很小）
//   archive/head.json              指向最新快照
//
// 一致性：记忆库用 captureMemoryBackup（BEGIN IMMEDIATE 加锁）在同一临界区取快照，
// 和全量备份完全一致，避免一半新一半旧。
//
// 合并：内容寻址本身已把「合并」做掉（同内容只一份）；compact 做的是垃圾回收，
// 清掉没有任何快照引用的孤儿对象（失败/中断留下的）。默认保留所有历史快照，即保留全部历史。
//
// 整体导出：按最新快照遍历对象库物化数据目录，复用 backup.js 的 writeBackupZip 打成标准 zip，
// 产出与全量备份格式一致，可直接走 stageRestore 恢复，不另写恢复链路。

import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { dataDir, dshHome } from './store.js'
import { captureMemoryBackup, MEMORY_FILES } from '../features/memory-store.js'
import { SCHEMA, sessionDirName, shouldSkip, writeBackupZip } from './backup.js'

const SOURCE_FILE = '.aurabot-source.json' // 市场模块标记文件：带它的 modules/<id> 只记名字不打包
const memoryPrefix = (rel) => rel.match(/^persona-data\/[^/]+\//)?.[0] || ''
const memoryRel = (rel) => rel.slice(memoryPrefix(rel).length)

const archiveDir = () => dataDir('archive')
const objectsDir = () => join(archiveDir(), 'objects')
const snapshotsDir = () => join(archiveDir(), 'snapshots')
const headFile = () => join(archiveDir(), 'head.json')

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex')

/** 递归收集数据目录下要归档的文件（跳过排除项、符号链接、市场模块目录）。 */
async function walkFiles(root, rel, out, market) {
  const dir = join(root, rel)
  let items
  try { items = await readdir(dir, { withFileTypes: true }) } catch { return }
  for (const item of items) {
    const childRel = rel ? rel + '/' + item.name : item.name
    if (shouldSkip(childRel) || item.isSymbolicLink()) continue
    if (item.isDirectory()) {
      if (/^modules\/[^/]+$/.test(childRel) && existsSync(join(root, childRel, SOURCE_FILE))) {
        market.push(item.name)
        continue
      }
      await walkFiles(root, childRel, out, market)
    } else if (item.isFile()) {
      out.push(childRel)
    }
  }
}

/** 读取对象库中的对象；不存在返回 null（导出时该条目会被跳过）。 */
async function readObject(hash) {
  try { return await readFile(join(objectsDir(), hash)) } catch { return null }
}

/** 写对象：同内容已存在就复用；否则原子写（临时文件 + 改名），避免留下半成品对象。 */
async function putObject(buf) {
  const hash = sha256(buf)
  const target = join(objectsDir(), hash)
  if (existsSync(target)) return { hash, reused: true }
  const tmp = join(objectsDir(), hash + '.tmp-' + randomUUID())
  await writeFile(tmp, buf)
  try {
    await rename(tmp, target)
  } catch (error) {
    // 并发下可能已被别的写入落好，或目标已存在：清掉临时文件，视为已有对象复用。
    await rm(tmp, { force: true }).catch(() => {})
    if (error.code !== 'EEXIST' && !existsSync(target)) throw error
  }
  return { hash, reused: false }
}

function statMtime(path) {
  try { return lstatSync(path).mtimeMs } catch { return 0 }
}

/**
 * 跑一次归档：扫描数据目录，把新增/变更文件按内容哈希存进对象库（未变更的直接复用），
 * 写当日快照并更新 head。返回 { date, files, objects, reused, bytes, skipped }。
 */
export async function runArchive({ version = '', workspaceDir = '', now = new Date(), onProgress = () => {} } = {}) {
  const root = dataDir()
  await mkdir(root, { recursive: true })
  await mkdir(objectsDir(), { recursive: true })
  await mkdir(snapshotsDir(), { recursive: true })

  const walked = []
  const market = []
  await walkFiles(root, '', walked, market)

  // 记忆库在同临界区取加锁快照：与全量备份一致，记忆快照失败必须让归档失败，不能留半个库。
  const memoryRoots = ['', ...new Set(walked.map((rel) => memoryPrefix(rel)).filter(Boolean))]
  const memory = new Map()
  for (const prefix of memoryRoots) {
    for (const [rel, buf] of captureMemoryBackup(join(root, prefix))) memory.set(prefix + rel, buf)
  }

  const files = []
  const skipped = []
  let objects = 0
  let reused = 0
  let bytes = 0
  let done = 0
  const total = walked.length
  for (const rel of walked) {
    const mr = memoryRel(rel)
    const isMemory = MEMORY_FILES.includes(mr)
    let data
    if (isMemory && memory.has(rel)) data = memory.get(rel)
    else {
      try { data = await readFile(join(root, rel)) } catch { skipped.push(rel); onProgress({ done: ++done, total }); continue }
    }
    const { hash, reused: wasReused } = await putObject(data)
    if (wasReused) reused++
    else objects++
    bytes += data.length
    files.push({ rel, hash, size: data.length, mtime: isMemory && memory.has(rel) ? now.getTime() : statMtime(join(root, rel)) })
    onProgress({ done: ++done, total })
    await new Promise((r) => setImmediate(r))
  }

  // DSH 工作区会话：和全量备份一样带上，换电脑能放回。
  const sessions = []
  if (workspaceDir && existsSync(dshHome())) {
    const sessionRel = 'sessions/' + sessionDirName(workspaceDir)
    const walkedSessions = []
    await walkFiles(dshHome(), sessionRel, walkedSessions, [])
    for (const rel of walkedSessions) {
      const full = join(dshHome(), rel)
      try {
        const data = await readFile(full)
        const { hash, reused: wasReused } = await putObject(data)
        if (wasReused) reused++
        else objects++
        bytes += data.length
        sessions.push({ rel: rel.slice(sessionRel.length + 1), hash, size: data.length, mtime: statMtime(full) })
      } catch { skipped.push(rel) }
    }
  }

  const date = now.toISOString().slice(0, 10)
  const snapshot = { schema: SCHEMA, app: 'aurabot', date, createdAt: now.toISOString(), version, workspaceDir, market, files, sessions, bytes, skipped }
  await writeFile(join(snapshotsDir(), date + '.json'), JSON.stringify(snapshot, null, 2))
  await writeFile(headFile(), JSON.stringify({ date, createdAt: now.toISOString() }, null, 2))
  return { date, files: files.length, sessions: sessions.length, objects, reused, bytes, skipped }
}

/** 读 head 指向的最新快照；没有返回 null。 */
export function latestSnapshot() {
  try {
    const head = JSON.parse(readFileSync(headFile(), 'utf8'))
    return JSON.parse(readFileSync(join(snapshotsDir(), head.date + '.json'), 'utf8'))
  } catch { return null }
}

/** 列出全部快照（按日期升序）。 */
export function listSnapshots() {
  try {
    return readdirSync(snapshotsDir()).filter((n) => /^\d{4}-\d{2}-\d{2}\.json$/.test(n)).map((n) => n.slice(0, 10)).sort()
  } catch { return [] }
}

/**
 * 合并（垃圾回收）：清掉没有任何快照引用的孤儿对象（失败/中断留下的半成品或过期残留）。
 * 内容寻址本身已去重，这里的合并不丢任何历史，默认保留所有快照。
 * 返回 { removed, kept }。
 */
export async function compactArchive() {
  await mkdir(objectsDir(), { recursive: true })
  const referenced = new Set()
  for (const date of listSnapshots()) {
    try {
      const snap = JSON.parse(await readFile(join(snapshotsDir(), date + '.json'), 'utf8'))
      for (const f of snap.files ?? []) referenced.add(f.hash)
      for (const s of snap.sessions ?? []) referenced.add(s.hash)
    } catch { /* 坏快照跳过，它的对象仍可能被别的快照引用 */ }
  }
  let removed = 0
  let kept = 0
  for (const name of readdirSync(objectsDir())) {
    if (!/^[a-f0-9]{64}$/.test(name)) continue // 临时文件等非对象不碰
    if (referenced.has(name)) { kept++; continue }
    await rm(join(objectsDir(), name), { force: true }).catch(() => {})
    removed++
  }
  return { removed, kept }
}

/**
 * 整体导出：按最新快照遍历对象库物化数据目录，打成标准备份 zip（格式与全量备份一致，
 * 可直接 stageRestore 恢复）。targetDir 默认 dataDir('backups')。
 * 返回 { file, name, files, bytes, skipped }。
 */
export async function exportArchive({ targetDir, version = '', now = new Date(), onProgress = () => {} } = {}) {
  const snap = latestSnapshot()
  if (!snap) throw new Error('归档库还没有快照，先跑一次归档')
  const root = dataDir()
  const dir = targetDir || dataDir('backups')
  await mkdir(dir, { recursive: true })
  const sources = [
    ...snap.files.map((f) => ({ name: 'data/' + f.rel, mtime: new Date(f.mtime), read: () => readObject(f.hash) })),
    ...snap.sessions.map((s) => ({ name: 'dsh-sessions/' + s.rel, mtime: new Date(s.mtime), read: () => readObject(s.hash) })),
  ]
  const stamp = now.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 13)
  const name = `aurabot-archive-${stamp}.zip`
  const target = join(dir, name)
  const result = await writeBackupZip(target, sources, ({ files, bytes, skipped }) => ({
    schema: SCHEMA, app: 'aurabot', version: version || snap.version || '',
    createdAt: now.toISOString(), configOnly: false,
    dataDir: root, home: homedir(), workspaceDir: snap.workspaceDir || '',
    market: snap.market || [], sessions: snap.sessions.length,
    platform: process.platform, files, bytes, skipped, excluded: [],
  }), { onProgress, now })
  return { file: target, name, ...result }
}

/** 归档库状态：对象数、快照数、占用、最新快照日期。 */
export function archiveStatus() {
  try {
    const objs = readdirSync(objectsDir()).filter((n) => /^[a-f0-9]{64}$/.test(n))
    let bytes = 0
    for (const n of objs) bytes += statSync(join(objectsDir(), n)).size
    const snaps = listSnapshots()
    let headDate = null
    try { headDate = JSON.parse(readFileSync(headFile(), 'utf8')).date } catch { /* 没有 head */ }
    return { objects: objs.length, bytes, snapshots: snaps.length, latest: snaps[snaps.length - 1] || null, headDate }
  } catch { return { objects: 0, bytes: 0, snapshots: 0, latest: null, headDate: null } }
}

/**
 * 挂载面板 `/archive/*` 路由并管理每日长期归档定时调度（从 host.js 收口出来，降低主入口体积）。
 * @returns {{ schedule: () => void, dispose: () => void }}
 */
export function mountArchiveRoutes({
  route,
  backupAction,
  readBody,
  getConfig,
  setConfig,
  mergeFromPanel,
  workspaceDirOf,
  openFolder,
  dataDir: dataDirFn = dataDir,
  version = '',
  alive = () => true,
  log,
  ops = {},
}) {
  const statusFn = ops.archiveStatus || archiveStatus
  const snapshotsFn = ops.listSnapshots || listSnapshots
  const runFn = ops.runArchive || runArchive
  const compactFn = ops.compactArchive || compactArchive
  const exportFn = ops.exportArchive || exportArchive

  let archiveJob = null // { running, done, total, error, result }
  let archiveTimer = null // 长期归档每日定时

  const schedule = () => {
    if (archiveTimer) { clearTimeout(archiveTimer); archiveTimer = null }
    const a = getConfig()?.backup?.archive
    if (!a?.autoRun || !alive()) return
    const [hh, mm] = String(a.time || '03:45').split(':').map(Number)
    const next = new Date()
    next.setHours(hh, mm, 0, 0)
    if (next.getTime() <= Date.now()) next.setDate(next.getDate() + 1)
    archiveTimer = setTimeout(() => {
      archiveTimer = null
      if (!alive() || archiveJob?.running) return
      runFn({ version, workspaceDir: workspaceDirOf(getConfig()) })
        .then((r) => log?.info?.(`定时长期归档完成：${r.date}，新增 ${r.objects} 个对象，复用 ${r.reused}`))
        .catch((error) => log?.error?.('定时长期归档失败：', error.message))
    }, next.getTime() - Date.now())
    archiveTimer.unref?.()
  }

  const dispose = () => {
    if (archiveTimer) { clearTimeout(archiveTimer); archiveTimer = null }
  }

  route('/archive/state', async () => {
    const cfg = getConfig()
    return {
      ok: true,
      job: archiveJob,
      status: statusFn(),
      snapshots: snapshotsFn(),
      config: { autoRun: cfg.backup?.archive?.autoRun === true, time: cfg.backup?.archive?.time || '03:45' },
    }
  })

  route('/archive/config', backupAction(async (req) => {
    const patch = { ...(await readBody(req)) }
    const next = setConfig(mergeFromPanel(getConfig(), { backup: { archive: { autoRun: patch.autoRun === true, time: String(patch.time || '03:45') } } }))
    log?.info?.(`长期归档设置已更新｜${next.backup.archive.autoRun ? '每天 ' + next.backup.archive.time + ' 自动归档' : '关'}`)
    return { ok: true, message: '存好了' }
  }))

  route('/archive/run', backupAction(async () => {
    if (archiveJob?.running) return { ok: false, message: '上一次归档还在跑' }
    archiveJob = { running: true, done: 0, total: 0 }
    runFn({ version, workspaceDir: workspaceDirOf(getConfig()), onProgress: (p) => { archiveJob = { ...archiveJob, ...p } } })
      .then((result) => {
        archiveJob = { running: false, result }
        log?.info?.(`长期归档完成：${result.date}，${result.files} 个文件，新增 ${result.objects} 个对象，复用 ${result.reused}`)
      })
      .catch((error) => {
        archiveJob = { running: false, error: error.message }
        log?.error?.('长期归档失败：', error.message)
      })
    return { ok: true, message: '开始归档了' }
  }))

  route('/archive/compact', backupAction(async () => {
    if (archiveJob?.running) return { ok: false, message: '上一次归档还在跑' }
    try {
      const r = await compactFn()
      log?.info?.(`归档合并完成：清掉 ${r.removed} 个孤儿对象，保留 ${r.kept} 个`)
      return { ok: true, message: `合并完成：清掉 ${r.removed} 个无引用的孤儿对象，保留 ${r.kept} 个` }
    } catch (error) { return { ok: false, message: error.message } }
  }))

  route('/archive/export', backupAction(async () => {
    if (archiveJob?.running) return { ok: false, message: '上一次归档还在跑' }
    archiveJob = { running: true, done: 0, total: 0 }
    try {
      const r = await exportFn({ version, onProgress: (p) => { archiveJob = { ...archiveJob, ...p } } })
      archiveJob = { running: false, result: r }
      log?.info?.(`整体导出完成：${r.name}，${r.files} 个文件`)
      return { ok: true, message: `已导出 ${r.name}（${r.files} 个文件），到备份文件夹可导入恢复`, file: r.name }
    } catch (error) {
      archiveJob = { running: false, error: error.message }
      return { ok: false, message: error.message }
    }
  }))

  route('/archive/open', backupAction(async () => openFolder(dataDirFn('backups'))))

  return { schedule, dispose }
}
