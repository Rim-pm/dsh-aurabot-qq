// 核心聚合与控制开放接口：info、send、overview、self、memory、expression、platforms、system、logs、persona/use、backup/create。

import { existsSync, readdirSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'

const HEX_RE = /[0-9a-f]{32,}/gi
const QUERY_SECRET_RE = /([?&](?:token|access_token|secret)=)[^&#\s]+/gi
const DOUYIN_APP_PERMS = [['douyinBrowse', 'browse'], ['douyinLike', 'like'], ['douyinComment', 'comment'], ['douyinShareOwner', 'shareOwner'], ['douyinDm', 'dm']]
const HEYBOX_APP_PERMS = [['heyboxBrowse', 'browse'], ['heyboxLike', 'like'], ['heyboxComment', 'comment'], ['heyboxPost', 'post']]

export function redactTokens(value) {
  const walk = (v) => typeof v === 'string'
    ? v.replace(QUERY_SECRET_RE, '$1***').replace(HEX_RE, (m) => '（已脱敏…' + m.slice(-4) + '）')
    : Array.isArray(v)
      ? v.map(walk)
      : v && typeof v === 'object'
        ? Object.fromEntries(Object.entries(v).map(([k, x]) => (/token|secret/i.test(k) && typeof x === 'string' && x
          ? [k, '（已脱敏…' + String(x).slice(-4) + '）']
          : [k, walk(x)])))
        : v
  return walk(value)
}

export function groupResponseMode(cfg, groupId) {
  const id = String(groupId)
  if (!(cfg?.allow?.groups || []).map(String).includes(id)) return 'off'
  return (cfg?.group?.moduleOnlyGroups || []).map(String).includes(id) ? 'modules' : 'chat'
}

export function safeId(id) {
  return String(id || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40)
}

/** 从 qzone-social.state().history（最多 15 条）按本地今日近似聚合日报。 */
export function approxQzoneReport(qzoneState, now = new Date()) {
  if (!qzoneState || typeof qzoneState !== 'object') return null
  const pad = (n) => String(n).padStart(2, '0')
  const date = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  const end = start + 86_400_000
  const history = Array.isArray(qzoneState.history) ? qzoneState.history : []
  const todayItems = history.filter((item) => {
    const at = Number(item?.at) || 0
    return at >= start && at < end
  })
  const lastRun = Number(qzoneState.lastRun) || 0
  const ranToday = lastRun >= start && lastRun < end
  if (!ranToday && !todayItems.length) return null

  let reply = 0
  let like = 0
  let post = 0
  let maxAt = ranToday ? lastRun : 0
  for (const item of todayItems) {
    if (item.kind === 'reply') reply++
    else if (item.kind === 'like') like++
    else if (item.kind === 'comment') post++
    const at = Number(item.at) || 0
    if (at > maxAt) maxAt = at
  }
  return { date, reply, like, post, runs: 1, lastAt: maxAt, approx: true }
}

function permLevel(v) {
  return v === 'off' || v === 'owner' || v === 'all' ? v : 'owner'
}

function appPerms(perms, pairs) {
  return Object.fromEntries(pairs.map(([k, out]) => [out, permLevel(perms?.[k])]))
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

export function mountCoreRoutes(kit, api, {
  startedAt = Date.now(),
  dataRoot,
  backupLib,
  getBudgetSummary,
} = {}) {
  const { open, openWrite, readBody, query } = kit
  const rootDir = dataRoot || dirname(dirname(api.dataDir()))
  const cfgOf = () => api.config?.() || {}

  let backupJob = null

  const getBackupLib = () => {
    if (backupLib) return backupLib
    try { return api.lib?.('core/backup.js') || null } catch { return null }
  }

  const listBackups = () => {
    const lib = getBackupLib()
    if (typeof lib?.listBackups === 'function') return lib.listBackups()
    return listBackupsFallback(rootDir)
  }

  const startBackupJob = () => {
    if (backupJob?.running) return { ok: false, message: '上一个备份还在打包' }
    const lib = getBackupLib()
    if (typeof lib?.createBackup !== 'function') {
      return { ok: false, message: '当前宿主不支持从扩展触发备份' }
    }
    const cfg = cfgOf()
    let workspaceDir = cfg.workspaceDir || ''
    try {
      const hubLib = api.lib?.('chat/hub.js')
      if (typeof hubLib?.workspaceDirOf === 'function') workspaceDir = hubLib.workspaceDirOf(cfg)
    } catch {}
    backupJob = { running: true, done: 0, total: 0 }
    lib.createBackup({
      version: api.version || '',
      workspaceDir,
      onProgress: (p) => { backupJob = { ...backupJob, ...p } },
    })
      .then((result) => {
        backupJob = { running: false, result }
        api.log?.info?.(`手机端备份完成：${result.name}，${result.files} 个文件`)
      })
      .catch((error) => {
        backupJob = { running: false, error: error.message }
        api.log?.error?.('手机端备份失败：', error.message)
      })
    return { ok: true, message: '开始打包了' }
  }

  const sendFallback = async ({ target, text } = {}) => {
    const cfg = cfgOf()
    const t = String(target || `private:${cfg.ownerQQ || ''}`)
    const m = /^(private|group):(\d+)$/.exec(t)
    if (!m) return { ok: false, message: '目标格式不对（要写 private:QQ号 或 group:群号）' }
    const mode = cfg.bridge?.allowTargets || 'whitelist'
    if (mode !== 'all') {
      const ok = m[1] === 'private'
        ? [String(cfg.ownerQQ || ''), ...((cfg.allow?.private) || []).map(String)]
        : ((cfg.allow?.groups) || []).map(String)
      if (!ok.includes(m[2])) return { ok: false, message: '不在白名单里，不能发' }
    }
    if (!String(text || '').trim()) return { ok: false, message: '要说点什么' }
    await api.core?.hub?.deliver?.(t, String(text))
    const nextCfg = cfgOf()
    const status = !nextCfg.enabled ? 'disabled' : nextCfg.dryRun ? 'dryrun' : 'sent'
    const message = status === 'disabled' ? '总开关关着，没真发' : status === 'dryrun' ? '试运行，只进了日志' : '发出去了'
    return { ok: true, status, message }
  }

  open('/info', async () => {
    const bridgeOps = api.core?.bridge?.ops
    if (typeof bridgeOps?.info === 'function') {
      const r = await bridgeOps.info()
      return { startedAt, ...r }
    }
    const cfg = cfgOf()
    const mods = api.core?.modules?.status?.() || []
    return {
      ok: true,
      version: api.version || '',
      apiVersion: api.apiVersion || 1,
      startedAt,
      online: api.core?.onebot?.state === 'connected',
      login: null,
      enabled: Boolean(cfg.enabled),
      dryRun: Boolean(cfg.dryRun),
      mood: api.use?.('mood')?.label?.() || '',
      modules: mods.map((m) => ({ id: m.id, name: m.name, running: m.running })),
    }
  })

  openWrite('/send', async (req) => {
    const b = await readBody(req)
    const bridgeOps = api.core?.bridge?.ops
    if (typeof bridgeOps?.send === 'function') {
      const r = await bridgeOps.send(b)
      if (!r?.ok) return r
      const cfg = cfgOf()
      const status = r.status || (!cfg.enabled ? 'disabled' : cfg.dryRun ? 'dryrun' : 'sent')
      return { ...r, status }
    }
    return sendFallback(b)
  }, { write: true, json: true, max: 30, bucket: 'core:send' })

  openWrite('/persona/use', async (req) => {
    const b = await readBody(req)
    const id = safeId(b?.id)
    const cfg = cfgOf()
    if (!api.core?.personas?.read?.(id)) return { ok: false, message: '没有这个人格' }
    if (id !== safeId(cfg.persona?.current) && api.core?.hub?.busy?.()) {
      return { ok: false, message: '她正在回复或在忙后台的事，等这一轮结束再切' }
    }
    api.setConfig?.({ persona: { ...(cfg.persona || {}), current: id } })
    api.log?.info?.(`手机端切换人格 → ${id}`)
    return { ok: true, current: id, message: '切换好了，下一轮回复起生效' }
  }, { max: 6 })

  openWrite('/backup/create', async () => startBackupJob(), { max: 3, json: false })

  open('/overview', async () => {
    const m = api.use?.('mood')?.state?.() ?? { value: 0, label: '心情模块关着', reason: '' }
    const s = api.core?.hub?.stats?.() || {}
    const budget = typeof getBudgetSummary === 'function' ? getBudgetSummary() : undefined
    return {
      ok: true,
      mood: { value: m.value ?? 0, label: m.label ?? '', reason: m.reason ?? '', emotionTop: m.emotionTop ?? null },
      outbox: { count: 0, oldestAt: 0, unavailable: true },
      stats: { received: s.received ?? 0, sent: s.sent ?? 0, voice: s.voice ?? 0, stickers: s.stickers ?? 0, errors: s.errors ?? 0, day: s.day ?? '' },
      ...(budget ? { budget } : {}),
    }
  })

  open('/self', async () => {
    const cfg = cfgOf()
    const p = api.core?.personas?.read?.(cfg.persona?.current)
    if (!p) return { ok: false, message: '当前人格不存在' }
    const body = String(p.body || '')
    const mem = api.use?.('memory')
    const memStats = mem?.stats?.()
    return {
      ok: true,
      persona: { id: p.id, name: p.name, tags: p.tags || [], chars: body.length, body },
      prefs: { voiceEngine: cfg.voice?.engine || 'auto' },
      memory: { count: memStats?.count ?? 0, lastConsolidate: mem?.lastConsolidate?.() ?? 0 },
    }
  })

  open('/memory', async () => {
    const mem = api.use?.('memory')
    const s = mem?.stats?.() || {}
    return {
      ok: true,
      count: s.count ?? 0,
      archived: s.outdated ?? 0,
      auto: s.auto ?? 0,
      events: s.events ?? 0,
      lastConsolidate: mem?.lastConsolidate?.() ?? 0,
      vectorReady: Boolean(s.vectorReady),
      vectorMode: s.vectorMode || '',
      assoc: s.assoc ?? 0,
    }
  })

  open('/expression', async () => {
    const stickers = api.use?.('stickers')
    const sg = api.use?.('song')?.status?.()
    const img = api.use?.('imagegen')
    let imageEnabled = false
    let imageReason = '生图模块没开'
    if (img) {
      try {
        imageEnabled = Boolean(img.enabled?.())
        imageReason = imageEnabled ? '' : String(img.notReadyReason?.() || '')
      } catch { imageReason = '' }
    }
    return {
      ok: true,
      stickers: { count: stickers?.library?.()?.items?.length ?? 0 },
      song: {
        enabled: Boolean(sg?.enabled),
        ready: Boolean(sg?.ready),
        current: sg?.current ?? null,
        queue: Array.isArray(sg?.queue) ? sg.queue : [],
      },
      image: { enabled: imageEnabled, reason: imageReason },
      voice: { edgeInstalled: Boolean(api.use?.('voice')?.edgeInstalled?.()) },
    }
  })

  open('/platforms', async () => {
    const cfg = cfgOf()
    const perms = cfg.profilePerms || {}
    const hb = cfg.heybox || {}
    const q = api.use?.('qzone-social')?.state?.() ?? null
    let dy = null
    try { dy = await api.use?.('douyin-save')?.stats?.() } catch (error) { api.log?.debug?.('读抖音统计失败：', error.message) }
    return {
      ok: true,
      qzone: {
        count: q?.count ?? 0,
        lastRun: q?.lastRun ?? 0,
        history: Array.isArray(q?.history) ? q.history : [],
        report: approxQzoneReport(q),
      },
      douyin: {
        perms: appPerms(perms, DOUYIN_APP_PERMS),
        todaySaved: dy?.todaySaved ?? null,
        queue: dy?.queue ?? null,
        queueAt: dy?.queueAt ?? null,
      },
      heybox: {
        perms: appPerms(perms, HEYBOX_APP_PERMS),
        enabled: Boolean(hb.enabled),
        intervalHours: hb.intervalHours ?? 4,
        maxRunsPerDay: hb.maxRunsPerDay ?? 6,
        perRun: hb.perRun ?? 3,
        likeDaily: hb.likeDaily ?? 10,
        commentDaily: hb.commentDaily ?? 3,
        maxPostsPerDay: hb.maxPostsPerDay ?? 3,
      },
    }
  })

  open('/system', async () => {
    const c = cfgOf()
    const list = api.core?.modules?.status?.() || []
    const g = c.group || {}
    const groupIds = [...new Set([
      ...(c.allow?.groups || []),
      ...(g.moduleOnlyGroups || []),
      ...Object.keys(g.overrides || {}),
      ...(c.memory?.passiveGroups || []),
    ].map(String))]
    const backups = listBackups()
    const s = c.snowluma || {}
    const auto = c.gateway === 'onebot' || (s.httpUrl && s.wsUrl) ? null : api.core?.snowluma?.endpoint?.()
    return {
      ok: true,
      endpoint: redactTokens({ httpUrl: s.httpUrl || auto?.httpUrl || '', wsUrl: s.wsUrl || auto?.wsUrl || '' }),
      modules: { total: list.length, running: list.filter((m) => m.running !== null).length },
      backup: {
        last: backups[0] ?? null,
        count: backups.length,
        running: Boolean(backupJob?.running),
        done: Number(backupJob?.done || 0),
        total: Number(backupJob?.total || 0),
      },
      settings: {
        privateWhitelist: (c.allow?.private || []).map(String),
        groups: groupIds.map((id) => ({ id, mode: groupResponseMode(c, id) })),
        memberFilter: { enabled: c.memberFilter?.enabled !== false, rules: Array.isArray(c.memberFilter?.rules) ? c.memberFilter.rules : [] },
        dangerConfirm: c.security?.dangerConfirm !== false,
      },
    }
  })

  open('/logs', async (req) => {
    const q = query(req)
    const limit = Math.min(500, Math.max(1, Number(q.limit) || 300))
    const entries = api.core?.logger?.recent?.(limit, { level: q.level || '', area: q.area || '' }) || []
    return { ok: true, entries }
  })

  return { getBackupJob: () => backupJob }
}
