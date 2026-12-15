// 备份管理与受控下载开放接口：列表查询、全量/仅配置打包、云备份触发、WebDAV 远端列表与开关门禁流式下载。

import { closeSync, createReadStream, existsSync, lstatSync, openSync, readdirSync, readSync, realpathSync, statSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { redactTokens } from './core-routes.mjs'

const DOWNLOAD_NAME_RE = /^aurabot-(?:backup|config|archive)-[A-Za-z0-9_-]{4,48}\.zip$/
const PUSH_NAME_RE = /^aurabot-(?:backup|config)-\d{8}-\d{4}\.zip$/

export function backupKind(name) {
  const s = String(name || '')
  if (s.startsWith('aurabot-config-')) return 'config'
  if (s.startsWith('aurabot-archive-')) return 'archive'
  return 'full'
}

function sanitizeRemoteUrl(raw) {
  const s = String(raw || '').trim()
  if (!s) return ''
  try {
    const u = new URL(s)
    u.username = ''
    u.password = ''
    return redactTokens(u.toString())
  } catch {
    return redactTokens(s.replace(/\/\/[^/@\s]+@/, '//'))
  }
}

function redactSecret(msg, remote, pushLib) {
  let out = String(msg ?? '')
  const secrets = [remote?.token, remote?.webdav?.password].map((v) => String(v || '')).filter(Boolean)
  for (const sec of secrets) {
    if (typeof pushLib?.redact === 'function') out = pushLib.redact(out, sec)
    else out = out.split(sec).join('***')
  }
  return redactTokens(out)
}

function computeNextAt(timeStr, nowMs) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(timeStr || '03:30').trim())
  if (!m) return null
  const hh = Number(m[1])
  const mm = Number(m[2])
  if (hh < 0 || hh > 23 || mm < 0 || mm > 59) return null
  const next = new Date(nowMs)
  next.setHours(hh, mm, 0, 0)
  if (next.getTime() <= nowMs) next.setDate(next.getDate() + 1)
  return next.toISOString()
}

export function remoteSummary(cfg, nowMs = Date.now()) {
  const r = cfg?.backup?.remote || {}
  const provider = r.provider === 'webdav' ? 'webdav' : 'gitee'
  const configured = provider === 'webdav'
    ? Boolean(r.webdav?.url && r.webdav?.username && r.webdav?.password)
    : Boolean(r.owner && r.repo && r.token)
  const target = provider === 'webdav'
    ? sanitizeRemoteUrl(r.webdav?.url || '')
    : (r.owner && r.repo ? `${r.owner}/${r.repo}` : '')
  const enabled = Boolean(r.enabled)
  const time = String(r.time || '03:30')
  const keep = Math.max(1, Math.round(Number(r.keep) || 7))
  const configOnly = provider === 'webdav' && r.webdav?.configOnly === true
  return {
    configured,
    enabled,
    provider,
    target,
    time,
    keep,
    configOnly,
    nextAt: enabled ? computeNextAt(time, nowMs) : null,
  }
}

function resolveDownloadFile(rootDir, name) {
  if (!DOWNLOAD_NAME_RE.test(name)) return null
  const dirRaw = join(rootDir, 'backups')
  if (!existsSync(dirRaw)) return null
  let backupsDir = ''
  try { backupsDir = realpathSync(dirRaw) } catch { return null }
  const candidate = join(backupsDir, name)
  let lst
  try { lst = lstatSync(candidate) } catch { return null }
  if (!lst.isFile() || lst.isSymbolicLink()) return null
  let realTarget = ''
  try { realTarget = realpathSync(candidate) } catch { return null }
  const rel = relative(backupsDir, realTarget)
  if (!rel || rel.includes('..') || rel.includes('/') || rel.includes('\\')) return null
  if (process.platform === 'win32' ? rel.toLowerCase() !== name.toLowerCase() : rel !== name) return null
  return { path: realTarget, size: lst.size, mtimeMs: lst.mtimeMs }
}

export function parseByteRange(rangeHeader, size) {
  if (!rangeHeader) return null
  const m = /^bytes=(\d*)-(\d*)$/i.exec(String(rangeHeader).trim())
  if (!m || size <= 0) return { unsatisfiable: true }
  const [, rawStart, rawEnd] = m
  if (!rawStart && !rawEnd) return { unsatisfiable: true }
  if (!rawStart) {
    const suffix = Number(rawEnd)
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return { unsatisfiable: true }
    return { start: Math.max(0, size - suffix), end: size - 1 }
  }
  const start = Number(rawStart)
  const end = rawEnd ? Math.min(size - 1, Number(rawEnd)) : size - 1
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= size || start > end) {
    return { unsatisfiable: true }
  }
  return { start, end }
}

function listBackupsFallback(rootDir) {
  const dir = join(rootDir, 'backups')
  if (!existsSync(dir)) return []
  try {
    return readdirSync(dir)
      .filter((n) => n.endsWith('.zip') && n !== 'incoming.zip')
      .map((name) => {
        const st = statSync(join(dir, name))
        return { name, bytes: st.size, at: st.mtimeMs }
      })
      .sort((a, b) => b.at - a.at)
  } catch {
    return []
  }
}

export function mountBackupRoutes(kit, api, {
  dataRoot,
  settings,
  backupLib,
  backupPushLib,
  now = () => Date.now(),
} = {}) {
  const { open, openWrite, readBody, query, send } = kit
  const rootDir = dataRoot || dirname(dirname(api.dataDir()))
  const cfgOf = () => api.config?.() || {}
  const settingOf = () => (typeof settings === 'function' ? settings() : api?.settings?.()) || {}
  const getDownloadEnabled = () => Boolean(settingOf().allowBackupDownload)

  let backupJob = null
  let pushJob = null

  const getBackupLib = () => {
    if (backupLib) return backupLib
    try { return api.lib?.('core/backup.js') || null } catch { return null }
  }

  const getBackupPushLib = () => {
    if (backupPushLib) return backupPushLib
    try { return api.lib?.('core/backup-push.js') || null } catch { return null }
  }

  const listBackups = () => {
    const lib = getBackupLib()
    if (typeof lib?.listBackups === 'function') return lib.listBackups()
    return listBackupsFallback(rootDir)
  }

  const resolveWorkspaceDir = (cfg) => {
    let workspaceDir = cfg.workspaceDir || ''
    try {
      const hubLib = api.lib?.('chat/hub.js')
      if (typeof hubLib?.workspaceDirOf === 'function') workspaceDir = hubLib.workspaceDirOf(cfg)
    } catch {}
    return workspaceDir
  }

  const getSystemSummary = () => {
    const backups = listBackups()
    return {
      last: backups[0] ?? null,
      count: backups.length,
      running: Boolean(backupJob?.running),
      done: Number(backupJob?.done || 0),
      total: Number(backupJob?.total || 0),
      ...(backupJob?.running ? { configOnly: Boolean(backupJob.configOnly) } : {}),
      ...(backupJob?.error ? { error: backupJob.error } : {}),
    }
  }

  open('/backups', async () => {
    const downloadEnabled = getDownloadEnabled()
    const list = listBackups()
    return {
      ok: true,
      downloadEnabled,
      job: backupJob,
      items: list.map((item) => ({
        name: item.name,
        kind: backupKind(item.name),
        bytes: item.bytes,
        at: item.at,
        downloadable: Boolean(downloadEnabled && DOWNLOAD_NAME_RE.test(item.name)),
      })),
      count: list.length,
      remote: remoteSummary(cfgOf(), now()),
      pushJob,
    }
  })

  openWrite('/backup/create', async (req) => {
    if (backupJob?.running) return { ok: false, message: '上一个备份还在打包' }
    if (pushJob?.running) return { ok: false, message: '正在推送云备份，等这轮推完再打包' }
    const lib = getBackupLib()
    if (typeof lib?.createBackup !== 'function') {
      return { ok: false, message: '当前宿主不支持从扩展触发备份' }
    }
    const b = await readBody(req)
    const configOnly = b?.configOnly === true
    const cfg = cfgOf()
    const workspaceDir = resolveWorkspaceDir(cfg)
    backupJob = {
      running: true,
      configOnly,
      done: 0,
      total: 0,
      startedAt: now(),
      finishedAt: 0,
      result: null,
      error: '',
    }
    lib.createBackup({
      version: api.version || '',
      workspaceDir,
      configOnly,
      onProgress: (p) => { backupJob = { ...backupJob, ...p } },
    })
      .then((result) => {
        backupJob = {
          ...backupJob,
          running: false,
          finishedAt: now(),
          result,
          error: '',
        }
        api.log?.info?.(`手机端${configOnly ? '仅配置' : ''}备份完成：${result.name}，${result.files} 个文件`)
      })
      .catch((error) => {
        const msg = redactSecret(error?.message || String(error), cfgOf()?.backup?.remote, getBackupPushLib())
        backupJob = {
          ...backupJob,
          running: false,
          finishedAt: now(),
          error: msg,
        }
        api.log?.error?.('手机端备份失败：', msg)
      })
    return { ok: true, configOnly, message: configOnly ? '开始打包仅配置备份了' : '开始打包了' }
  }, { max: 3, json: false })

  openWrite('/backup/push', async (req) => {
    if (pushJob?.running) return { ok: false, message: '上一次云备份推送还在进行中' }
    if (backupJob?.running) return { ok: false, message: '正在打包，等这轮打包完再推' }
    const pushLib = getBackupPushLib()
    if (typeof pushLib?.pushBackup !== 'function') {
      return { ok: false, message: '当前宿主不支持从扩展触发云备份推送' }
    }
    const cfg = cfgOf()
    const remote = cfg?.backup?.remote || {}
    const provider = remote.provider === 'webdav' ? 'webdav' : 'gitee'
    if (provider === 'webdav') {
      if (!remote.webdav?.url || !remote.webdav?.username || !remote.webdav?.password) {
        return { ok: false, code: 400, message: '先在面板填好 WebDAV 地址、用户名和密码' }
      }
    } else if (!remote.owner || !remote.repo || !remote.token) {
      return { ok: false, code: 400, message: '先在面板填好 Gitee 用户名、仓库名和私人令牌' }
    }

    const b = await readBody(req)
    const pack = b?.pack === true
    const name = String(b?.name || '').trim()
    const explicitConfigOnly = typeof b?.configOnly === 'boolean' ? b.configOnly : null

    if (provider === 'gitee' && explicitConfigOnly === true) {
      return { ok: false, code: 400, message: 'Gitee 云备份目前只支持完整备份，仅配置备份请使用 WebDAV' }
    }
    const configOnly = provider === 'webdav' ? (explicitConfigOnly ?? (remote.webdav?.configOnly === true)) : false

    const bLib = getBackupLib()
    if (pack && typeof bLib?.createBackup !== 'function') {
      return { ok: false, message: '当前宿主不支持从扩展触发打包' }
    }

    let resolvedSourceName = pack ? '' : name
    if (!pack) {
      const localItems = listBackups()
      if (name) {
        if (!PUSH_NAME_RE.test(name)) {
          return { ok: false, code: 400, message: '备份文件名格式不对' }
        }
        if (!localItems.some((item) => item.name === name)) {
          return { ok: false, code: 400, message: '服务器上找不到要推送的备份：' + name }
        }
        if (provider === 'gitee') {
          if (!name.startsWith('aurabot-backup-')) {
            return { ok: false, code: 400, message: 'Gitee 云备份仅支持完整备份（aurabot-backup-*.zip）' }
          }
          const latestFull = localItems.find((item) => /^aurabot-backup-\d{8}-\d{4}\.zip$/.test(item.name))
          if (latestFull && latestFull.name !== name) {
            return { ok: false, code: 400, message: `Gitee 云备份目前只推送最新完整备份（${latestFull.name}）` }
          }
        }
      } else {
        const re = configOnly ? /^aurabot-config-\d{8}-\d{4}\.zip$/ : /^aurabot-backup-\d{8}-\d{4}\.zip$/
        const hit = localItems.find((item) => re.test(item.name))
        if (!hit) {
          return { ok: false, code: 400, message: configOnly ? '还没有仅配置备份文件，先打包一份再推' : '还没有完整备份文件，先打包一份再推' }
        }
        if (provider === 'webdav') resolvedSourceName = hit.name
      }
    }

    const startedAt = now()
    pushJob = {
      running: true,
      stage: pack ? 'packing' : 'pushing',
      pack,
      configOnly,
      sourceName: resolvedSourceName,
      done: 0,
      total: 0,
      ok: null,
      startedAt,
      finishedAt: 0,
      message: '',
      error: '',
      result: null,
    }

    ;(async () => {
      let sourceName = resolvedSourceName
      if (pack) {
        const result = await bLib.createBackup({
          version: api.version || '',
          workspaceDir: resolveWorkspaceDir(cfg),
          configOnly,
          onProgress: (p) => {
            pushJob = { ...pushJob, done: Number(p?.done || 0), total: Number(p?.total || 0) }
          },
        })
        sourceName = result.name
        pushJob = { ...pushJob, stage: 'pushing', sourceName }
        api.log?.info?.(`手机端${configOnly ? '仅配置' : ''}云备份打包完成：${result.name}，${result.files} 个文件`)
      }
      const r = await pushLib.pushBackup(remote, {
        version: api.version || '',
        sourceName,
      })
      const msg = redactSecret(r?.message || '云备份推送完成', remote, pushLib)
      pushJob = {
        ...pushJob,
        running: false,
        stage: '',
        ok: true,
        finishedAt: now(),
        message: msg,
        error: '',
        result: r ? { ...r, message: msg } : null,
      }
      api.log?.info?.(`手机端云备份推送完成：${msg}`)
    })().catch((error) => {
      const errMsg = redactSecret(error?.message || String(error), remote, pushLib)
      pushJob = {
        ...pushJob,
        running: false,
        stage: '',
        ok: false,
        finishedAt: now(),
        message: '',
        error: errMsg,
      }
      api.log?.error?.('手机端云备份推送失败：', errMsg)
    })

    return {
      ok: true,
      pack,
      configOnly,
      sourceName: resolvedSourceName,
      message: pack ? '已开始打包并推送到云备份' : '已开始推送到云备份',
    }
  }, { max: 2, json: false, rateMessage: '云备份触发太频繁，请稍后再试' })

  open('/backup/remote/list', async () => {
    const pushLib = getBackupPushLib()
    if (typeof pushLib?.listWebdavBackups !== 'function') {
      return { ok: false, message: '当前宿主不支持查看云端备份列表' }
    }
    const remote = cfgOf()?.backup?.remote || {}
    if (remote.provider !== 'webdav') {
      return { ok: false, code: 400, message: '目前仅 WebDAV 支持查看远端备份列表（Gitee 请前往私有仓库查看）' }
    }
    if (!remote.webdav?.url || !remote.webdav?.username || !remote.webdav?.password) {
      return { ok: false, code: 400, message: '先在面板填好 WebDAV 地址、用户名和密码' }
    }
    try {
      const r = await pushLib.listWebdavBackups(remote)
      return { ok: true, provider: 'webdav', files: Array.isArray(r?.files) ? r.files : [] }
    } catch (error) {
      return { ok: false, message: redactSecret(error?.message || String(error), remote, pushLib) }
    }
  }, { max: 6, bucket: 'backup:remote-list' })

  open('/backup/download', async (req, res) => {
    const method = String(req?.method || 'GET').toUpperCase()
    if (method !== 'GET' && method !== 'HEAD') {
      return send(res, 405, { ok: false, code: 405, message: '仅支持 GET/HEAD 请求' })
    }
    if (!getDownloadEnabled()) {
      return send(res, 403, { ok: false, code: 403, message: '手机下载备份已关闭（可在面板「模块 → 手机控制台」开启）' })
    }
    const q = query(req)
    const name = String(q?.name || '').trim()
    if (!name) return send(res, 400, { ok: false, code: 400, message: '缺少备份文件名' })
    if (!DOWNLOAD_NAME_RE.test(name)) return send(res, 400, { ok: false, code: 400, message: '备份文件名格式不对' })
    const found = resolveDownloadFile(rootDir, name)
    if (!found) return send(res, 404, { ok: false, code: 404, message: '备份文件不存在' })

    const range = parseByteRange(req?.headers?.range, found.size)
    if (range?.unsatisfiable) {
      res.statusCode = 416
      res.setHeader?.('content-range', `bytes */${found.size}`)
      res.setHeader?.('cache-control', 'no-store')
      res.end?.()
      return undefined
    }

    const start = range ? range.start : 0
    const end = range ? range.end : Math.max(0, found.size - 1)
    const length = found.size === 0 ? 0 : (end - start + 1)

    res.statusCode = range ? 206 : 200
    res.setHeader?.('content-type', 'application/zip')
    res.setHeader?.('content-disposition', `attachment; filename="${name}"`)
    res.setHeader?.('content-length', String(length))
    res.setHeader?.('accept-ranges', 'bytes')
    res.setHeader?.('cache-control', 'no-store')
    res.setHeader?.('x-content-type-options', 'nosniff')
    res.setHeader?.('etag', `"${found.size}-${Math.trunc(found.mtimeMs)}"`)
    if (range) res.setHeader?.('content-range', `bytes ${start}-${end}/${found.size}`)

    api.log?.info?.(`手机端下载备份：${name}（${length} 字节，来源 ${kit.clientIp(req)}）`)

    if (method === 'HEAD' || length === 0) {
      res.end?.(Buffer.alloc(0))
      return undefined
    }

    if (typeof res?.write === 'function' && typeof res?.on === 'function') {
      return new Promise((resolve) => {
        let settled = false
        const finish = () => {
          if (settled) return
          settled = true
          resolve(undefined)
        }
        const stream = createReadStream(found.path, { start, end })
        const cleanup = () => {
          if (!stream.destroyed) stream.destroy()
          finish()
        }
        res.on('close', cleanup)
        res.on('error', cleanup)
        res.on('finish', finish)
        stream.on('error', () => {
          if (!res.headersSent) res.statusCode = 500
          try { res.end?.() } catch {}
          finish()
        })
        stream.pipe(res)
      })
    }

    // 兼容无流式 write 接口的测试桩：按指定字节区间同步读取后一次性回传。
    const buf = Buffer.allocUnsafe(length)
    const fd = openSync(found.path, 'r')
    try {
      let offset = 0
      while (offset < length) {
        const n = readSync(fd, buf, offset, length - offset, start + offset)
        if (!n) break
        offset += n
      }
      res.end?.(offset === length ? buf : buf.subarray(0, offset))
    } finally {
      closeSync(fd)
    }
    return undefined
  }, { binary: true, max: 6, bucket: 'backup:download', rateMessage: '下载太频繁，请稍后再试' })

  return {
    getBackupJob: () => backupJob,
    getPushJob: () => pushJob,
    getSystemSummary,
    getDownloadEnabled,
  }
}
