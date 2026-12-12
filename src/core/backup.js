// 一键备份：把数据目录打成一个 zip，换电脑时导入，下次启动替换。
//
// 恢复不能在运行中做：插件内存里的配置和状态随时会写回去，把刚恢复的文件盖掉。所以导入只解到
// .restore/，启动时在读配置之前才换上去，被换掉的文件挪到 backups/pre-restore-*/，随时能找回。

import { randomUUID } from 'node:crypto'
import { open, mkdir, readdir, rename, rm } from 'node:fs/promises'
import { constants, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { crc32, deflateRawSync, inflateRawSync } from 'node:zlib'
import { homedir } from 'node:os'
import { join, parse, relative } from 'node:path'
import { dataDir, dshHome } from './store.js'
import { captureMemoryBackup, MEMORY_FILES } from '../features/memory-store.js'

const MANIFEST = 'aurabot-backup.json'
export const SCHEMA = 1
const MAX_ZIP = 0xfffffff0 // 没做 zip64：超过 4GB 明确报错，不生成坏文件
const MAX_FILE = 2 ** 31 - 1 // Buffer 和 readFile 的边界
const DEFLATE_MAX = 64 * 1024 * 1024
const MAX_EXPANDED = 8 * 1024 ** 3
const MAX_DIRECTORY = 32 * 1024 ** 2
const MAX_MANIFEST = 8 * 1024 ** 2
const STORE_EXT = /\.(png|jpe?g|gif|webp|mp3|mp4|m4a|ogg|opus|webm|zip|7z|rar|pth|index|onnx|safetensors)$/i

/**
 * 不进备份的东西。logs、缓存没有价值；edge-profile 是浏览器资料，登录态绑定这台电脑，
 * 带过去也用不了。市场模块不打包，恢复后按名单重新下载。
 */
// archive 是长期归档库（内容寻址），自身不进备份，避免递归
const SKIP = ['backups', '.restore', '.restore-sessions', '.restore-pending.json', '.restore-modules.json', 'logs', 'tmp', 'voice-cache', 'archive-cache', 'douyin/edge-profile', 'archive']
// 仅配置备份：媒体不进包，但保留体积很小的聊天流水和当前工作区 DSH 会话
const CONFIG_ONLY_SKIP = ['imagegen', 'stickers', 'bili-shots', 'douyin', 'video-out']
// 记忆库在根目录（数据归属人格），其他人格的在 persona-data/<id>/，两处一样对待
const memoryPrefix = (rel) => rel.match(/^persona-data\/[^/]+\//)?.[0] || ''
const memoryRel = (rel) => rel.slice(memoryPrefix(rel).length)
/** 判断某个相对路径是否不进备份（archive.js 复用同一套排除规则）。 */
export function shouldSkip(rel) {
  return SKIP.some((s) => rel === s || rel.startsWith(s + '/')) || rel.split('/').includes('node_modules') || rel.endsWith('.tmp') || memoryRel(rel) === 'memory.sqlite-shm' || memoryRel(rel).startsWith('memory.sqlite.migrating')
}
const skipped = shouldSkip

// 旧版生活推进的暂存可能仍在数据目录。只在导出时排除，历史归档仍可导入。
const LIFE_UUID = '[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}'
const LEGACY_LIFE_TEMP = [
  new RegExp(`^modules-data/life-advance/state-v2\\.json(?:\\.before-restore\\.(?:seq-)?\\d+-${LIFE_UUID}\\.bak)?\\.tmp-${LIFE_UUID}$`, 'u'),
  new RegExp(`^life-advance\\.state-v2\\.stage\\.${LIFE_UUID}\\.[a-f0-9]{64}\\.[a-f0-9]{64}$`, 'u'),
  /^life-advance\.state-v2\.aborted$/u,
]

const fileId = (st) => [st.dev, st.ino, st.birthtimeNs].join(':')
// Windows 可能在重用文件名时沿用旧创建时间，移动前后只比对卷和文件编号。
const sameRenamedFile = (before, after) => before.dev === after.dev && before.ino === after.ino
const unsafePath = (rel) => new Error('不安全或已变化的备份路径：' + rel)

function dataBoundary(path) {
  const root = realpathSync.native(path)
  const info = lstatSync(root, { bigint: true })
  if (!info.isDirectory()) throw unsafePath(path)
  return { root, id: fileId(info) }
}

function checkPath(base, rel, { directory = false, create = false } = {}) {
  if (rel ? !safeName(rel) : !directory) throw unsafePath(rel)
  const root = lstatSync(base.root, { bigint: true })
  if (!root.isDirectory() || fileId(root) !== base.id || relative(base.root, realpathSync.native(base.root))) {
    throw unsafePath(rel)
  }
  const parts = rel ? rel.split('/') : []
  const target = join(base.root, ...parts)
  const ids = [base.id]
  let path = base.root
  let info = root
  for (const [index, part] of parts.entries()) {
    path = join(path, part)
    const isDir = directory || index < parts.length - 1
    info = lstatSync(path, { bigint: true, throwIfNoEntry: false })
    if (!info && create && isDir) {
      try { mkdirSync(path) } catch (error) { if (error.code !== 'EEXIST') throw error }
      info = lstatSync(path, { bigint: true })
    }
    if (!info) return { path: target, info: null, key: null }
    if (isDir ? !info.isDirectory() : !info.isFile()) throw unsafePath(rel)
    ids.push(fileId(info))
  }
  if (relative(path, realpathSync.native(path))) throw unsafePath(rel)
  return { path, info, key: ids.join('/'), parentKey: ids.slice(0, -1).join('/') }
}

async function walk(base, rel, out, skippedFiles, market = [], extraSkip = [], parentKey, prefixLength = 0) {
  const dir = checkPath(base, rel, { directory: true })
  if (!dir.info || (parentKey && dir.parentKey !== parentKey)) throw unsafePath(rel)
  const items = await readdir(dir.path, { withFileTypes: true })
  if (checkPath(base, rel, { directory: true }).key !== dir.key) throw unsafePath(rel)
  for (const item of items) {
    const path = rel ? rel + '/' + item.name : item.name
    const entryName = path.slice(prefixLength)
    if (skipped(entryName) || extraSkip.some((s) => entryName === s || entryName.startsWith(s + '/')) || item.isSymbolicLink()) continue
    try {
      if (item.isDirectory()) {
        if (/^modules\/[^/]+$/.test(entryName) && checkPath(base, path + '/' + SOURCE_FILE).info) {
          market.push(item.name)
          continue
        }
        await walk(base, path, out, skippedFiles, market, extraSkip, dir.key, prefixLength)
      } else if (item.isFile()) {
        const entry = checkPath(base, path)
        if (!entry.info || entry.parentKey !== dir.key) throw unsafePath(path)
        out.push({ rel: path, key: entry.key, id: fileId(entry.info) })
      }
    } catch {
      skippedFiles.push(entryName)
    }
  }
}

async function readBackupFile(base, entry) {
  const verify = () => {
    const actual = checkPath(base, entry.rel)
    if (actual.key !== entry.key) throw unsafePath(entry.rel)
    return actual.path
  }
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
  const file = await open(verify(), flags)
  try {
    const before = await file.stat({ bigint: true })
    if (!before.isFile() || fileId(before) !== entry.id) throw unsafePath(entry.rel)
    verify()
    if (before.size > BigInt(MAX_FILE)) throw new Error('备份文件过大')
    const data = Buffer.allocUnsafe(Number(before.size))
    let pos = 0
    while (pos < data.length) {
      const { bytesRead } = await file.read(data, pos, data.length - pos, pos)
      if (!bytesRead) throw unsafePath(entry.rel)
      pos += bytesRead
    }
    const after = await file.stat({ bigint: true })
    if (before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) {
      throw unsafePath(entry.rel)
    }
    verify()
    return { data, mtime: before.mtime }
  } finally { await file.close() }
}

// 比对只读 CRC，不把大文件整个读进内存；前后核对身份，避免读到被替换/改写的文件。
async function readCrc(base, entry) {
  const verify = () => {
    const actual = checkPath(base, entry.rel)
    if (actual.key !== entry.key) throw unsafePath(entry.rel)
    return actual.path
  }
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
  const file = await open(verify(), flags)
  try {
    const before = await file.stat({ bigint: true })
    if (!before.isFile() || fileId(before) !== entry.id) throw unsafePath(entry.rel)
    verify()
    const buf = Buffer.allocUnsafe(1024 * 1024)
    let checksum = 0
    let position = 0
    for (;;) {
      const { bytesRead } = await file.read(buf, 0, buf.length, position)
      if (!bytesRead) break
      checksum = crc32(buf.subarray(0, bytesRead), checksum)
      position += bytesRead
    }
    const after = await file.stat({ bigint: true })
    if (before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) {
      throw unsafePath(entry.rel)
    }
    verify()
    return { crc: checksum >>> 0, size: Number(before.size) }
  } finally { await file.close() }
}

const backupsDir = () => dataDir('backups')
// 一次性快照必须放在数据目录之外：测试把整个 aurabot 目录删掉时，快照不能跟着没。
export const snapshotDir = () => process.env.AURABOT_SNAPSHOT_DIR || join(dshHome(), 'aurabot-snapshots')
const stageDir = () => dataDir('.restore')
const sessionStage = () => dataDir('.restore-sessions')
const pendingFile = () => dataDir('.restore-pending.json')
const modulesFile = () => dataDir('.restore-modules.json')
const SOURCE_FILE = '.aurabot-source.json'

/** DSH 存会话的目录名：工作区路径里的分隔符换成 -，其余特殊字符写成 ~十六进制。 */
export function sessionDirName(cwd) {
  const body = [...String(cwd).replace(/[\\/]+$/, '')].map((ch) => {
    if (/[\\/:]/.test(ch)) return '-'
    return /[A-Za-z0-9._-]/.test(ch) ? ch : '~' + ch.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')
  }).join('').replace(/-{2,}/g, '-')
  return `--${body}--`
}

function safeName(name) {
  if (!name || name.includes('\\') || name.includes('\0') || name.startsWith('/') || /^[a-zA-Z]:/.test(name)) return false
  return name.split('/').every((seg) => seg && seg !== '.' && seg !== '..'
    && (process.platform !== 'win32' || (!/[<>:"|?*\x00-\x1f]|[ .]$/u.test(seg)
      && !/^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/iu.test(seg))))
}

const dosTime = (d) => ({ time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1), date: ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate() })

function localHeader(entry) {
  const name = Buffer.from(entry.name)
  const h = Buffer.alloc(30)
  h.writeUInt32LE(0x04034b50, 0)
  h.writeUInt16LE(20, 4)
  h.writeUInt16LE(0x0800, 6) // 文件名是 UTF-8
  h.writeUInt16LE(entry.method, 8)
  h.writeUInt16LE(entry.time, 10)
  h.writeUInt16LE(entry.date, 12)
  h.writeUInt32LE(entry.crc, 14)
  h.writeUInt32LE(entry.packed, 18)
  h.writeUInt32LE(entry.size, 22)
  h.writeUInt16LE(name.length, 26)
  return Buffer.concat([h, name])
}

function centralHeader(entry) {
  const name = Buffer.from(entry.name)
  const h = Buffer.alloc(46)
  h.writeUInt32LE(0x02014b50, 0)
  h.writeUInt16LE(20, 4)
  h.writeUInt16LE(20, 6)
  h.writeUInt16LE(0x0800, 8)
  h.writeUInt16LE(entry.method, 10)
  h.writeUInt16LE(entry.time, 12)
  h.writeUInt16LE(entry.date, 14)
  h.writeUInt32LE(entry.crc, 16)
  h.writeUInt32LE(entry.packed, 20)
  h.writeUInt32LE(entry.size, 24)
  h.writeUInt16LE(name.length, 28)
  h.writeUInt32LE(entry.offset, 42)
  return Buffer.concat([h, name])
}

/**
 * 把一批数据条目打成标准备份 zip，写到 targetPath。
 * sources: [{ name, mtime, data?: Buffer, read?: async () => Buffer|null }]，data 与 read 二选一，
 *   read 返回 null 表示该条目读不到（计入 skipped）；data 为空 Buffer 是合法文件，不算跳过。
 * buildManifest: ({ files, bytes, skipped }) => 对象，数据条目写完后调用，序列化结果作为 aurabot-backup.json 写入。
 * 返回 { files, bytes, skipped }。可供全量备份与其他打包工具复用，产出的 zip 与现有备份格式完全一致，
 * 可直接走 stageRestore 恢复，无需另写恢复链路。
 */
export async function writeBackupZip(targetPath, sources, buildManifest, { onProgress = () => {}, now = new Date() } = {}) {
  const fh = await open(targetPath, 'wx', 0o600)
  let startId = null
  try {
    startId = fileId(await fh.stat({ bigint: true }))
    const entries = []
    let offset = 0
    const put = async (entryName, data, at) => {
      const method = data.length <= DEFLATE_MAX && !STORE_EXT.test(entryName) ? 8 : 0
      const body = method === 8 ? deflateRawSync(data) : data
      const { time, date } = dosTime(at)
      const entry = { name: entryName, method, time, date, crc: crc32(data), packed: body.length, size: data.length, offset }
      const head = localHeader(entry)
      if (offset + head.length + body.length > MAX_ZIP) throw new Error('数据超过 4GB，一个备份放不下')
      await fh.write(head)
      await fh.write(body)
      offset += head.length + body.length
      entries.push(entry)
    }
    let bytes = 0
    let done = 0
    const skipped = []
    for (const source of sources) {
      const data = source.data ?? await source.read?.()
      if (!data) {
        skipped.push(source.name.slice(source.name.indexOf('/') + 1))
      } else {
        if (bytes + data.length > MAX_EXPANDED) throw new Error('备份展开大小超过限制')
        await put(source.name, data, source.mtime || now)
        bytes += data.length
      }
      onProgress({ done: ++done, total: sources.length })
      await new Promise((r) => setImmediate(r))
    }
    const manifest = buildManifest({ files: entries.length, bytes, skipped })
    const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2))
    if (manifestBytes.length > MAX_MANIFEST || bytes + manifestBytes.length > MAX_EXPANDED) throw new Error('备份清单或展开大小超过限制')
    await put(MANIFEST, manifestBytes, now)
    if (entries.length > 0xffff) throw new Error('文件太多，一个备份放不下')
    const directorySize = entries.reduce((sum, entry) => sum + 46 + Buffer.byteLength(entry.name), 0)
    if (directorySize > MAX_DIRECTORY || offset + directorySize + 22 > MAX_ZIP) throw new Error('备份目录或文件过大')
    const central = Buffer.concat(entries.map(centralHeader))
    const end = Buffer.alloc(22)
    end.writeUInt32LE(0x06054b50, 0)
    end.writeUInt16LE(entries.length, 8)
    end.writeUInt16LE(entries.length, 10)
    end.writeUInt32LE(central.length, 12)
    end.writeUInt32LE(offset, 16)
    await fh.write(Buffer.concat([central, end]))
    await fh.close()
    if (fileId(lstatSync(targetPath, { bigint: true })) !== startId) throw unsafePath(targetPath)
    return { files: entries.length - 1, bytes, skipped }
  } catch (error) {
    await fh.close().catch(() => {})
    // 只有文件身份没变才清掉临时文件；被换过的保留供核对。
    try {
      if (startId && fileId(lstatSync(targetPath, { bigint: true })) === startId) await rm(targetPath, { force: true })
    } catch { /* 身份变化时保留待管理员核对。 */ }
    throw error
  }
}

// 普通备份按分钟命名，和现有 pruneLocal / 文件名规则保持一致；一次性快照精确到毫秒，避免同分钟重名。
const stampOf = (now, precise = false) => {
  const digits = now.toISOString().replace(/[-:T.]/g, '')
  return precise
    ? `${digits.slice(0, 8)}-${digits.slice(8, 14)}-${digits.slice(14, 17)}`
    : `${digits.slice(0, 8)}-${digits.slice(8, 12)}`
}

/** 打包数据目录，返回 { file, name, files, bytes, skipped }。configOnly = 只带配置/记忆/人格等文本数据，不带媒体、聊天流水和 DSH 会话。kind/outDir 供一次性快照复用同一套打包与校验。 */
export async function createBackup({ version = '', workspaceDir = '', now = new Date(), onProgress = () => {}, configOnly = false, kind = '', outDir = '', unique = false } = {}) {
  const root = dataDir()
  await mkdir(root, { recursive: true })
  const data = dataBoundary(root)
  const type = kind || (configOnly ? 'config' : 'backup')
  if (outDir) mkdirSync(outDir, { recursive: true, mode: 0o700 })
  const output = outDir ? dataBoundary(outDir) : data
  if (!outDir) checkPath(data, 'backups', { directory: true, create: true })
  const stamp = stampOf(now, type === 'snapshot')
  let name = `aurabot-${type}-${stamp}.zip`
  let final = checkPath(output, outDir ? name : 'backups/' + name).path
  if (unique) {
    for (let n = 2; existsSync(final); n++) {
      name = `aurabot-${type}-${stamp}-${n}.zip`
      final = checkPath(output, outDir ? name : 'backups/' + name).path
    }
  }
  const tmpRel = (outDir ? '' : 'backups/') + name + '.' + randomUUID() + '.tmp'
  const tmp = checkPath(output, tmpRel).path
  const market = []
  const walked = []
  const skippedFiles = []
  await walk(data, '', walked, skippedFiles, market, configOnly ? CONFIG_ONLY_SKIP : [])
  // 在同一个同步临界区取主库、WAL 和 JSON 回退状态，后续异步打包只读快照。
  // 记忆快照失败必须让备份失败，不能把缺一半的记忆库当成功交给用户。
  const memoryRoots = ['', ...new Set(walked.map(({ rel }) => memoryPrefix(rel)).filter(Boolean))]
  for (const prefix of memoryRoots) for (const rel of MEMORY_FILES) checkPath(data, prefix + rel)
  const memoryFiles = memoryRoots.flatMap((prefix) => [...captureMemoryBackup(join(data.root, prefix))].map(([rel, captured]) => [prefix + rel, captured]))
  const files = walked.filter(({ rel }) => !MEMORY_FILES.includes(memoryRel(rel)) && !LEGACY_LIFE_TEMP.some((pattern) => pattern.test(rel)))
  const queue = files.map((entry) => ({ base: data, entry, name: 'data/' + entry.rel }))
  for (const [rel, captured] of memoryFiles) queue.push({ name: 'data/' + rel, captured })
  const sessionFiles = []
  if (workspaceDir && existsSync(dshHome())) {
    const home = dataBoundary(dshHome())
    const sessionRel = 'sessions/' + sessionDirName(workspaceDir)
    if (checkPath(home, sessionRel, { directory: true }).info) {
      await walk(home, sessionRel, sessionFiles, skippedFiles, [], [], undefined, sessionRel.length + 1)
      for (const entry of sessionFiles) {
        queue.push({ base: home, entry, name: 'dsh-sessions/' + entry.rel.slice(sessionRel.length + 1) })
      }
    }
  }
  const total = queue.length
  // 记忆快照是现成 Buffer，直接给 data；其余文件走 read 回调，读到 null 计入 skipped。
  const sources = queue.map((q) => q.captured
    ? { name: q.name, mtime: now, data: q.captured }
    : { name: q.name, mtime: now, read: () => readBackupFile(q.base, q.entry).then((c) => c?.data).catch(() => null) })
  let result
  try {
    result = await writeBackupZip(tmp, sources, ({ files, bytes, skipped }) => {
      const sessions = sources.filter((s) => s.name.startsWith('dsh-sessions/')).length
      return { schema: SCHEMA, app: 'aurabot', version, createdAt: now.toISOString(), configOnly: Boolean(configOnly), dataDir: root, home: homedir(), workspaceDir, market, sessions, platform: process.platform, files, bytes, skipped: [...skippedFiles, ...skipped], excluded: configOnly ? CONFIG_ONLY_SKIP : [] }
    }, { onProgress, now })
  } catch (error) {
    // 临时文件名带 UUID，失败时清掉；writeBackupZip 内部已对身份变化的文件保留，这里只清干净文件。
    try { await rm(tmp, { force: true }) } catch { /* 清理失败不影响报错 */ }
    throw error
  }
  checkPath(output, outDir ? name : 'backups/' + name)
  await rename(tmp, final)
  return { file: final, name, version, files: result.files, bytes: result.bytes, skipped: [...skippedFiles, ...result.skipped], market, sessions: sources.filter((s) => s.name.startsWith('dsh-sessions/')).length, configOnly: Boolean(configOnly), kind: type }
}

/** 一次性快照：写到数据目录之外，失败时按 busy 重试；latest.json 方便测试结束后直接比对。 */
export async function createSnapshot({ version = '', workspaceDir = '', now = new Date(), onProgress = () => {}, attempts = 5, outDir = snapshotDir() } = {}) {
  for (let i = 1; ; i++) {
    try {
      const result = await createBackup({ version, workspaceDir, now, onProgress, kind: 'snapshot', outDir, unique: true })
      try {
        mkdirSync(outDir, { recursive: true, mode: 0o700 })
        writeFileSync(join(outDir, 'latest.json'), JSON.stringify({
          file: result.file,
          name: result.name,
          at: Date.now(),
          version,
          files: result.files,
          bytes: result.bytes,
          dataDir: dataDir(),
        }, null, 2), { mode: 0o600 })
      } catch { /* 指针写不了不影响快照本身，diff 会退到目录扫描 */ }
      return result
    } catch (error) {
      const busy = /busy|locked|正在使用|占用/i.test(error.message)
      if (!busy || i >= attempts) throw error
      await new Promise((resolve) => setTimeout(resolve, 2000))
    }
  }
}

async function readExact(file, length, position) {
  const bytes = Buffer.allocUnsafe(length)
  let offset = 0
  while (offset < length) {
    const { bytesRead } = await file.read(bytes, offset, length - offset, position + offset)
    if (!bytesRead) throw new Error('备份文件读取不完整')
    offset += bytesRead
  }
  return bytes
}

/** 只支持 Aurabot 使用的单卷 ZIP32；在分配或解压前核对文件范围。 */
async function readEntries(fh, size) {
  if (size < 22 || size > MAX_ZIP) throw new Error('不是有效的备份文件')
  const tailLen = Math.min(size, 22 + 65535)
  const tail = await readExact(fh, tailLen, size - tailLen)
  let end = tailLen - 22
  while (end >= 0 && (tail.readUInt32LE(end) !== 0x06054b50 || end + 22 + tail.readUInt16LE(end + 20) !== tailLen)) end--
  if (end < 0) throw new Error('不是有效的备份文件')
  const count = tail.readUInt16LE(end + 10)
  const dirSize = tail.readUInt32LE(end + 12)
  const dirOffset = tail.readUInt32LE(end + 16)
  if (tail.readUInt32LE(end + 4) || tail.readUInt16LE(end + 8) !== count || !count
      || dirSize < count * 46 || dirSize > MAX_DIRECTORY || dirOffset + dirSize !== size - tailLen + end) {
    throw new Error('备份目录范围无效或超过限制')
  }
  const dir = await readExact(fh, dirSize, dirOffset)
  const entries = []
  const names = new Set()
  let p = 0
  let expanded = 0
  for (let i = 0; i < count; i++) {
    if (p + 46 > dir.length || dir.readUInt32LE(p) !== 0x02014b50) throw new Error('备份文件的目录损坏')
    const nameLen = dir.readUInt16LE(p + 28)
    const next = p + 46 + nameLen + dir.readUInt16LE(p + 30) + dir.readUInt16LE(p + 32)
    if (!nameLen || next > dir.length || dir.readUInt16LE(p + 34)) throw new Error('备份文件的目录损坏')
    const entry = {
      flags: dir.readUInt16LE(p + 8), method: dir.readUInt16LE(p + 10), crc: dir.readUInt32LE(p + 16),
      packed: dir.readUInt32LE(p + 20), size: dir.readUInt32LE(p + 24), offset: dir.readUInt32LE(p + 42),
      name: dir.toString('utf8', p + 46, p + 46 + nameLen),
    }
    const { name, method, packed, size: length, offset, flags } = entry
    const key = process.platform === 'win32' ? name.toLowerCase() : name
    const session = name.startsWith('dsh-sessions/')
    const rel = name.slice(session ? 13 : 5)
    if (names.has(key) || !safeName(name)
        || (name !== MANIFEST && (!session && (!name.startsWith('data/') || skipped(rel))))) throw unsafePath(name)
    names.add(key)
    expanded += length
    if ((flags & ~0x0808) || (method !== 0 && method !== 8)
        || length > MAX_FILE || expanded > MAX_EXPANDED || offset + 30 + packed > dirOffset
        || (method === 0 && packed !== length)
        || (method === 8 && (length > DEFLATE_MAX || packed > DEFLATE_MAX + 1024 * 1024))
        || (name === MANIFEST && length > MAX_MANIFEST)) {
      throw new Error('备份条目格式无效或超过资源限制')
    }
    entries.push(entry)
    p = next
  }
  if (p !== dir.length) throw new Error('备份文件的目录损坏')

  let dataEnd = 0
  for (const entry of [...entries].sort((a, b) => a.offset - b.offset)) {
    if (entry.offset < dataEnd) throw new Error('备份条目范围重叠')
    const head = await readExact(fh, 30, entry.offset)
    if (head.readUInt32LE(0) !== 0x04034b50 || head.readUInt16LE(6) !== entry.flags
        || head.readUInt16LE(8) !== entry.method || (!(entry.flags & 8)
          && (head.readUInt32LE(14) !== entry.crc || head.readUInt32LE(18) !== entry.packed || head.readUInt32LE(22) !== entry.size))) {
      throw new Error('备份条目头与目录不一致')
    }
    const nameLength = head.readUInt16LE(26)
    entry.start = entry.offset + 30 + nameLength + head.readUInt16LE(28)
    dataEnd = entry.start + entry.packed
    if (!nameLength || dataEnd > dirOffset
        || (await readExact(fh, nameLength, entry.offset + 30)).toString('utf8') !== entry.name) {
      throw new Error('备份条目范围无效')
    }
  }
  return entries
}

async function readEntry(fh, entry, output) {
  const invalid = () => new Error('备份文件校验失败：' + entry.name)
  if (output && entry.method === 0) {
    let checksum = 0
    for (let offset = 0; offset < entry.size;) {
      const part = await readExact(fh, Math.min(1024 * 1024, entry.size - offset), entry.start + offset)
      checksum = crc32(part, checksum)
      await output.writeFile(part)
      offset += part.length
    }
    if (checksum !== entry.crc) throw invalid()
    return
  }
  const packed = await readExact(fh, entry.packed, entry.start)
  const data = entry.method === 8 ? inflateRawSync(packed, { maxOutputLength: Math.max(entry.size, 1) }) : packed
  if (data.length !== entry.size || crc32(data) !== entry.crc) throw invalid()
  if (output) await output.writeFile(data)
  else return data
}

let restoreInProgress = false

async function withRestoreStage(run) {
  if (restoreInProgress) throw new Error('另一个备份正在暂存')
  restoreInProgress = true
  try { return await run() } finally { restoreInProgress = false }
}

async function openCheckedOutput(data, rel) {
  const file = await open(checkPath(data, rel).path, 'wx', 0o600)
  try {
    const opened = await file.stat({ bigint: true })
    const named = checkPath(data, rel)
    if (!opened.isFile() || opened.nlink !== 1n || !named.info || fileId(named.info) !== fileId(opened)) {
      throw unsafePath(rel)
    }
    return { file, key: named.key }
  } catch (error) {
    await file.close()
    throw error
  }
}

function verifyFile(data, entry) {
  const named = checkPath(data, entry.rel)
  if (named.key !== entry.key) throw unsafePath(entry.rel)
  return named
}

function removeChecked(data, rel, directory = false) {
  try { rmSync(checkPath(data, rel, { directory }).path, { force: true, recursive: directory }) }
  catch { /* 只清理仍在已校验目录内的暂存。 */ }
}

function publishStage(data, job) {
  const plan = [
    ['.restore', 'data', true],
    ['.restore-sessions', 'sessions', true],
    ['.restore-pending.json', 'pending.json', false],
  ].map(([rel, name, directory]) => ({
    rel, name, directory,
    current: checkPath(data, rel, { directory }),
    incoming: checkPath(data, job + '/' + name, { directory }),
  }))
  runRestoreMoves((move) => {
    for (const { rel, name, directory, current, incoming } of plan) {
      if (current.info) move(data, { rel, key: current.key }, data, job + '/old-' + name, directory)
      if (incoming.info) move(data, { rel: job + '/' + name, key: incoming.key }, data, rel, directory)
    }
  })
}

async function stageBackup(path, received) {
  const flags = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (received ? (constants.O_NOFOLLOW ?? 0) : 0)
  const fh = await open(path, flags)
  let data
  let job
  let keepJob = false
  try {
    const opened = await fh.stat({ bigint: true })
    if (!opened.isFile() || opened.size > BigInt(MAX_ZIP)) throw new Error('不是有效的备份文件')
    if (received && fileId(verifyFile(received.data, received).info) !== fileId(opened)) throw unsafePath(received.rel)
    const entries = await readEntries(fh, Number(opened.size))
    const head = entries.find((entry) => entry.name === MANIFEST)
    if (!head) throw new Error('这不是 Aurabot 的备份文件')
    if (!entries.some((entry) => entry.name === 'data/config.json')) throw new Error('备份里没有配置文件')
    const manifest = JSON.parse((await readEntry(fh, head)).toString('utf8'))
    if (manifest.schema !== SCHEMA || manifest.app !== 'aurabot') throw new Error('这个备份的格式认不出来，先更新插件')
    const { createdAt, version, dataDir: oldData, home, workspaceDir, platform, market = [], sessions = 0 } = manifest
    if ([oldData, home, workspaceDir].some((value) => value !== undefined && typeof value !== 'string')
        || !Array.isArray(market) || market.some((id) => typeof id !== 'string')) throw new Error('备份清单格式无效')

    await mkdir(dataDir(), { recursive: true })
    data = dataBoundary(dataDir())
    job = '.restore-stage-' + randomUUID() + '.tmp'
    mkdirSync(checkPath(data, job, { directory: true }).path, { mode: 0o700 })
    let files = 0
    for (const entry of entries) {
      if (entry === head) continue
      const session = entry.name.startsWith('dsh-sessions/')
      const rel = job + '/' + (session ? 'sessions/' : 'data/') + entry.name.slice(session ? 13 : 5)
      checkPath(data, rel.slice(0, rel.lastIndexOf('/')), { directory: true, create: true })
      const { file, key } = await openCheckedOutput(data, rel)
      try { await readEntry(fh, entry, file) } finally { await file.close() }
      verifyFile(data, { rel, key })
      files++
    }
    const current = await fh.stat({ bigint: true })
    if (opened.size !== current.size || opened.mtimeNs !== current.mtimeNs || opened.ctimeNs !== current.ctimeNs) {
      throw new Error('备份文件在读取期间已变化')
    }
    const pending = job + '/pending.json'
    const { file, key } = await openCheckedOutput(data, pending)
    try {
      await file.writeFile(JSON.stringify({ at: Date.now(), files, createdAt, version, dataDir: oldData, home, workspaceDir, platform, market, sessions }, null, 2))
    } finally { await file.close() }
    verifyFile(data, { rel: pending, key })
    publishStage(data, job)
    return { ok: true, files, createdAt, version, platform, market, sessions, skipped: manifest.skipped || [] }
  } catch (error) {
    keepJob = error.code === 'RESTORE_ROLLBACK_FAILED'
    throw error
  } finally {
    if (job && !keepJob) removeChecked(data, job, true)
    await fh.close()
  }
}

/** 校验备份并暂存，下次启动才换上去。 */
export function stageRestore(path) {
  return withRestoreStage(() => stageBackup(path))
}

function listFiles(base, rel, out = []) {
  const dir = checkPath(base, rel, { directory: true })
  if (!dir.info) throw unsafePath(rel)
  for (const item of readdirSync(dir.path, { withFileTypes: true })) {
    const child = rel + '/' + item.name
    if (item.isDirectory()) listFiles(base, child, out)
    else {
      const file = checkPath(base, child)
      if (!file.info || file.info.nlink !== 1n) throw unsafePath(child)
      out.push({ rel: child, key: file.key })
    }
  }
  return out
}

function moveChecked(source, file, destination, rel, directory = false) {
  const parent = rel.slice(0, Math.max(0, rel.lastIndexOf('/')))
  checkPath(destination, parent, { directory: true, create: true })
  const from = checkPath(source, file.rel, { directory })
  const to = checkPath(destination, rel, { directory })
  if (from.key !== file.key || to.info) throw unsafePath(rel)
  let copied = false
  try {
    renameSync(from.path, to.path)
  } catch (error) {
    if (directory || error.code !== 'EXDEV') throw error
    if (checkPath(source, file.rel).key !== file.key || checkPath(destination, rel).info) throw unsafePath(rel)
    copyFileSync(from.path, to.path, constants.COPYFILE_EXCL)
    if (checkPath(source, file.rel).key !== file.key) throw unsafePath(file.rel)
    rmSync(from.path)
    copied = true
  }
  const moved = checkPath(destination, rel, { directory })
  if (!moved.info || (!copied && !sameRenamedFile(from.info, moved.info))) throw unsafePath(rel)
  return { rel, key: moved.key }
}

function runRestoreMoves(run) {
  const moved = []
  const move = (source, file, destination, rel, directory = false) => {
    const placed = moveChecked(source, file, destination, rel, directory)
    moved.push({ source, file, destination, placed, directory })
  }
  try {
    run(move)
  } catch (error) {
    const failed = []
    for (const step of moved.reverse()) {
      try { moveChecked(step.destination, step.placed, step.source, step.file.rel, step.directory) }
      catch { failed.push(step.file.rel) }
    }
    if (failed.length) {
      const rollback = new Error('恢复中断，无法安全回退：' + failed.join(', '), { cause: error })
      rollback.code = 'RESTORE_ROLLBACK_FAILED'
      throw rollback
    }
    throw error
  }
}

function finalConfig(data, file, info, root, workspaceDir) {
  const original = readFileSync(verifyFile(data, file).path, 'utf8')
  const esc = (s) => JSON.stringify(s).slice(1, -1)
  const adjusted = info.dataDir && info.dataDir !== root ? original.replaceAll(esc(info.dataDir), esc(root)) : original
  const parsed = JSON.parse(adjusted)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('备份配置格式无效')
  // Restoring an archive must not restore an earlier owner's authorization revision.
  const revoked = Object.hasOwn(parsed, 'ownerAuthorization')
  if (revoked) delete parsed.ownerAuthorization
  if (workspaceDir) return JSON.stringify({ ...parsed, workspaceDir }, null, 2)
  if (revoked) return JSON.stringify(parsed, null, 2)
  return adjusted === original ? null : adjusted
}

function preparedFile(data, rel, content) {
  writeFileSync(checkPath(data, rel).path, content, { flag: 'wx', mode: 0o600 })
  return { rel, key: checkPath(data, rel).key }
}

/** 启动时、读配置之前应用暂存备份。 */
export function applyPendingRestore(now = Date.now()) {
  if (restoreInProgress) throw new Error('另一个备份正在暂存')
  const root = dataDir()
  if (!existsSync(root)) return 0
  const data = dataBoundary(root)
  const pendingRel = '.restore-pending.json'
  const pending = checkPath(data, pendingRel)
  if (!pending.info) return 0
  const info = JSON.parse(readFileSync(pending.path, 'utf8'))
  const keep = 'backups/pre-restore-' + now
  const files = listFiles(data, '.restore').map((file) => ({ file, rel: file.rel.slice('.restore/'.length) }))
  const config = files.find(({ rel }) => rel === 'config.json')
  if (!config) throw unsafePath('config.json')
  // 备份里带了哪几个记忆库（根目录、persona-data/<id>/）：这些库的主库、WAL、SHM、JSON 整组换掉
  const restoreMemory = new Set(files.filter(({ rel }) => ['memory.sqlite', 'memories.json'].includes(memoryRel(rel))).map(({ rel }) => memoryPrefix(rel)))
  const restoredMemory = (rel) => MEMORY_FILES.includes(memoryRel(rel)) && restoreMemory.has(memoryPrefix(rel))
  const targets = new Set(files.map(({ rel }) => rel))
  for (const prefix of restoreMemory) for (const rel of MEMORY_FILES) targets.add(prefix + rel)
  const modulesRel = '.restore-modules.json'
  if (info.market?.length) targets.add(modulesRel)

  // 全批预检后才挪动文件，拒绝目标和留底路径中的链接及非预期文件类型。
  const originals = new Map()
  for (const rel of targets) {
    const current = checkPath(data, rel)
    if (checkPath(data, keep + '/' + rel).info) throw unsafePath(rel)
    if (current.info) originals.set(rel, { rel, key: current.key })
  }
  const sessions = planSessionRestore(data, info)
  const configText = finalConfig(data, config.file, info, root, sessions?.target)
  const job = '.restore-apply-' + randomUUID() + '.tmp'
  mkdirSync(checkPath(data, job, { directory: true }).path, { mode: 0o700 })
  let keepJob = false
  try {
    if (configText !== null) config.file = preparedFile(data, job + '/config.json', configText)
    const modules = info.market?.length ? preparedFile(data, job + '/modules.json', JSON.stringify(info.market)) : null
    runRestoreMoves((move) => {
      const saveOriginal = (rel) => {
        const current = originals.get(rel)
        if (current) move(data, current, data, keep + '/' + rel)
      }
      for (const prefix of restoreMemory) for (const rel of MEMORY_FILES) saveOriginal(prefix + rel)
      for (const { file, rel } of files) {
        if (!restoredMemory(rel)) saveOriginal(rel)
        move(data, file, data, rel)
      }
      if (sessions?.target) {
        mkdirSync(sessions.target, { recursive: true })
        for (const { file, rel } of sessions.files) {
          if (!checkPath(sessions.home, rel).info) move(data, file, sessions.home, rel)
        }
      }
      if (modules) {
        saveOriginal(modulesRel)
        move(data, modules, data, modulesRel)
      }
      // 最后移走待恢复标记，之后的清理失败不改变已提交的恢复结果。
      move(data, { rel: pendingRel, key: pending.key }, data, job + '/committed.json')
    })
    if (sessions) removeChecked(data, '.restore-sessions', true)
    removeChecked(data, '.restore', true)
    return files.length
  } catch (error) {
    keepJob = error.code === 'RESTORE_ROLLBACK_FAILED'
    throw error
  } finally {
    if (!keepJob) removeChecked(data, job, true)
  }
}

/** 会话按归档工作区放回 DSH 的 sessions 目录，已有的同名会话保留。 */
function planSessionRestore(data, info) {
  if (!info.workspaceDir || !checkPath(data, '.restore-sessions', { directory: true }).info) return null
  let target = info.workspaceDir
  if (info.home && target.toLowerCase().startsWith(info.home.toLowerCase())) target = homedir() + target.slice(info.home.length)
  if (!existsSync(parse(target).root)) return { target: null }
  const homeRoot = dshHome()
  mkdirSync(homeRoot, { recursive: true })
  const home = dataBoundary(homeRoot)
  const directory = 'sessions/' + sessionDirName(target)
  const files = listFiles(data, '.restore-sessions').map((file) => {
    const rel = directory + '/' + file.rel.slice('.restore-sessions/'.length)
    checkPath(home, rel)
    return { file, rel }
  })
  return { target, home, files }
}

/** 恢复后还没下载的市场模块。 */
export function pendingModules() {
  try { return JSON.parse(readFileSync(modulesFile(), 'utf8')) } catch (error) { return [] }
}

export function setPendingModules(list) {
  if (list.length) writeFileSync(modulesFile(), JSON.stringify(list))
  else rmSync(modulesFile(), { force: true })
}

export function cancelRestore() {
  if (restoreInProgress) throw new Error('另一个备份正在暂存')
  rmSync(stageDir(), { recursive: true, force: true })
  rmSync(sessionStage(), { recursive: true, force: true })
  rmSync(pendingFile(), { force: true })
}

export function pendingRestore() {
  try { return JSON.parse(readFileSync(pendingFile(), 'utf8')) } catch (error) { return null }
}

export function listBackups() {
  try {
    return readdirSync(backupsDir()).filter((n) => n.endsWith('.zip') && n !== 'incoming.zip').map((name) => {
      const st = statSync(join(backupsDir(), name))
      return { name, bytes: st.size, at: st.mtimeMs }
    }).sort((a, b) => b.at - a.at)
  } catch (error) { return [] }
}

/** 列出一次性快照；只认 aurabot-snapshot-*.zip，latest.json 等指针文件不算。 */
export function listSnapshots(dir = snapshotDir()) {
  try {
    return readdirSync(dir).filter((n) => /^aurabot-snapshot-.+\.zip$/u.test(n)).map((name) => {
      const file = join(dir, name)
      const st = statSync(file)
      return { name, file, bytes: st.size, at: st.mtimeMs }
    }).sort((a, b) => b.at - a.at)
  } catch (error) { return [] }
}

/** 最近一次快照：优先读 latest.json，指针坏了就退到目录里最新的 zip。 */
export function latestSnapshotPath(dir = snapshotDir()) {
  try {
    const info = JSON.parse(readFileSync(join(dir, 'latest.json'), 'utf8'))
    if (typeof info?.file === 'string' && existsSync(info.file)) return info.file
  } catch { /* 没有指针或指针坏了，退到目录扫描 */ }
  return listSnapshots(dir)[0]?.file || ''
}

/** 上传和远端下载共用受保护的落盘及暂存流程。 */
export function stageReceivedBackup(buf, name = 'incoming.zip') {
  return withRestoreStage(async () => {
    if (!Buffer.isBuffer(buf) || !buf.length || buf.length > MAX_ZIP) throw new Error('备份文件大小无效')
    if (name !== 'incoming.zip' && !/^aurabot-(?:backup|config)-\d{8}-\d{4}\.zip$/u.test(name)) {
      throw new Error('备份文件名不对')
    }
    await mkdir(dataDir(), { recursive: true })
    const data = dataBoundary(dataDir())
    checkPath(data, 'backups', { directory: true, create: true })
    const rel = 'backups/' + name
    const target = checkPath(data, rel)
    const temporary = 'backups/.receive-' + randomUUID() + '.tmp'
    const { file, key } = await openCheckedOutput(data, temporary)
    try {
      try {
        await file.writeFile(buf)
        await file.sync()
      } finally { await file.close() }
      const source = verifyFile(data, { rel: temporary, key })
      if (checkPath(data, rel).key !== target.key) throw unsafePath(rel)
      renameSync(source.path, target.path)
      const published = checkPath(data, rel)
      if (!published.info || !sameRenamedFile(source.info, published.info)) throw unsafePath(rel)
      return await stageBackup(published.path, { data, rel, key: published.key })
    } finally {
      try {
        if (checkPath(data, temporary).key === key) removeChecked(data, temporary)
      } catch { /* 身份变化时保留供核对。 */ }
    }
  })
}

/**
 * 只读比对：拿快照里的 data/ 条目和当前数据目录逐文件比 CRC/大小。
 * 不修改任何文件；记忆库用 captureMemoryBackup 取一致快照，避免 WAL 造成误报。
 */
export async function diffBackup(path, { root = dataDir() } = {}) {
  const fh = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0))
  try {
    const opened = await fh.stat({ bigint: true })
    if (!opened.isFile() || opened.size > BigInt(MAX_ZIP)) throw new Error('不是有效的备份文件')
    const entries = await readEntries(fh, Number(opened.size))
    const head = entries.find((entry) => entry.name === MANIFEST)
    if (!head) throw new Error('这不是 Aurabot 的备份文件')
    const manifest = JSON.parse((await readEntry(fh, head)).toString('utf8'))
    if (manifest.schema !== SCHEMA || manifest.app !== 'aurabot') throw new Error('这个备份的格式认不出来，先更新插件')
    const snap = new Map()
    for (const entry of entries) {
      if (entry === head || !entry.name.startsWith('data/')) continue
      snap.set(entry.name.slice(5), { crc: entry.crc, size: entry.size })
    }
    const manifestView = {
      createdAt: manifest.createdAt,
      version: manifest.version,
      files: manifest.files,
      bytes: manifest.bytes,
      dataDir: manifest.dataDir,
      configOnly: Boolean(manifest.configOnly),
    }
    // 数据目录整个被删掉时，快照里的文件全部算「缺失」，但不替用户创建空目录。
    if (!existsSync(root)) {
      const deleted = [...snap].map(([rel, info]) => ({ rel, size: info.size }))
      return { ok: true, file: path, root, manifest: manifestView, counts: { deleted: deleted.length, modified: 0, added: 0, same: 0 }, deleted, modified: [], added: [], skipped: manifest.skipped || [], memoryErrors: [] }
    }
    const data = dataBoundary(root)
    const walked = []
    const skippedFiles = []
    const market = []
    await walk(data, '', walked, skippedFiles, market, [])
    const memoryRoots = ['', ...new Set(walked.map(({ rel }) => memoryPrefix(rel)).filter(Boolean))]
    const memory = new Map()
    const memoryErrors = []
    for (const prefix of memoryRoots) {
      try {
        for (const [rel, buf] of captureMemoryBackup(join(data.root, prefix))) memory.set(prefix + rel, buf)
      } catch (error) {
        memoryErrors.push({ prefix: prefix || '/', message: error.message })
      }
    }
    const current = new Map()
    for (const entry of walked) {
      const isMemory = MEMORY_FILES.includes(memoryRel(entry.rel))
      if (isMemory && memory.has(entry.rel)) {
        const buf = memory.get(entry.rel)
        current.set(entry.rel, { crc: crc32(buf) >>> 0, size: buf.length })
        continue
      }
      if (!snap.has(entry.rel)) {
        try {
          const named = checkPath(data, entry.rel)
          current.set(entry.rel, { crc: null, size: named.info ? Number(named.info.size) : 0 })
        } catch { current.set(entry.rel, { crc: null, size: 0 }) }
        continue
      }
      try { current.set(entry.rel, await readCrc(data, entry)) }
      catch { current.set(entry.rel, { error: true, size: 0 }) }
    }
    const deleted = []
    const modified = []
    const same = []
    for (const [rel, info] of snap) {
      const cur = current.get(rel)
      if (!cur) deleted.push({ rel, size: info.size })
      else if (cur.error) modified.push({ rel, before: info.size, reason: '读不了当前文件' })
      else if (cur.crc !== info.crc || cur.size !== info.size) modified.push({ rel, before: info.size, after: cur.size })
      else same.push(rel)
    }
    const added = []
    for (const [rel, info] of current) if (!snap.has(rel)) added.push({ rel, size: info.size })
    return {
      ok: true,
      file: path,
      root: data.root,
      manifest: manifestView,
      counts: { deleted: deleted.length, modified: modified.length, added: added.length, same: same.length },
      deleted,
      modified,
      added,
      skipped: [...new Set([...(manifest.skipped || []), ...skippedFiles])],
      memoryErrors,
    }
  } finally { await fh.close() }
}

/** 从快照里解出指定文件（rels 为 null 时解全部 data/），用于人工核对或搭测试副本。 */
export async function extractBackup(path, targetDir, { rels = null } = {}) {
  if (!targetDir) throw new Error('请指定解压目录')
  const fh = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0))
  try {
    const opened = await fh.stat({ bigint: true })
    if (!opened.isFile() || opened.size > BigInt(MAX_ZIP)) throw new Error('不是有效的备份文件')
    const entries = await readEntries(fh, Number(opened.size))
    const wanted = rels ? new Set(rels) : null
    await mkdir(targetDir, { recursive: true, mode: 0o700 })
    const target = dataBoundary(targetDir)
    let files = 0
    for (const entry of entries) {
      if (entry.name === MANIFEST || !entry.name.startsWith('data/')) continue
      const rel = entry.name.slice(5)
      if (wanted && !wanted.has(rel)) continue
      const parent = rel.slice(0, Math.max(0, rel.lastIndexOf('/')))
      checkPath(target, parent, { directory: true, create: true })
      const { file, key } = await openCheckedOutput(target, rel)
      try { await readEntry(fh, entry, file) } finally { await file.close() }
      verifyFile(target, { rel, key })
      files++
    }
    return { ok: true, files, dir: target.root }
  } finally { await fh.close() }
}
