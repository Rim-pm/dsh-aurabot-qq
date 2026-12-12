// 家用电脑端零依赖 Pull 同步与离线导出 CLI。
// 用法：
//   node scripts/pull.mjs pull --url http://server:3000 --token xxx --dir D:\RimBot-Archive
//   node scripts/pull.mjs export [--date 2026-12-12] --dir D:\RimBot-Archive --out D:\RimBot-Exports
//   node scripts/pull.mjs prune --dir D:\RimBot-Archive
//   node scripts/pull.mjs status --dir D:\RimBot-Archive

import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  archiveStatus,
  exportArchive,
  hasObject,
  pruneSnapshots,
  putObject,
  writeSnapshot,
} from '../lib/store.mjs'
import { SCHEMA } from '../lib/zip.mjs'

const BASE_API = '/aurabot/api/ext/archive/sync'

export function parseArgs(argv = []) {
  const args = [...argv]
  const cmd = args[0] && !args[0].startsWith('--') ? args.shift() : 'pull'
  const flags = {}
  for (let i = 0; i < args.length; i++) {
    const k = args[i]
    if (!k.startsWith('--')) continue
    const key = k.slice(2)
    if (key === 'no-prune') { flags.noPrune = true; continue }
    const next = args[i + 1]
    if (next !== undefined && !next.startsWith('--')) {
      flags[key] = next
      i++
    } else {
      flags[key] = true
    }
  }
  return {
    cmd,
    url: String(flags.url || process.env.ARCHIVE_URL || '').trim().replace(/\/+$/, ''),
    token: String(flags.token || process.env.ARCHIVE_TOKEN || '').trim(),
    dir: String(flags.dir || process.env.ARCHIVE_DIR || '').trim(),
    out: String(flags.out || '').trim(),
    date: String(flags.date || '').trim(),
    keepDaily: flags['keep-daily'] !== undefined ? Number(flags['keep-daily']) : 14,
    keepWeekly: flags['keep-weekly'] !== undefined ? Number(flags['keep-weekly']) : 8,
    keepMonthly: flags['keep-monthly'] !== undefined ? Number(flags['keep-monthly']) : 12,
    prune: !flags.noPrune,
  }
}

async function postJson(fetchImpl, url, token, body = {}) {
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
  })
  const data = await res.json().catch(() => null)
  if (!res.ok || !data?.ok) {
    throw new Error(data?.message || `请求失败（HTTP ${res.status}）`)
  }
  return data
}

/** 从远端服务器增量拉取缺失对象并写入本地对象库与当日快照。 */
export async function pullFromServer({
  url,
  token,
  archiveDir,
  keepDaily = 14,
  keepWeekly = 8,
  keepMonthly = 12,
  prune = true,
  fetchImpl = fetch,
  log = console,
} = {}) {
  if (!url) throw new Error('缺少服务器地址（--url 或 ARCHIVE_URL）')
  if (!token) throw new Error('缺少访问密钥（--token 或 ARCHIVE_TOKEN）')
  if (!archiveDir) throw new Error('缺少本地归档目录（--dir 或 ARCHIVE_DIR）')

  const base = url.replace(/\/+$/, '') + BASE_API
  const session = await postJson(fetchImpl, `${base}/session`, token, {})
  const { sessionId, manifest } = session

  let downloaded = 0
  let reused = 0
  let bytesTransferred = 0
  const files = []
  const sessions = []
  const skipped = [...(manifest.skipped || [])]

  try {
    const syncList = async (items, kind, out) => {
      for (const item of items || []) {
        if (hasObject(archiveDir, item.hash)) {
          reused++
          out.push(item)
          continue
        }
        const qs = new URLSearchParams({ session: sessionId, kind, rel: item.rel })
        const res = await fetchImpl(`${base}/object?${qs.toString()}`, {
          headers: { authorization: `Bearer ${token}` },
        })
        if (!res.ok) {
          skipped.push(`${kind}:${item.rel}`)
          log?.warn?.(`跳过无法拉取的文件：${item.rel}（HTTP ${res.status}）`)
          continue
        }
        const buf = Buffer.from(await res.arrayBuffer())
        const serverHash = String(res.headers.get('x-archive-sha256') || '').trim()
        // 以实际传输内容为准校验（若服务端携带头部则先对齐），保证对象库自洽
        const putRes = await putObject(archiveDir, buf, serverHash || '')
        if (putRes.reused) reused++
        else downloaded++
        bytesTransferred += buf.length
        out.push({ rel: item.rel, hash: putRes.hash, size: buf.length, mtime: item.mtime })
      }
    }

    await syncList(manifest.files, 'data', files)
    await syncList(manifest.sessions, 'session', sessions)

    await writeSnapshot(archiveDir, {
      schema: SCHEMA,
      app: 'aurabot',
      date: manifest.date,
      createdAt: manifest.createdAt,
      version: manifest.version || '',
      workspaceDir: manifest.workspaceDir || '',
      market: manifest.market || [],
      files,
      sessions,
      bytes: manifest.bytes || 0,
      skipped,
    })
  } finally {
    await postJson(fetchImpl, `${base}/close`, token, { sessionId }).catch(() => {})
  }

  let pruned = null
  if (prune) {
    pruned = await pruneSnapshots(archiveDir, { keepDaily, keepWeekly, keepMonthly })
  }

  return {
    date: manifest.date,
    files: files.length,
    sessions: sessions.length,
    downloaded,
    reused,
    bytesTransferred,
    skipped,
    pruned,
  }
}

export async function exportLocalArchive({ archiveDir, date = '', outDir = '' } = {}) {
  if (!archiveDir) throw new Error('缺少本地归档目录（--dir 或 ARCHIVE_DIR）')
  return exportArchive({
    archiveDir,
    targetDir: outDir || undefined,
    date,
  })
}

export async function runCli(argv = process.argv.slice(2), deps = {}) {
  const opts = parseArgs(argv)
  const log = deps.log || console
  if (opts.cmd === 'pull') {
    const r = await pullFromServer({
      url: opts.url,
      token: opts.token,
      archiveDir: resolve(opts.dir || 'archive'),
      keepDaily: opts.keepDaily,
      keepWeekly: opts.keepWeekly,
      keepMonthly: opts.keepMonthly,
      prune: opts.prune,
      fetchImpl: deps.fetchImpl,
      log,
    })
    log.log(`拉取完成：${r.date}｜文件 ${r.files} + 会话 ${r.sessions}｜新增对象 ${r.downloaded}（${r.bytesTransferred} B），复用 ${r.reused}`)
    return r
  }
  if (opts.cmd === 'export') {
    const r = await exportLocalArchive({ archiveDir: resolve(opts.dir || 'archive'), date: opts.date, outDir: opts.out ? resolve(opts.out) : '' })
    log.log(`导出完成：${r.file}（快照 ${r.date}，${r.files} 个文件）`)
    return r
  }
  if (opts.cmd === 'prune') {
    const r = await pruneSnapshots(resolve(opts.dir || 'archive'), { keepDaily: opts.keepDaily, keepWeekly: opts.keepWeekly, keepMonthly: opts.keepMonthly })
    log.log(`清理完成：保留 ${r.keptSnapshots} 份快照，淘汰 ${r.droppedSnapshots.length} 份，回收 ${r.removedObjects} 个孤儿对象`)
    return r
  }
  if (opts.cmd === 'status') {
    const s = archiveStatus(resolve(opts.dir || 'archive'))
    log.log(`归档目录：${s.archiveDir}｜对象：${s.objects}（${s.bytes} B）｜快照：${s.snapshots}（最新 ${s.latest || '无'}）`)
    return s
  }
  throw new Error(`未知命令：${opts.cmd}（支持 pull / export / prune / status）`)
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  runCli().catch((err) => {
    console.error(`失败：${err.message}`)
    process.exitCode = 1
  })
}
