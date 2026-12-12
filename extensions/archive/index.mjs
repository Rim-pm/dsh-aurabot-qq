// Aurabot 扩展：长期归档（纯 ESM，零外部依赖）。
//
// 分层架构：
//   lib/zip.mjs         —— 标准备份 ZIP 写入器（兼容宿主 stageRestore 恢复链路）
//   lib/scanner.mjs     —— 数据目录与工作区会话扫描 + 记忆库一致性快照
//   lib/retention.mjs   —— GFS（日/周/月）快照留存规划
//   lib/store.mjs       —— 内容寻址对象库、淘汰与 GC、按日期导出
//   lib/sync-server.mjs —— 服务器轻盘 Pull 同步接口（Bearer 鉴权 + 反代感知限流）
//   scripts/pull.mjs    —— 家用电脑端零依赖增量拉取与离线导出 CLI

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  archiveStatus,
  compactArchive,
  exportArchive,
  pruneSnapshots,
  resolveArchiveDir,
  runArchive,
} from './lib/store.mjs'
import { createSyncServer } from './lib/sync-server.mjs'

const BASE_PATH = '/aurabot/api/ext/archive'
const HHMM_RE = /^([01]?\d|2[0-3]):([0-5]\d)$/

export const defaults = {
  mode: 'local', // local = 本机归档；serverOnly = 仅同步服务（服务器不存对象库）；both = 兼顾
  autoRun: false,
  time: '03:45',
  archiveDir: '',
  exportDir: '',
  excludeMedia: false,
  keepDaily: 14,
  keepWeekly: 8,
  keepMonthly: 12,
  autoPrune: true,
  syncToken: '',
  syncTtlSec: 600,
}

export const settingFields = [
  {
    key: 'mode',
    label: '运行模式',
    type: 'select',
    options: [
      { value: 'local', label: '本地归档（在本机存对象库与历史快照）' },
      { value: 'serverOnly', label: '仅同步服务（服务器轻盘，不本地囤对象）' },
      { value: 'both', label: '本地归档 + 同步服务' },
    ],
    hint: '部署在小磁盘服务器时选「仅同步服务」，由家用电脑跑 scripts/pull.mjs 增量拉取',
  },
  {
    key: 'autoRun',
    label: '每天自动归档',
    type: 'switch',
    hint: '仅在 local / both 模式下生效，到点自动把当天新增/改动存入归档库',
  },
  {
    key: 'time',
    label: '每日归档时间',
    type: 'text',
    placeholder: '03:45',
    hint: '24 小时制 HH:MM（例如 03:45）',
  },
  {
    key: 'archiveDir',
    label: '归档目录（可选）',
    type: 'text',
    placeholder: '留空使用数据目录下的 archive/',
    hint: '可填其它大盘或 NAS 挂载路径；留空保持老版本位置并沿用已有对象库',
  },
  {
    key: 'exportDir',
    label: '导出目录（可选）',
    type: 'text',
    placeholder: '留空使用数据目录下的 backups/',
    hint: '点击「导出 zip」时把合成后的标准恢复包写到这个目录',
  },
  {
    key: 'excludeMedia',
    label: '排除大媒体目录',
    type: 'switch',
    hint: '跳过 imagegen / stickers / bili-shots / douyin / video-out，小盘环境更省空间',
  },
  {
    key: 'keepDaily',
    label: '每日快照保留天数',
    type: 'number',
    min: 0,
    max: 365,
    hint: 'GFS 策略：保留最近 N 天每日快照（日/周/月全填 0 表示永久保留）',
  },
  {
    key: 'keepWeekly',
    label: '每周快照保留周数',
    type: 'number',
    min: 0,
    max: 104,
    hint: 'GFS 策略：保留最近 N 个 ISO 周（每周取最新一天）',
  },
  {
    key: 'keepMonthly',
    label: '每月快照保留月数',
    type: 'number',
    min: 0,
    max: 120,
    hint: 'GFS 策略：保留最近 N 个自然月（每月取最新一天）',
  },
  {
    key: 'autoPrune',
    label: '归档后自动按策略清理',
    type: 'switch',
    hint: '每次自动/手动归档后顺便按上面天数淘汰旧快照并回收孤儿对象',
  },
  {
    key: 'syncToken',
    label: '同步访问密钥（可选）',
    type: 'password',
    hint: '仅 serverOnly / both 使用；留空则复用「扩展 → 联动」Bearer 密钥',
  },
  {
    key: 'syncTtlSec',
    label: '同步会话有效期（秒）',
    type: 'number',
    min: 60,
    max: 3600,
    hint: '家用电脑每次 Pull 拉取窗口的过期时间（60~3600 秒，默认 600）',
  },
]

function normalizeTime(raw) {
  const m = HHMM_RE.exec(String(raw || '').trim())
  return m ? `${m[1].padStart(2, '0')}:${m[2]}` : '03:45'
}

function clampInt(raw, fallback, min, max) {
  const n = Number(raw)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, Math.round(n)))
}

function readBodyOf(api, req) {
  if (typeof api?.core?.http?.body === 'function') return api.core.http.body(req).catch(() => ({}))
  if (req?.body && typeof req.body === 'object') return Promise.resolve(req.body)
  return Promise.resolve({})
}

/** 一次性无损迁移旧 config.json 里的 backup.archive.{ autoRun, time } 到 ext.archive。 */
function migrateLegacySettings(api, dataRoot) {
  const marker = api.dataDir('migrated.json')
  if (existsSync(marker)) return
  let legacy = null
  try {
    const raw = JSON.parse(readFileSync(join(dataRoot, 'config.json'), 'utf8'))
    if (raw && typeof raw.backup?.archive === 'object' && raw.backup.archive) {
      legacy = raw.backup.archive
    }
  } catch { /* 无旧配置文件或解析失败时静默跳过 */ }

  try {
    if (legacy && typeof api.saveSettings === 'function') {
      const patch = {}
      if (legacy.autoRun === true) patch.autoRun = true
      if (typeof legacy.time === 'string' && HHMM_RE.test(legacy.time.trim()) && normalizeTime(legacy.time) !== '03:45') {
        patch.time = normalizeTime(legacy.time)
      }
      if (Object.keys(patch).length) api.saveSettings(patch)
    }
    mkdirSync(dirname(marker), { recursive: true })
    writeFileSync(marker, JSON.stringify({ migratedAt: new Date().toISOString() }, null, 2))
  } catch { /* 写入标记失败不阻断启动 */ }
}

/** @type {import('../../src/modules/aurabot').AurabotModule} */
export default {
  id: 'archive',
  name: '长期归档',
  version: '1.0.0',
  api: 1,
  description: '内容寻址去重归档、GFS 快照留存与按日期导出；支持服务器轻盘 Pull 同步，配合家用电脑增量拉取历史。',
  navGroup: 'market',
  panel: 'panel.js',
  defaults,
  settings: settingFields,

  setup(api, opts = {}) {
    const getConfig = () => api.config?.() || {}
    const dataRoot = opts.dataRoot || dirname(dirname(api.dataDir()))
    migrateLegacySettings(api, dataRoot)

    const dshHomeDir = opts.dshHomeDir || api.lib?.('core/store.js')?.dshHome?.() || dirname(dirname(dataRoot))
    const workspaceDirOf = opts.workspaceDirOf || (() => {
      const hubLib = api.lib?.('chat/hub.js')
      if (typeof hubLib?.workspaceDirOf === 'function') return hubLib.workspaceDirOf(getConfig())
      return String(getConfig().workspaceDir || '')
    })
    const captureMemory = opts.captureMemory !== undefined
      ? opts.captureMemory
      : (api.lib?.('features/memory-store.js')?.captureMemoryBackup || null)

    const settings = () => {
      const s = { ...defaults, ...(api.settings?.() || {}) }
      const mode = ['local', 'serverOnly', 'both'].includes(s.mode) ? s.mode : 'local'
      return {
        ...s,
        mode,
        autoRun: s.autoRun === true,
        time: normalizeTime(s.time),
        archiveDir: String(s.archiveDir || '').trim(),
        exportDir: String(s.exportDir || '').trim(),
        excludeMedia: s.excludeMedia === true,
        keepDaily: clampInt(s.keepDaily, 14, 0, 365),
        keepWeekly: clampInt(s.keepWeekly, 8, 0, 104),
        keepMonthly: clampInt(s.keepMonthly, 12, 0, 120),
        autoPrune: s.autoPrune !== false,
        syncToken: String(s.syncToken || '').trim(),
        syncTtlSec: clampInt(s.syncTtlSec, 600, 60, 3600),
      }
    }

    const currentArchiveDir = () => resolveArchiveDir(dataRoot, settings().archiveDir)
    const currentExportDir = () => {
      const custom = settings().exportDir
      return custom ? resolveArchiveDir(dataRoot, custom) : join(dataRoot, 'backups')
    }

    let job = null
    let timer = null
    let disposed = false

    const policyOf = (st) => ({ keepDaily: st.keepDaily, keepWeekly: st.keepWeekly, keepMonthly: st.keepMonthly })

    const runOnce = async () => {
      const st = settings()
      if (st.mode === 'serverOnly') {
        throw new Error('当前处于「仅同步服务」模式，不在服务器本地落盘归档')
      }
      const archiveDir = currentArchiveDir()
      const res = await runArchive({
        dataRoot,
        archiveDir,
        dshHomeDir,
        workspaceDir: workspaceDirOf(),
        captureMemory,
        excludeMedia: st.excludeMedia,
        version: api.version || '',
        onProgress: (p) => { if (job?.running) job = { ...job, ...p } },
      })
      let pruned = null
      if (st.autoPrune) {
        pruned = await pruneSnapshots(archiveDir, policyOf(st))
      }
      return { ...res, pruned }
    }

    const schedule = () => {
      if (timer) { clearTimeout(timer); timer = null }
      if (disposed) return
      const st = settings()
      if (!st.autoRun || st.mode === 'serverOnly') return
      const [hh, mm] = st.time.split(':').map(Number)
      const next = new Date()
      next.setHours(hh, mm, 0, 0)
      if (next.getTime() <= Date.now()) next.setDate(next.getDate() + 1)
      timer = setTimeout(() => {
        timer = null
        if (disposed || job?.running) return
        job = { running: true, done: 0, total: 0 }
        runOnce()
          .then((result) => {
            job = { running: false, result }
            api.log?.info?.(`定时长期归档完成：${result.date}，新增 ${result.objects} 个对象，复用 ${result.reused}`)
          })
          .catch((error) => {
            job = { running: false, error: error.message }
            api.log?.error?.('定时长期归档失败：', error.message)
          })
          .finally(() => schedule())
      }, next.getTime() - Date.now())
      timer.unref?.()
    }

    const syncServer = createSyncServer({
      api,
      settings,
      getConfig,
      dataRoot,
      dshHomeDir,
      workspaceDirOf,
      captureMemory,
      version: api.version || '',
    })

    // 面板管理路由（不传 access: 'open'，按宿主默认规则仅本机访问）
    api.route('/state', async () => {
      const st = settings()
      const cfg = getConfig()
      const archiveDir = currentArchiveDir()
      const status = st.mode === 'serverOnly'
        ? { archiveDir, objects: 0, bytes: 0, snapshots: 0, latest: null, headDate: null, items: [] }
        : archiveStatus(archiveDir)
      const { syncToken: _secret, ...safeSettings } = st
      return {
        ok: true,
        basePath: BASE_PATH,
        job,
        status,
        snapshots: status.items || [],
        activeSyncSessions: syncServer.activeCount(),
        archiveDir,
        exportDir: currentExportDir(),
        config: {
          ...safeSettings,
          syncTokenSet: Boolean(st.syncToken),
          bridgeHttp: Boolean(cfg.bridge?.http),
        },
      }
    })

    api.route('/run', async () => {
      const st = settings()
      if (st.mode === 'serverOnly') return { ok: false, message: '当前为「仅同步服务」模式；如需本机归档请切换到「本地归档」或「本地 + 同步」' }
      if (job?.running) return { ok: false, message: '上一次归档还在跑' }
      job = { running: true, done: 0, total: 0 }
      runOnce()
        .then((result) => {
          job = { running: false, result }
          api.log?.info?.(`长期归档完成：${result.date}，${result.files} 个文件，新增 ${result.objects} 个对象，复用 ${result.reused}`)
        })
        .catch((error) => {
          job = { running: false, error: error.message }
          api.log?.error?.('长期归档失败：', error.message)
        })
      return { ok: true, message: '开始归档了' }
    })

    api.route('/prune', async () => {
      if (job?.running) return { ok: false, message: '上一次归档还在跑' }
      const st = settings()
      const res = await pruneSnapshots(currentArchiveDir(), policyOf(st))
      api.log?.info?.(`快照淘汰完成：保留 ${res.keptSnapshots} 份快照，淘汰 ${res.droppedSnapshots.length} 份，回收 ${res.removedObjects} 个孤儿对象`)
      return {
        ok: true,
        ...res,
        message: `策略清理完成：保留 ${res.keptSnapshots} 份快照，淘汰 ${res.droppedSnapshots.length} 份，回收 ${res.removedObjects} 个孤儿对象`,
      }
    })

    api.route('/compact', async () => {
      if (job?.running) return { ok: false, message: '上一次归档还在跑' }
      const res = await compactArchive(currentArchiveDir())
      api.log?.info?.(`孤儿对象回收完成：清掉 ${res.removed} 个，保留 ${res.kept} 个`)
      return { ok: true, ...res, message: `清理完成：清掉 ${res.removed} 个孤儿对象，保留 ${res.kept} 个` }
    })

    api.route('/export', async (req) => {
      if (job?.running) return { ok: false, message: '上一次归档还在跑' }
      const body = await readBodyOf(api, req)
      const date = String(body?.date || '').trim()
      job = { running: true, done: 0, total: 0 }
      try {
        const res = await exportArchive({
          archiveDir: currentArchiveDir(),
          targetDir: currentExportDir(),
          dataRoot,
          date,
          version: api.version || '',
          onProgress: (p) => { job = { ...job, ...p } },
        })
        job = { running: false, result: res }
        api.log?.info?.(`归档导出完成：${res.name}（快照 ${res.date}，${res.files} 个文件）`)
        return {
          ok: true,
          file: res.name,
          path: res.file,
          date: res.date,
          files: res.files,
          message: `已导出 ${res.name}（快照 ${res.date}，${res.files} 个文件），可在「系统 → 备份」导入恢复`,
        }
      } catch (error) {
        job = { running: false, error: error.message }
        return { ok: false, message: error.message }
      }
    })

    api.on('config', (next, before) => {
      const a = next?.ext?.archive
      const b = before?.ext?.archive
      if (a?.autoRun !== b?.autoRun || a?.time !== b?.time || a?.mode !== b?.mode) {
        schedule()
      }
    })

    api.onDispose(() => {
      disposed = true
      if (timer) { clearTimeout(timer); timer = null }
      syncServer.dispose()
    })

    schedule()

    return {
      basePath: BASE_PATH,
      runArchive: runOnce,
      pruneSnapshots: () => pruneSnapshots(currentArchiveDir(), policyOf(settings())),
      compactArchive: () => compactArchive(currentArchiveDir()),
      exportArchive: (date = '') => exportArchive({ archiveDir: currentArchiveDir(), targetDir: currentExportDir(), dataRoot, date, version: api.version || '' }),
      status: () => archiveStatus(currentArchiveDir()),
      activeSyncSessions: () => syncServer.activeCount(),
    }
  },
}
