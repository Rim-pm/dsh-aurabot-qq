// 数据目录与工作区会话扫描器（纯模块，零 api 依赖）。
// 排除规则与宿主备份体系对齐，记忆库走加锁快照回调保证一致性。

import { createHash } from 'node:crypto'
import { createReadStream, existsSync, lstatSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { sessionDirName } from './zip.mjs'

export const DEFAULT_SKIP = [
  'backups',
  '.restore',
  '.restore-sessions',
  '.restore-pending.json',
  '.restore-modules.json',
  'logs',
  'tmp',
  'voice-cache',
  'archive-cache',
  'douyin/edge-profile',
  'archive',
]

export const MEDIA_SKIP = ['imagegen', 'stickers', 'bili-shots', 'douyin', 'video-out']

export const MEMORY_FILES = ['memory.sqlite', 'memory.sqlite-wal', 'memories.json', 'memory-json-fallback.json']

const SOURCE_FILE = '.aurabot-source.json'

export const memoryPrefix = (rel) => String(rel || '').match(/^persona-data\/[^/]+\//)?.[0] || ''
export const memoryRel = (rel) => String(rel || '').slice(memoryPrefix(rel).length)

/** 判断相对路径是否不进归档。extraSkip 用于排除位于 dataRoot 内部的自定义归档目录，防止自递归。 */
export function shouldSkip(rel, { excludeMedia = false, extraSkip = [] } = {}) {
  const norm = String(rel || '').replace(/\\/g, '/')
  if (!norm) return false
  const prefixes = [...DEFAULT_SKIP, ...(excludeMedia ? MEDIA_SKIP : []), ...extraSkip].filter(Boolean)
  if (prefixes.some((s) => norm === s || norm.startsWith(s + '/'))) return true
  if (norm.split('/').includes('node_modules')) return true
  if (norm.endsWith('.tmp')) return true
  const mr = memoryRel(norm)
  return mr === 'memory.sqlite-shm' || mr.startsWith('memory.sqlite.migrating')
}

export function sha256Buffer(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

export function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256')
    const stream = createReadStream(filePath)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('end', () => resolve(hash.digest('hex')))
    stream.on('error', reject)
  })
}

function statInfo(filePath) {
  try {
    const st = lstatSync(filePath)
    return { size: st.size, mtime: st.mtimeMs }
  } catch {
    return null
  }
}

async function walkFiles(root, rel, out, market, skipOpts) {
  const dir = rel ? join(root, rel) : root
  let items
  try { items = await readdir(dir, { withFileTypes: true }) } catch { return }
  items.sort((a, b) => a.name.localeCompare(b.name))
  for (const item of items) {
    const childRel = rel ? rel + '/' + item.name : item.name
    if (shouldSkip(childRel, skipOpts) || item.isSymbolicLink()) continue
    if (item.isDirectory()) {
      if (market && /^modules\/[^/]+$/.test(childRel) && existsSync(join(root, childRel, SOURCE_FILE))) {
        market.push(item.name)
        continue
      }
      await walkFiles(root, childRel, out, market, skipOpts)
    } else if (item.isFile()) {
      out.push(childRel)
    }
  }
}

/**
 * 扫描 dataRoot 与对应 DSH 会话目录，返回结构化文件清单与一致性记忆快照字节。
 * 传 hashFiles=true 时流式计算 sha256，不把全部大媒体常驻内存。
 */
export async function scanDataRoot({
  dataRoot,
  dshHomeDir = '',
  workspaceDir = '',
  captureMemory = null,
  excludeMedia = false,
  extraSkip = [],
  hashFiles = true,
  now = new Date(),
  onProgress = () => {},
} = {}) {
  const skipOpts = { excludeMedia, extraSkip }
  const walked = []
  const market = []
  if (dataRoot && existsSync(dataRoot)) {
    await walkFiles(dataRoot, '', walked, market, skipOpts)
  }

  // 记忆库在同临界区取加锁快照：与宿主全量备份一致，快照失败必须抛错，不能留半个库。
  const memoryRoots = ['', ...new Set(walked.map((rel) => memoryPrefix(rel)).filter(Boolean))]
  const memoryBuffers = new Map()
  if (typeof captureMemory === 'function') {
    for (const prefix of memoryRoots) {
      const target = join(dataRoot, prefix)
      if (!existsSync(target)) continue
      const captured = captureMemory(target)
      if (captured && typeof captured[Symbol.iterator] === 'function') {
        for (const [rel, buf] of captured) {
          memoryBuffers.set(prefix + rel, buf)
        }
      }
    }
  }

  let sessionRel = ''
  const walkedSessions = []
  if (workspaceDir && dshHomeDir && existsSync(dshHomeDir)) {
    sessionRel = 'sessions/' + sessionDirName(workspaceDir)
    await walkFiles(dshHomeDir, sessionRel, walkedSessions, null, { excludeMedia: false, extraSkip: [] })
  }

  const total = walked.length + walkedSessions.length
  let done = 0
  let bytes = 0
  const files = []
  const sessions = []
  const skipped = []

  for (const rel of walked) {
    const mr = memoryRel(rel)
    const isMemory = MEMORY_FILES.includes(mr)
    const full = join(dataRoot, rel)
    if (isMemory && memoryBuffers.has(rel)) {
      const buf = memoryBuffers.get(rel)
      const hash = hashFiles ? sha256Buffer(buf) : ''
      bytes += buf.length
      files.push({ rel, hash, size: buf.length, mtime: now.getTime() })
    } else {
      const st = statInfo(full)
      if (!st) {
        skipped.push(rel)
      } else {
        try {
          const hash = hashFiles ? await sha256File(full) : ''
          bytes += st.size
          files.push({ rel, hash, size: st.size, mtime: st.mtime })
        } catch {
          skipped.push(rel)
        }
      }
    }
    onProgress({ done: ++done, total })
  }

  for (const fullRel of walkedSessions) {
    const rel = fullRel.slice(sessionRel.length + 1)
    const full = join(dshHomeDir, fullRel)
    const st = statInfo(full)
    if (!st) {
      skipped.push(fullRel)
    } else {
      try {
        const hash = hashFiles ? await sha256File(full) : ''
        bytes += st.size
        sessions.push({ rel, hash, size: st.size, mtime: st.mtime })
      } catch {
        skipped.push(fullRel)
      }
    }
    onProgress({ done: ++done, total })
  }

  return { files, sessions, sessionRel, market, memoryBuffers, skipped, bytes }
}
