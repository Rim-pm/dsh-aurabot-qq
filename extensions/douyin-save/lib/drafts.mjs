// 抖音 / B 站服务端草稿箱存储、串行抓取队列、子任务状态机、幂等去重与自动配额清理。

import { randomBytes } from 'node:crypto'
import {
  existsSync, lstatSync, mkdirSync, readdirSync, readFileSync,
  realpathSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { pickLink, platformOf, isShortLink, classifyLink } from './links.mjs'
import {
  DRAFT_MAX_IMAGES, mmss, oneLine, safeName,
  detectFfmpeg, materializeMedia, extractBgmToFile,
} from './media.mjs'
import { transcribePost, understandStatus } from './understand.mjs'

export const DRAFT_ID_RE = /^[a-z0-9-]{6,40}$/
export const ASSET_KEY_RE = /^(?:cover|video|bgm|(?:img|thumb)-(?:0[1-9]|[12]\d|30))$/
export const REQUEST_ID_RE = /^[a-zA-Z0-9._:-]{1,80}$/
export const PRUNE_INTERVAL_MS = 15 * 60 * 1000
export const ORPHAN_AGE_MS = 60 * 60 * 1000
export const IDEM_TTL_MS = 60_000
export const IDEM_MAX_ENTRIES = 128

const SUBJOB_KEYS = new Set(['transcript', 'bgm', 'comments'])
const ACTIVE_STATUSES = new Set(['queued', 'fetching'])

/** 脱敏错误与外部文本：清除本地绝对路径、Bearer 凭据、Cookie 与带签名的第三方链接。 */
export function sanitizeDraftError(raw) {
  if (typeof raw !== 'string') return ''
  return raw
    .replace(/[\x00-\x1f\x7f]/g, ' ')
    .replace(/Bearer\s+[^\s]+/gi, 'Bearer ***')
    .replace(/(?:douyinCookie|biliCookie|cookie|sessdata|token|secret|password)\s*[=:]\s*[^\s;,)]+/gi, '[secret]')
    .replace(/https?:\/\/[^\s）)]+/gi, '[url]')
    .replace(/[A-Za-z]:\\[^\s）)]+/g, '[path]')
    .replace(/\/(?:opt|home|Users|tmp|var|etc|root)\/[^\s）)]+/g, '[path]')
    .trim()
    .slice(0, 200)
}

function makeDraftId(nowMs) {
  const ts = Math.max(0, Math.trunc(nowMs)).toString(36)
  const rand = randomBytes(4).toString('hex')
  return `d-${ts}-${rand}`
}

function atomicWriteJson(file, data) {
  mkdirSync(dirname(file), { recursive: true })
  const next = `${file}.next`
  writeFileSync(next, JSON.stringify(data), 'utf8')
  renameSync(next, file)
}

function readJsonSafe(file) {
  try {
    if (!existsSync(file)) return null
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

function sanitizeLive(live) {
  if (!live || typeof live !== 'object') return null
  return {
    ...(live.title ? { title: String(live.title) } : {}),
    status: Number.isFinite(Number(live.status)) ? Number(live.status) : -1,
    ...(live.roomId ? { roomId: String(live.roomId) } : {}),
    ...(Number.isFinite(Number(live.viewers)) ? { viewers: Number(live.viewers) } : {}),
  }
}

function sanitizeProfile(profile) {
  if (!profile || typeof profile !== 'object') return null
  return {
    ...(profile.name ? { name: String(profile.name) } : {}),
    ...(profile.bio ? { bio: String(profile.bio) } : {}),
    followers: Number(profile.followers) || 0,
    works: Number(profile.works) || 0,
    likes: Number(profile.likes) || 0,
  }
}

function sanitizeStats(stats) {
  if (!stats || typeof stats !== 'object') return {}
  const out = {}
  for (const k of ['views', 'likes', 'comments', 'favorites', 'shares']) {
    if (stats[k] !== undefined && Number.isFinite(Number(stats[k]))) {
      out[k] = Number(stats[k])
    }
  }
  return out
}

function initialSubjobs(kind) {
  if (kind === 'live' || kind === 'profile') {
    return {
      transcript: { state: 'unavailable' },
      bgm: { state: 'unavailable' },
      comments: { state: 'unavailable' },
    }
  }
  if (kind === 'image_album') {
    return {
      transcript: { state: 'unavailable' },
      bgm: { state: 'idle' },
      comments: { state: 'idle' },
    }
  }
  return {
    transcript: { state: 'idle' },
    bgm: { state: 'idle' },
    comments: { state: 'idle' },
  }
}

function sanitizeSubjob(raw, fallbackState = 'idle') {
  const state = ['idle', 'running', 'ready', 'failed', 'unavailable'].includes(raw?.state)
    ? raw.state
    : fallbackState
  return {
    state,
    ...(raw?.error ? { error: String(raw.error) } : {}),
    ...(Number.isFinite(Number(raw?.updatedAt)) ? { updatedAt: Number(raw.updatedAt) } : {}),
  }
}

function sumFilesBytes(files) {
  if (!files || typeof files !== 'object') return 0
  let sum = 0
  for (const meta of Object.values(files)) {
    const n = Number(meta?.bytes) || 0
    if (n > 0) sum += n
  }
  return sum
}

function makeBgmDisplayName(title, ext) {
  const base = safeName(title) || 'bgm'
  return `${base}.${ext || 'mp3'}`
}

function canonicalSourceUrl(post, fallback) {
  if (post?.platform === 'douyin' && post.contentId) {
    if (post.kind === 'image_album') return `https://www.douyin.com/note/${post.contentId}`
    if (post.kind === 'live') return `https://live.douyin.com/${post.contentId}`
    if (post.kind === 'profile') return `https://www.douyin.com/user/${post.contentId}`
    return `https://www.douyin.com/video/${post.contentId}`
  }
  if (post?.platform === 'bilibili') {
    if (post.kind === 'live' && post.contentId) return `https://live.bilibili.com/${post.contentId}`
    if (post.kind === 'profile' && post.contentId) return `https://space.bilibili.com/${post.contentId}`
    if (post.bvid) {
      const part = Number(post.partIndex)
      return part > 1 ? `https://www.bilibili.com/video/${post.bvid}?p=${part}` : `https://www.bilibili.com/video/${post.bvid}`
    }
  }
  const clean = pickLink(post?.url || '') || fallback || ''
  try {
    const u = new URL(clean)
    if (u.hostname.toLowerCase().endsWith('iesdouyin.com')) {
      u.search = ''
      return u.href
    }
  } catch {}
  return clean
}

function mergeRawUrls(existing, nextUrl) {
  const out = Array.isArray(existing) ? existing.filter((u) => typeof u === 'string' && u) : []
  if (nextUrl && !out.includes(nextUrl)) out.push(nextUrl)
  return out.slice(-8)
}

/** 创建服务端草稿箱控制器。 */
export function createDraftStore({
  api,
  settings,
  resolver,
  history,
  fetchImpl = fetch,
  now = () => Date.now(),
  disableTimer = false,
} = {}) {
  const getSettings = () => (typeof settings === 'function' ? settings() : settings) || {}
  const nowFn = typeof now === 'function' ? now : () => Date.now()
  const draftsDir = () => api.dataDir('drafts')
  const indexFile = () => join(draftsDir(), 'index.json')
  const draftDirOf = (id) => join(draftsDir(), id)

  const readQuotas = () => {
    const s = getSettings()
    const ttlHours = Number(s.draftTtlHours) > 0 ? Number(s.draftTtlHours) : 72
    const maxItems = Number(s.draftMaxItems) > 0 ? Math.trunc(Number(s.draftMaxItems)) : 30
    const maxMB = Number(s.draftMaxMB) > 0 ? Number(s.draftMaxMB) : 1024
    const rawImgs = Number(s.draftMaxImages)
    const maxImages = Math.max(1, Math.min(DRAFT_MAX_IMAGES, Number.isFinite(rawImgs) && rawImgs > 0 ? Math.trunc(rawImgs) : DRAFT_MAX_IMAGES))
    const maxBytes = Math.round(maxMB * 1024 * 1024)
    const hardMaxBytes = Math.round(maxBytes * 1.5)
    return {
      ttlHours,
      ttlMs: Math.round(ttlHours * 3600_000),
      maxItems,
      maxMB,
      maxImages,
      maxBytes,
      hardMaxBytes,
    }
  }

  let items = []
  let lastPrunedAt = null
  let disposed = false
  let pruneTimer = null
  let queueTail = Promise.resolve()
  const cancelledIds = new Set()
  const pendingFlags = new Map() // id -> { transcript, bgm, comments, commentCount }
  const liveProgress = new Map() // id -> { stage, label, percent, doneBytes?, totalBytes?, doneItems?, totalItems?, updatedAt }
  const idemCache = new Map() // key -> { at, fingerprint, response }
  const inFlightIdem = new Map() // key -> { fingerprint, promise }

  function saveIndex() {
    atomicWriteJson(indexFile(), { version: 1, lastPrunedAt, items })
  }

  function isSubjobRunning(draft) {
    const sj = draft?.subjobs || {}
    return sj.transcript?.state === 'running' || sj.bgm?.state === 'running' || sj.comments?.state === 'running'
  }

  function isDraftBusy(draft) {
    return Boolean(draft && (ACTIVE_STATUSES.has(draft.status) || isSubjobRunning(draft)))
  }

  function isDraftExpired(draft, atMs) {
    if (!draft || draft.pinned) return false
    if (ACTIVE_STATUSES.has(draft.status)) return false
    if (draft.expiresAt === null || draft.expiresAt === undefined) return false
    return atMs >= Number(draft.expiresAt)
  }

  function removeDraftFromDisk(id) {
    cancelledIds.add(id)
    pendingFlags.delete(id)
    liveProgress.delete(id)
    try {
      rmSync(draftDirOf(id), { recursive: true, force: true })
    } catch {}
  }

  function cleanOrphans(atMs) {
    const root = draftsDir()
    if (!existsSync(root)) return
    const known = new Set(items.map((d) => d.id))
    let entries = []
    try {
      entries = readdirSync(root, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.name === 'index.json' || entry.name === 'index.json.next') continue
      const full = join(root, entry.name)
      if (entry.isFile() && entry.name.endsWith('.part')) {
        try {
          const st = statSync(full)
          if (atMs - st.mtimeMs >= ORPHAN_AGE_MS) rmSync(full, { force: true })
        } catch {}
        continue
      }
      if (!entry.isDirectory()) continue
      if (!known.has(entry.name)) {
        try {
          const st = statSync(full)
          if (atMs - st.mtimeMs >= ORPHAN_AGE_MS) rmSync(full, { recursive: true, force: true })
        } catch {}
        continue
      }
      const draft = items.find((d) => d.id === entry.name)
      if (draft && !ACTIVE_STATUSES.has(draft.status)) {
        try {
          for (const sub of readdirSync(full, { withFileTypes: true })) {
            if (!sub.isFile() || !sub.name.endsWith('.part')) continue
            const p = join(full, sub.name)
            try {
              const st = statSync(p)
              if (atMs - st.mtimeMs >= ORPHAN_AGE_MS) rmSync(p, { force: true })
            } catch {}
          }
        } catch {}
      }
    }
  }

  function loadIndex() {
    const raw = readJsonSafe(indexFile())
    const atMs = nowFn()
    let dirty = false
    if (raw && Array.isArray(raw.items)) {
      lastPrunedAt = Number.isFinite(Number(raw.lastPrunedAt)) ? Number(raw.lastPrunedAt) : null
      items = raw.items.filter((d) => d && DRAFT_ID_RE.test(String(d.id || ''))).map((d) => {
        const copy = { ...d }
        if (ACTIVE_STATUSES.has(copy.status)) {
          copy.status = 'failed'
          copy.error = '服务重启，抓取已中断，请点击重试'
          copy.updatedAt = atMs
          dirty = true
          try {
            const dir = draftDirOf(copy.id)
            if (existsSync(dir)) {
              for (const e of readdirSync(dir, { withFileTypes: true })) {
                if (e.isFile() && e.name.endsWith('.part')) rmSync(join(dir, e.name), { force: true })
              }
            }
          } catch {}
        }
        if (copy.subjobs && typeof copy.subjobs === 'object') {
          const sj = { ...copy.subjobs }
          for (const k of SUBJOB_KEYS) {
            if (sj[k]?.state === 'running') {
              sj[k] = { state: 'failed', error: '服务重启，任务已中断，请重试', updatedAt: atMs }
              dirty = true
            }
          }
          copy.subjobs = sj
        }
        return copy
      })
    } else {
      items = []
      lastPrunedAt = null
    }
    if (dirty) saveIndex()
  }

  function getStorageStats() {
    const q = readQuotas()
    let usedBytes = 0
    let pinnedCount = 0
    let activeCount = 0
    let readyCount = 0
    let failedCount = 0
    for (const d of items) {
      usedBytes += Number(d.totalBytes) || 0
      if (d.pinned) pinnedCount++
      if (ACTIVE_STATUSES.has(d.status)) activeCount++
      else if (d.status === 'ready') readyCount++
      else if (d.status === 'failed') failedCount++
    }
    return {
      usedBytes,
      maxBytes: q.maxBytes,
      hardMaxBytes: q.hardMaxBytes,
      ttlHours: q.ttlHours,
      maxItems: q.maxItems,
      count: items.length,
      pinnedCount,
      activeCount,
      readyCount,
      failedCount,
      lastPrunedAt,
    }
  }

  function toSummary(d) {
    const sj = d.subjobs || initialSubjobs(d.kind)
    const prog = ACTIVE_STATUSES.has(d.status) ? liveProgress.get(d.id) : null
    return {
      id: d.id,
      status: d.status,
      ...(d.status === 'failed' && d.error ? { error: d.error } : {}),
      ...(prog ? { progress: { ...prog } } : {}),
      platform: d.platform,
      kind: d.kind,
      contentId: String(d.contentId || ''),
      sourceUrl: String(d.sourceUrl || ''),
      title: String(d.title || ''),
      author: String(d.author || ''),
      ...(d.coverAsset ? { coverAsset: d.coverAsset } : {}),
      durationMs: Number(d.durationMs) || 0,
      imageCount: Number(d.imageCount) || 0,
      totalBytes: Number(d.totalBytes) || 0,
      pinned: Boolean(d.pinned),
      hasTranscript: Boolean(d.transcript?.text),
      hasBgm: Boolean(d.assets?.bgm),
      hasComments: Boolean(d.comments && Array.isArray(d.comments.items) && d.comments.items.length > 0),
      subjobs: {
        transcript: sanitizeSubjob(sj.transcript, d.kind === 'video' ? 'idle' : 'unavailable'),
        bgm: sanitizeSubjob(sj.bgm, d.kind === 'live' || d.kind === 'profile' ? 'unavailable' : 'idle'),
        comments: sanitizeSubjob(sj.comments, d.kind === 'live' || d.kind === 'profile' ? 'unavailable' : 'idle'),
      },
      createdAt: Number(d.createdAt) || 0,
      updatedAt: Number(d.updatedAt) || 0,
      expiresAt: d.pinned ? null : (Number.isFinite(Number(d.expiresAt)) ? Number(d.expiresAt) : null),
    }
  }

  function toDetail(d) {
    const assets = d.assets || {}
    return {
      ...toSummary(d),
      description: String(d.description || ''),
      tags: Array.isArray(d.tags) ? [...d.tags] : [],
      stats: sanitizeStats(d.stats),
      parts: d.parts ? { ...d.parts } : null,
      live: d.live ? sanitizeLive(d.live) : null,
      profile: d.profile ? sanitizeProfile(d.profile) : null,
      notes: Array.isArray(d.notes) ? [...d.notes] : [],
      assets: {
        ...(assets.cover ? { cover: { ...assets.cover } } : {}),
        ...(assets.video ? { video: { ...assets.video } } : {}),
        images: Array.isArray(assets.images) ? assets.images.map((x) => ({ ...x })) : [],
        ...(assets.bgm ? { bgm: { ...assets.bgm } } : {}),
      },
      ...(d.transcript ? { transcript: { ...d.transcript } } : {}),
      ...(d.bgmMeta ? { bgmMeta: { ...d.bgmMeta } } : {}),
      ...(d.comments ? {
        comments: {
          items: Array.isArray(d.comments.items) ? d.comments.items.map((c) => ({ ...c })) : [],
          count: Number(d.comments.count) || 0,
          updatedAt: Number(d.comments.updatedAt) || 0,
          ...(d.comments.riskControl ? { riskControl: true } : {}),
        },
      } : {}),
    }
  }

  function prune({ mode = 'expired', reserveSlots = 0, excludeId = '', nowMs = nowFn() } = {}) {
    const q = readQuotas()
    let removedCount = 0
    let freedBytes = 0

    const removeDraft = (d) => {
      const idx = items.indexOf(d)
      if (idx < 0) return
      items.splice(idx, 1)
      freedBytes += Number(d.totalBytes) || 0
      removedCount++
      removeDraftFromDisk(d.id)
    }

    if (mode === 'unpinned') {
      const targets = items.filter((d) => !d.pinned && !isDraftBusy(d) && d.id !== excludeId)
      for (const d of targets) removeDraft(d)
    } else {
      // 1) TTL 过期清理
      const expired = items.filter((d) => !isDraftBusy(d) && d.id !== excludeId && isDraftExpired(d, nowMs))
      for (const d of expired) removeDraft(d)

      // 2) 条数软上限：优先淘汰最旧的失败/已完成未固定条目
      const maxAllowed = Math.max(0, q.maxItems - Math.max(0, Number(reserveSlots) || 0))
      if (items.length > maxAllowed) {
        const cands = items
          .filter((d) => !d.pinned && !isDraftBusy(d) && d.id !== excludeId)
          .sort((a, b) => {
            const pa = a.status === 'failed' ? 0 : 1
            const pb = b.status === 'failed' ? 0 : 1
            if (pa !== pb) return pa - pb
            return (a.updatedAt || 0) - (b.updatedAt || 0)
          })
        for (const d of cands) {
          if (items.length <= maxAllowed) break
          removeDraft(d)
        }
      }

      // 3) 容量软上限：按 updatedAt 从旧到新清理未固定条目
      let used = items.reduce((acc, d) => acc + (Number(d.totalBytes) || 0), 0)
      if (used > q.maxBytes) {
        const cands = items
          .filter((d) => !d.pinned && !isDraftBusy(d) && d.id !== excludeId)
          .sort((a, b) => (a.updatedAt || 0) - (b.updatedAt || 0))
        for (const d of cands) {
          if (used <= q.maxBytes) break
          used -= Number(d.totalBytes) || 0
          removeDraft(d)
        }
      }
    }

    cleanOrphans(nowMs)
    lastPrunedAt = nowMs
    saveIndex()
    return {
      removedCount,
      freedBytes,
      storage: getStorageStats(),
    }
  }

  function findById(id) {
    return items.find((d) => d.id === id) || null
  }

  function enqueue(task) {
    const run = async () => {
      if (disposed) return
      try {
        await task()
      } catch (error) {
        api.log?.warn?.('草稿箱队列任务异常：', error?.message || error)
      }
    }
    queueTail = queueTail.then(run, run)
    return queueTail
  }

  async function buildPostContext(draft, { needVideoUrl = false, needAudioUrl = false } = {}) {
    const meta = draft._internal || {}
    const post = {
      platform: draft.platform,
      kind: draft.kind,
      contentId: draft.contentId,
      aid: meta.aid || '',
      bvid: meta.bvid || '',
      cid: meta.cid || '',
      url: draft.sourceUrl,
      title: draft.title,
      durationMs: draft.durationMs,
      author: { name: draft.author },
      media: {
        video: null,
        images: [],
        audio: meta.audio ? { ...meta.audio } : null,
      },
      ...(Array.isArray(meta.rawComments) ? { _rawComments: meta.rawComments } : {}),
    }

    if ((needVideoUrl && !post.media.video) || (needAudioUrl && !post.media.audio)) {
      try {
        const res = await resolver.resolve(draft.sourceUrl)
        if (res?.post) {
          post.media = res.post.media || post.media
          post.aid = res.post.aid || post.aid
          post.bvid = res.post.bvid || post.bvid
          post.cid = res.post.cid || post.cid
          if (Array.isArray(res.post._rawComments)) post._rawComments = res.post._rawComments
        }
      } catch {}
    }
    return post
  }

  async function runTranscribeJob(draftId) {
    const draft = findById(draftId)
    if (!draft || cancelledIds.has(draftId) || draft.status !== 'ready') return
    if (draft.kind !== 'video') {
      draft.subjobs.transcript = { state: 'unavailable', updatedAt: nowFn() }
      saveIndex()
      return
    }
    draft.subjobs.transcript = { state: 'running', updatedAt: nowFn() }
    saveIndex()

    try {
      const localVideoName = draft.files?.video?.fileName
      const localVideoPath = localVideoName ? join(draftDirOf(draft.id), localVideoName) : ''
      const post = await buildPostContext(draft, { needVideoUrl: !localVideoPath || !existsSync(localVideoPath) })
      const r = await transcribePost({
        api,
        post,
        resolver,
        settings: getSettings(),
        localVideoPath,
        fetchImpl,
      })
      if (cancelledIds.has(draftId) || !findById(draftId)) return
      const atMs = nowFn()
      if (r.ok) {
        draft.transcript = {
          text: r.body,
          source: r.source || 'asr',
          dur: r.dur || mmss(draft.durationMs),
          chars: r.body.length,
          updatedAt: atMs,
        }
        draft.subjobs.transcript = { state: 'ready', updatedAt: atMs }
      } else {
        const errMsg = sanitizeDraftError(r.message) || '转写失败'
        api.log?.warn?.('草稿转写失败：', draftId, errMsg)
        draft.subjobs.transcript = {
          state: 'failed',
          error: errMsg,
          updatedAt: atMs,
        }
      }
      draft.updatedAt = atMs
      saveIndex()
    } catch (error) {
      if (cancelledIds.has(draftId) || !findById(draftId)) return
      const atMs = nowFn()
      const errMsg = sanitizeDraftError(error?.message) || '转写失败'
      api.log?.warn?.('草稿转写异常：', draftId, errMsg)
      draft.subjobs.transcript = {
        state: 'failed',
        error: errMsg,
        updatedAt: atMs,
      }
      draft.updatedAt = atMs
      saveIndex()
    }
  }

  async function runBgmJob(draftId) {
    const draft = findById(draftId)
    if (!draft || cancelledIds.has(draftId) || draft.status !== 'ready') return
    if (draft.kind === 'live' || draft.kind === 'profile') {
      draft.subjobs.bgm = { state: 'unavailable', updatedAt: nowFn() }
      saveIndex()
      return
    }
    draft.subjobs.bgm = { state: 'running', updatedAt: nowFn() }
    saveIndex()

    try {
      const localVideoName = draft.files?.video?.fileName
      const localVideoPath = localVideoName ? join(draftDirOf(draft.id), localVideoName) : ''
      const hasLocal = Boolean(localVideoPath && existsSync(localVideoPath))
      const hasAudioMeta = Boolean(draft._internal?.audio?.url || draft._internal?.audio?.urls?.length)
      const post = await buildPostContext(draft, {
        needVideoUrl: !hasLocal && !hasAudioMeta,
        needAudioUrl: !hasLocal && !hasAudioMeta,
      })
      const r = await extractBgmToFile(api, post, draftDirOf(draft.id), getSettings(), {
        localVideoPath,
        fetchImpl,
      })
      if (cancelledIds.has(draftId) || !findById(draftId)) return
      const atMs = nowFn()
      if (r.ok) {
        const displayName = makeBgmDisplayName(r.title || draft.title, r.ext)
        draft.files = draft.files || {}
        draft.files.bgm = {
          fileName: r.fileName,
          mime: r.mime,
          bytes: r.bytes,
          name: displayName,
        }
        draft.assets = draft.assets || { images: [] }
        draft.assets.bgm = {
          key: 'bgm',
          name: displayName,
          mime: r.mime,
          bytes: r.bytes,
        }
        draft.bgmMeta = {
          title: r.title || draft.title,
          author: r.author || draft.author,
          dur: r.dur || mmss(draft.durationMs),
          assetKey: 'bgm',
          bytes: r.bytes,
        }
        draft.totalBytes = sumFilesBytes(draft.files)
        draft.subjobs.bgm = { state: 'ready', updatedAt: atMs }
      } else {
        const errMsg = sanitizeDraftError(r.message) || '原声提取失败'
        api.log?.warn?.('草稿 BGM 提取失败：', draftId, errMsg)
        draft.subjobs.bgm = {
          state: 'failed',
          error: errMsg,
          updatedAt: atMs,
        }
      }
      draft.updatedAt = atMs
      saveIndex()
    } catch (error) {
      if (cancelledIds.has(draftId) || !findById(draftId)) return
      const atMs = nowFn()
      const errMsg = sanitizeDraftError(error?.message) || '原声提取失败'
      api.log?.warn?.('草稿 BGM 提取异常：', draftId, errMsg)
      draft.subjobs.bgm = {
        state: 'failed',
        error: errMsg,
        updatedAt: atMs,
      }
      draft.updatedAt = atMs
      saveIndex()
    }
  }

  async function runCommentsJob(draftId, count = 10) {
    const draft = findById(draftId)
    if (!draft || cancelledIds.has(draftId) || draft.status !== 'ready') return
    if (draft.kind === 'live' || draft.kind === 'profile') {
      draft.subjobs.comments = { state: 'unavailable', updatedAt: nowFn() }
      saveIndex()
      return
    }
    draft.subjobs.comments = { state: 'running', updatedAt: nowFn() }
    saveIndex()

    const n = Math.max(1, Math.min(30, Number(count) || 10))
    try {
      const post = await buildPostContext(draft)
      const out = await resolver.comments(post, { count: n })
      if (cancelledIds.has(draftId) || !findById(draftId)) return
      const atMs = nowFn()
      if (out.ok) {
        const mapped = (Array.isArray(out.items) ? out.items : []).slice(0, n).map((c) => ({
          author: String(c?.author?.nickname || '匿名'),
          text: String(c?.text || ''),
          likes: Number(c?.digg_count) || 0,
          replies: Number(c?.reply_count) || 0,
          ...(c?.is_pinned ? { pinned: true } : {}),
        }))
        draft.comments = {
          items: mapped,
          count: mapped.length,
          updatedAt: atMs,
        }
        draft.subjobs.comments = { state: 'ready', updatedAt: atMs }
      } else {
        const errMsg = sanitizeDraftError(out.message) || '评论读取失败'
        api.log?.warn?.('草稿热评读取失败：', draftId, errMsg)
        draft.comments = {
          items: [],
          count: 0,
          updatedAt: atMs,
          ...(out.riskControl ? { riskControl: true } : {}),
        }
        draft.subjobs.comments = {
          state: 'failed',
          error: errMsg,
          updatedAt: atMs,
        }
      }
      draft.updatedAt = atMs
      saveIndex()
    } catch (error) {
      if (cancelledIds.has(draftId) || !findById(draftId)) return
      const atMs = nowFn()
      const errMsg = sanitizeDraftError(error?.message) || '评论读取失败'
      api.log?.warn?.('草稿热评读取异常：', draftId, errMsg)
      draft.subjobs.comments = {
        state: 'failed',
        error: errMsg,
        updatedAt: atMs,
      }
      draft.updatedAt = atMs
      saveIndex()
    }
  }

  async function runCaptureJob(draftId) {
    const draft = findById(draftId)
    if (!draft || cancelledIds.has(draftId)) return

    draft.status = 'fetching'
    delete draft.error
    draft.updatedAt = nowFn()
    liveProgress.set(draftId, { stage: 'resolving', label: '解析链接', percent: null, updatedAt: draft.updatedAt })
    saveIndex()

    const dir = draftDirOf(draft.id)
    try {
      const resolved = await resolver.resolve(draft.sourceUrl)
      if (cancelledIds.has(draftId) || !findById(draftId)) {
        removeDraftFromDisk(draftId)
        return
      }
      const post = resolved?.post
      if (!post || !post.kind) throw new Error('没解析出这个作品')

      const q = readQuotas()
      const s = getSettings()
      const rawUrls = mergeRawUrls(draft._internal?.rawUrls, draft.sourceUrl)
      const safeSource = canonicalSourceUrl(post, pickLink(resolved.expandedUrl || '') || draft.sourceUrl)

      draft.platform = post.platform === 'bilibili' ? 'bilibili' : 'douyin'
      draft.kind = ['video', 'image_album', 'live', 'profile'].includes(post.kind) ? post.kind : 'video'
      draft.contentId = String(post.contentId || '')
      draft.sourceUrl = safeSource
      draft.title = oneLine(post.title, 120) || (draft.kind === 'live' ? '直播间' : draft.kind === 'profile' ? '作者主页' : '未命名作品')
      draft.author = oneLine(post.author?.name, 60)
      draft.description = String(post.description || '').slice(0, 2000)
      draft.tags = Array.isArray(post.tags) ? post.tags.slice(0, 20).map(String) : []
      draft.durationMs = Number(post.durationMs) || 0
      draft.stats = sanitizeStats(post.stats)
      draft.parts = Array.isArray(post.parts) && post.parts.length > 1
        ? { current: Number(post.partIndex) || 1, total: post.parts.length, title: String(post.partTitle || '') }
        : null
      draft.live = post.live ? sanitizeLive(post.live) : null
      draft.profile = post.profile ? sanitizeProfile(post.profile) : null
      draft.notes = Array.isArray(post.notes) ? post.notes.map(String) : []
      draft._internal = {
        rawUrls,
        aid: String(post.aid || ''),
        bvid: String(post.bvid || ''),
        cid: String(post.cid || ''),
        audio: post.media?.audio
          ? {
            title: String(post.media.audio.title || ''),
            author: String(post.media.audio.author || ''),
            durationMs: Number(post.media.audio.durationMs) || 0,
            url: String(post.media.audio.url || ''),
            urls: Array.isArray(post.media.audio.urls) ? [...post.media.audio.urls] : [],
          }
          : null,
        ...(Array.isArray(post._rawComments) && post._rawComments.length ? { rawComments: post._rawComments.slice(0, 30) } : {}),
      }

      const mat = await materializeMedia(api, post, dir, s, {
        maxImages: q.maxImages,
        maxMB: s.maxMB,
        fetchImpl,
        onProgress: (p) => {
          if (!cancelledIds.has(draftId)) liveProgress.set(draftId, p)
        },
      })

      if (cancelledIds.has(draftId) || !findById(draftId)) {
        removeDraftFromDisk(draftId)
        return
      }

      const atMs = nowFn()
      draft.files = mat.files
      draft.assets = mat.assets
      draft.coverAsset = mat.coverAsset || ''
      draft.imageCount = mat.imageCount
      draft.totalBytes = mat.totalBytes
      draft.subjobs = initialSubjobs(draft.kind)
      draft.status = 'ready'
      draft.updatedAt = atMs
      draft.expiresAt = draft.pinned ? null : atMs + q.ttlMs
      liveProgress.delete(draftId)
      saveIndex()

      if (draft.kind === 'video' || draft.kind === 'image_album') {
        try { history?.bumpSaved?.() } catch {}
      }

      const flags = pendingFlags.get(draftId)
      pendingFlags.delete(draftId)
      if (flags && draft.kind !== 'live' && draft.kind !== 'profile') {
        if (flags.transcript && draft.kind === 'video') {
          draft.subjobs.transcript = { state: 'running', updatedAt: nowFn() }
          saveIndex()
          enqueue(() => runTranscribeJob(draftId))
        }
        if (flags.bgm) {
          draft.subjobs.bgm = { state: 'running', updatedAt: nowFn() }
          saveIndex()
          enqueue(() => runBgmJob(draftId))
        }
        if (flags.comments) {
          draft.subjobs.comments = { state: 'running', updatedAt: nowFn() }
          saveIndex()
          enqueue(() => runCommentsJob(draftId, flags.commentCount || 10))
        }
      }

      const stAfter = getStorageStats()
      if (stAfter.usedBytes > stAfter.maxBytes || stAfter.count > stAfter.maxItems) {
        prune({ mode: 'expired', excludeId: draftId, nowMs: nowFn() })
      }
    } catch (error) {
      try { rmSync(dir, { recursive: true, force: true }) } catch {}
      if (cancelledIds.has(draftId) || !findById(draftId)) return
      const atMs = nowFn()
      const q = readQuotas()
      const errMsg = sanitizeDraftError(error?.message) || '抓取失败'
      api.log?.warn?.('草稿抓取失败：', draftId, errMsg)
      liveProgress.delete(draftId)
      draft.status = 'failed'
      draft.error = errMsg
      draft.files = {}
      draft.assets = { images: [] }
      draft.coverAsset = ''
      draft.imageCount = 0
      draft.totalBytes = 0
      draft.subjobs = initialSubjobs(draft.kind)
      draft.updatedAt = atMs
      draft.expiresAt = draft.pinned ? null : atMs + q.ttlMs
      pendingFlags.delete(draftId)
      saveIndex()
    }
  }

  function findReusableDraft(link, atMs) {
    let classified = null
    try { classified = classifyLink(link) } catch {}
    const cached = history?.getCached?.(link) || null

    for (const d of items) {
      if (!['queued', 'fetching', 'ready'].includes(d.status)) continue
      if (isDraftExpired(d, atMs)) continue
      if (d.sourceUrl === link) return d
      if (Array.isArray(d._internal?.rawUrls) && d._internal.rawUrls.includes(link)) return d
      if (classified && classified.id && classified.targetKind !== 'short') {
        if (d.platform === classified.platform && d.contentId === classified.id) {
          if (classified.platform === 'bilibili' && classified.targetKind === 'video') {
            if ((d.parts?.current || 1) === (classified.page || 1)) return d
          } else {
            return d
          }
        }
      }
      if (cached && cached.contentId && d.platform === cached.platform && d.contentId === cached.contentId) {
        if (cached.platform === 'bilibili' && cached.kind === 'video') {
          if ((d.parts?.current || 1) === (cached.partIndex || 1)) return d
        } else {
          return d
        }
      }
    }
    return null
  }

  function pruneIdem(atMs) {
    for (const [k, v] of idemCache.entries()) {
      if (atMs - v.at > IDEM_TTL_MS) idemCache.delete(k)
    }
  }

  function saveIdem(key, fingerprint, response, atMs) {
    if (idemCache.has(key)) idemCache.delete(key)
    while (idemCache.size >= IDEM_MAX_ENTRIES) {
      const oldest = idemCache.keys().next().value
      if (oldest === undefined) break
      idemCache.delete(oldest)
    }
    idemCache.set(key, { at: atMs, fingerprint, response })
  }

  function withIdem(scope, requestId, fingerprint, fn) {
    if (!requestId) return fn()
    const key = `${scope}:${requestId}`
    const atMs = nowFn()
    pruneIdem(atMs)

    const running = inFlightIdem.get(key)
    if (running) {
      if (running.fingerprint !== fingerprint) {
        return { ok: false, code: 400, message: '同一 requestId 不允许复用于不同的请求参数' }
      }
      return running.promise
    }

    const cached = idemCache.get(key)
    if (cached) {
      if (cached.fingerprint !== fingerprint) {
        return { ok: false, code: 400, message: '同一 requestId 不允许复用于不同的请求参数' }
      }
      return cached.response
    }

    const p = Promise.resolve().then(fn).then((resp) => {
      if (resp?.ok) saveIdem(key, fingerprint, resp, nowFn())
      return resp
    }).finally(() => {
      if (inFlightIdem.get(key)?.promise === p) inFlightIdem.delete(key)
    })
    inFlightIdem.set(key, { fingerprint, promise: p })
    return p
  }

  function triggerSubjobIfNeeded(draft, kindKey, count) {
    if (!draft || draft.status !== 'ready') return false
    if (draft.kind === 'live' || draft.kind === 'profile') return false
    if (kindKey === 'transcript') {
      if (draft.kind !== 'video' || draft.transcript?.text || draft.subjobs?.transcript?.state === 'running') return false
      draft.subjobs.transcript = { state: 'running', updatedAt: nowFn() }
      saveIndex()
      enqueue(() => runTranscribeJob(draft.id))
      return true
    }
    if (kindKey === 'bgm') {
      if (draft.assets?.bgm || draft.subjobs?.bgm?.state === 'running') return false
      draft.subjobs.bgm = { state: 'running', updatedAt: nowFn() }
      saveIndex()
      enqueue(() => runBgmJob(draft.id))
      return true
    }
    if (kindKey === 'comments') {
      if (draft.subjobs?.comments?.state === 'running') return false
      if (draft.comments?.items?.length) return false
      draft.subjobs.comments = { state: 'running', updatedAt: nowFn() }
      saveIndex()
      enqueue(() => runCommentsJob(draft.id, count))
      return true
    }
    return false
  }

  function createDraft({
    text,
    withTranscript = false,
    withComments = false,
    withBgm = false,
    force = false,
    requestId = '',
  } = {}) {
    const link = pickLink(text)
    if (!link) {
      return { ok: false, code: 400, message: '这段话里没有认出抖音或 B 站链接' }
    }
    if (requestId && !REQUEST_ID_RE.test(requestId)) {
      return { ok: false, code: 400, message: 'requestId 格式不合法' }
    }

    const fingerprint = JSON.stringify({
      link,
      withTranscript: Boolean(withTranscript),
      withComments: Boolean(withComments),
      withBgm: Boolean(withBgm),
      force: Boolean(force),
    })

    return withIdem('create', requestId, fingerprint, () => {
      const atMs = nowFn()
      prune({ mode: 'expired', nowMs: atMs })

      if (!force) {
        const hit = findReusableDraft(link, atMs)
        if (hit) {
          hit._internal = {
            ...(hit._internal || {}),
            rawUrls: mergeRawUrls(hit._internal?.rawUrls, link),
          }
          if (hit.status === 'ready') {
            if (withTranscript) triggerSubjobIfNeeded(hit, 'transcript')
            if (withBgm) triggerSubjobIfNeeded(hit, 'bgm')
            if (withComments) triggerSubjobIfNeeded(hit, 'comments')
          } else {
            const cur = pendingFlags.get(hit.id) || { transcript: false, bgm: false, comments: false, commentCount: 10 }
            cur.transcript ||= Boolean(withTranscript)
            cur.bgm ||= Boolean(withBgm)
            cur.comments ||= Boolean(withComments)
            pendingFlags.set(hit.id, cur)
          }
          return {
            ok: true,
            reused: true,
            draft: toSummary(hit),
            storage: getStorageStats(),
          }
        }
      }

      // 为即将新建的草稿预留条数配额（仅淘汰未固定项）
      prune({ mode: 'expired', reserveSlots: 1, nowMs: atMs })
      const storageBefore = getStorageStats()
      if (storageBefore.usedBytes >= storageBefore.hardMaxBytes) {
        return {
          ok: false,
          code: 507,
          message: '服务端草稿箱空间已满，请先清理或取消固定旧草稿',
        }
      }

      let classified = null
      try {
        if (!isShortLink(link)) classified = classifyLink(link)
      } catch {}

      const q = readQuotas()
      const kindGuess = classified && ['video', 'image_album', 'live', 'profile'].includes(classified.targetKind)
        ? classified.targetKind
        : 'video'
      const id = makeDraftId(atMs)
      cancelledIds.delete(id)

      const draft = {
        id,
        status: 'queued',
        platform: classified?.platform || platformOf(link),
        kind: kindGuess,
        contentId: classified?.targetKind !== 'short' ? String(classified?.id || '') : '',
        sourceUrl: link,
        title: '',
        author: '',
        coverAsset: '',
        durationMs: 0,
        imageCount: 0,
        totalBytes: 0,
        pinned: false,
        description: '',
        tags: [],
        stats: {},
        parts: null,
        live: null,
        profile: null,
        notes: [],
        files: {},
        assets: { images: [] },
        subjobs: initialSubjobs(kindGuess),
        createdAt: atMs,
        updatedAt: atMs,
        expiresAt: atMs + q.ttlMs,
        _internal: { rawUrls: [link] },
      }

      items.unshift(draft)
      liveProgress.set(id, { stage: 'queued', label: '等待抓取', percent: null, updatedAt: atMs })
      pendingFlags.set(id, {
        transcript: Boolean(withTranscript),
        bgm: Boolean(withBgm),
        comments: Boolean(withComments),
        commentCount: 10,
      })
      saveIndex()
      enqueue(() => runCaptureJob(id))

      return {
        ok: true,
        reused: false,
        draft: toSummary(draft),
        storage: getStorageStats(),
      }
    })
  }

  function listDrafts({ status = '', platform = '', kind = '', hasTranscript, limit = 20, offset = 0 } = {}) {
    const atMs = nowFn()
    const filtered = items
      .filter((d) => !isDraftExpired(d, atMs))
      .filter((d) => !status || d.status === status)
      .filter((d) => !platform || d.platform === platform)
      .filter((d) => !kind || d.kind === kind)
      .filter((d) => {
        if (hasTranscript === undefined || hasTranscript === '' || hasTranscript === null) return true
        const want = hasTranscript === true || hasTranscript === 'true' || hasTranscript === '1'
        return Boolean(d.transcript?.text) === want
      })
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))

    const nLimit = Math.max(1, Math.min(50, Number.isFinite(Number(limit)) ? Math.trunc(Number(limit)) : 20))
    const nOffset = Math.max(0, Number.isFinite(Number(offset)) ? Math.trunc(Number(offset)) : 0)
    return {
      ok: true,
      total: filtered.length,
      items: filtered.slice(nOffset, nOffset + nLimit).map(toSummary),
      storage: getStorageStats(),
    }
  }

  function getDraftDetail(id) {
    if (!DRAFT_ID_RE.test(String(id || ''))) {
      return { ok: false, code: 400, message: '草稿 id 格式不合法' }
    }
    const draft = findById(id)
    if (!draft) {
      return { ok: false, code: 404, message: '找不到这条草稿（可能已过期或被删除）' }
    }
    return { ok: true, draft: toDetail(draft) }
  }

  function runAction({ id, action, count, requestId = '' } = {}) {
    if (!DRAFT_ID_RE.test(String(id || ''))) {
      return { ok: false, code: 400, message: '草稿 id 格式不合法' }
    }
    const allowed = new Set(['transcribe', 'bgm', 'comments', 'retry', 'pin', 'unpin'])
    if (!allowed.has(action)) {
      return { ok: false, code: 400, message: 'action 仅支持 transcribe、bgm、comments、retry、pin 或 unpin' }
    }
    if (requestId && !REQUEST_ID_RE.test(requestId)) {
      return { ok: false, code: 400, message: 'requestId 格式不合法' }
    }

    const nCount = action === 'comments'
      ? Math.max(1, Math.min(30, Number.isFinite(Number(count)) ? Math.trunc(Number(count)) : 10))
      : undefined
    const fingerprint = JSON.stringify({ id, action, count: nCount ?? null })

    return withIdem('action', requestId, fingerprint, () => {
      const draft = findById(id)
      if (!draft) {
        return { ok: false, code: 404, message: '找不到这条草稿（可能已过期或被删除）' }
      }

      const atMs = nowFn()
      const q = readQuotas()

      if (action === 'pin') {
        draft.pinned = true
        draft.expiresAt = null
        draft.updatedAt = atMs
        saveIndex()
        return { ok: true, queued: false, message: '已固定草稿（不会自动过期）', draft: toDetail(draft) }
      }

      if (action === 'unpin') {
        draft.pinned = false
        draft.expiresAt = atMs + q.ttlMs
        draft.updatedAt = atMs
        saveIndex()
        return { ok: true, queued: false, message: '已取消固定，将按保留期限自动清理', draft: toDetail(draft) }
      }

      if (action === 'retry') {
        if (ACTIVE_STATUSES.has(draft.status)) {
          return { ok: true, queued: false, message: '正在抓取中', draft: toDetail(draft) }
        }
        if (draft.status === 'ready') {
          return { ok: false, code: 400, message: '该草稿已就绪，无需重试' }
        }
        const storage = getStorageStats()
        if (storage.usedBytes >= storage.hardMaxBytes) {
          return { ok: false, code: 507, message: '服务端草稿箱空间已满，请先清理或取消固定旧草稿' }
        }
        cancelledIds.delete(id)
        draft.status = 'queued'
        delete draft.error
        draft.updatedAt = atMs
        liveProgress.set(id, { stage: 'queued', label: '等待重试', percent: null, updatedAt: atMs })
        saveIndex()
        enqueue(() => runCaptureJob(id))
        return { ok: true, queued: true, message: '已重新加入抓取队列', draft: toDetail(draft) }
      }

      if (draft.status !== 'ready') {
        return { ok: false, code: 400, message: '草稿尚未抓取完成，暂时无法执行该操作' }
      }
      if (draft.kind === 'live' || draft.kind === 'profile') {
        return { ok: false, code: 400, message: `${draft.kind === 'live' ? '直播间' : '作者主页'}卡片不支持该操作` }
      }
      if (action === 'transcribe' && draft.kind === 'image_album') {
        return { ok: false, code: 400, message: '图集没有声音，无法转写文字稿' }
      }

      const subKey = action === 'transcribe' ? 'transcript' : action
      if (draft.subjobs?.[subKey]?.state === 'running') {
        return { ok: true, queued: false, message: '该任务正在处理中', draft: toDetail(draft) }
      }

      draft.subjobs = draft.subjobs || initialSubjobs(draft.kind)
      draft.subjobs[subKey] = { state: 'running', updatedAt: atMs }
      draft.updatedAt = atMs
      saveIndex()

      if (action === 'transcribe') enqueue(() => runTranscribeJob(id))
      else if (action === 'bgm') enqueue(() => runBgmJob(id))
      else if (action === 'comments') enqueue(() => runCommentsJob(id, nCount))

      return { ok: true, queued: true, message: '已加入处理队列', draft: toDetail(draft) }
    })
  }

  function deleteDrafts({ id, ids } = {}) {
    const rawList = []
    if (id !== undefined && id !== null && id !== '') rawList.push(id)
    if (Array.isArray(ids)) rawList.push(...ids)
    const cleanIds = [...new Set(rawList.map((x) => String(x || '').trim()).filter(Boolean))]
    if (!cleanIds.length) {
      return { ok: false, code: 400, message: '请提供要删除的草稿 id 或 ids' }
    }
    for (const itemId of cleanIds) {
      if (!DRAFT_ID_RE.test(itemId)) {
        return { ok: false, code: 400, message: `草稿 id 格式不合法：${itemId.slice(0, 40)}` }
      }
    }

    const removedIds = []
    let freedBytes = 0
    for (const itemId of cleanIds) {
      const idx = items.findIndex((d) => d.id === itemId)
      if (idx < 0) continue
      const [removed] = items.splice(idx, 1)
      freedBytes += Number(removed.totalBytes) || 0
      removedIds.push(itemId)
      removeDraftFromDisk(itemId)
    }
    if (removedIds.length) saveIndex()
    return {
      ok: true,
      removedIds,
      freedBytes,
      storage: getStorageStats(),
    }
  }

  function resolveAssetFile(id, asset) {
    if (!DRAFT_ID_RE.test(String(id || ''))) {
      return { ok: false, status: 400, message: '草稿 id 格式不合法' }
    }
    if (!ASSET_KEY_RE.test(String(asset || ''))) {
      return { ok: false, status: 400, message: '资产标识不合法' }
    }
    const draft = findById(id)
    if (!draft) {
      return { ok: false, status: 404, message: '草稿不存在' }
    }
    const meta = draft.files?.[asset]
    if (!meta || !meta.fileName) {
      return { ok: false, status: 404, message: '该草稿没有这项资产' }
    }
    const dirRaw = draftDirOf(id)
    if (!existsSync(dirRaw)) {
      return { ok: false, status: 404, message: '草稿资产目录不存在' }
    }
    let realDir = ''
    try { realDir = realpathSync(dirRaw) } catch {
      return { ok: false, status: 404, message: '草稿资产目录不可用' }
    }
    const candidate = join(realDir, meta.fileName)
    let lst
    try { lst = lstatSync(candidate) } catch {
      return { ok: false, status: 404, message: '资产文件不存在' }
    }
    if (!lst.isFile() || lst.isSymbolicLink()) {
      return { ok: false, status: 404, message: '资产文件无效' }
    }
    let realTarget = ''
    try { realTarget = realpathSync(candidate) } catch {
      return { ok: false, status: 404, message: '资产文件不可读' }
    }
    const rel = relative(realDir, realTarget)
    if (!rel || rel.includes('..') || rel.includes('/') || rel.includes('\\')) {
      return { ok: false, status: 404, message: '资产路径越界' }
    }
    if (process.platform === 'win32' ? rel.toLowerCase() !== meta.fileName.toLowerCase() : rel !== meta.fileName) {
      return { ok: false, status: 404, message: '资产文件名不匹配' }
    }
    return {
      ok: true,
      path: realTarget,
      size: lst.size,
      mtimeMs: lst.mtimeMs,
      mime: String(meta.mime || 'application/octet-stream'),
      name: String(meta.name || meta.fileName),
    }
  }

  function getOverview() {
    const s = getSettings()
    const q = readQuotas()
    return {
      ok: true,
      moduleOff: false,
      capabilities: {
        ffmpeg: Boolean(detectFfmpeg(s.ffmpeg, api)),
        videoUnderstand: Boolean(understandStatus(api).available),
        cookies: {
          douyin: Boolean(String(s.douyinCookie || '').trim()),
          bilibili: Boolean(String(s.biliCookie || '').trim()),
        },
        maxImages: q.maxImages,
        maxMB: Math.max(1, Number(s.maxMB) || 200),
      },
      storage: getStorageStats(),
      todaySaved: history?.savedToday?.() ?? 0,
      updatedAt: nowFn(),
    }
  }

  function getMobileSummary() {
    const st = getStorageStats()
    return {
      enabled: true,
      activeCount: st.activeCount,
      readyCount: st.readyCount,
      failedCount: st.failedCount,
      usedBytes: st.usedBytes,
      maxBytes: st.maxBytes,
      todaySaved: history?.savedToday?.() ?? 0,
    }
  }

  function dispose() {
    disposed = true
    if (pruneTimer) {
      clearInterval(pruneTimer)
      pruneTimer = null
    }
  }

  loadIndex()
  prune({ mode: 'expired', nowMs: nowFn() })
  if (!disableTimer) {
    pruneTimer = setInterval(() => {
      if (disposed) return
      try { prune({ mode: 'expired', nowMs: nowFn() }) } catch {}
    }, PRUNE_INTERVAL_MS)
    pruneTimer.unref?.()
  }

  return {
    createDraft,
    listDrafts,
    getDraftDetail,
    runAction,
    deleteDrafts,
    prune: (opts = {}) => prune({ ...opts, nowMs: opts.nowMs ?? nowFn() }),
    resolveAssetFile,
    getStorageStats,
    getOverview,
    getMobileSummary,
    whenIdle: () => queueTail,
    dispose,
  }
}
