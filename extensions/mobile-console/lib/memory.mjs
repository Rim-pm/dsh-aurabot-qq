// 记忆开放接口：分页检索、记忆星图统计、人物总览。

import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const DAY = 86_400_000
const DEFAULT_FADING_THRESHOLD = 0.35

const clamp = (n, min, max) => Math.min(max, Math.max(min, Number.isFinite(Number(n)) ? Number(n) : min))

function fallbackInitialStability(item) {
  const hitDays = Math.min(10, Math.max(0, Number(item?.hitDays) || 0))
  const importance = clamp(item?.importance ?? 0.5, 0, 1)
  return Math.max(1, (2 + hitDays * 3) * (0.6 + 0.8 * importance))
}

function fallbackBrightness(star, item, now = Date.now()) {
  const timeOf = (value, fallback = 0) => {
    if (typeof value === 'number' && Number.isFinite(value)) return value
    const t = new Date(value).getTime()
    return Number.isFinite(t) ? t : fallback
  }
  const last = timeOf(star?.lastHit, 0) || timeOf(item?.lastHit, 0) || timeOf(item?.at, now)
  const age = Math.max(0, (now - last) / DAY)
  const S = Math.max(1, Number(star?.S) || fallbackInitialStability(item || {}))
  const retention = Math.exp(-age / S)
  const importance = clamp(item?.importance ?? 0.5, 0, 1)
  return clamp(retention * (0.6 + 0.4 * importance), 0, 1)
}

export function mountMemoryRoutes(kit, api, { modulesDataRoot, dataRoot } = {}) {
  const { open, query } = kit
  const modDataRoot = modulesDataRoot || dirname(api.dataDir())
  const rootDir = dataRoot || dirname(modDataRoot)

  const memOf = () => api.use?.('memory') || null
  const offResult = () => ({ ok: false, moduleOff: true, message: '记忆模块没在运行' })

  const readCachedGraph = () => {
    const cfg = api.config?.() || {}
    const cands = []
    try {
      const personasLib = api.lib?.('persona/personas.js')
      if (personasLib?.personaDataDir && personasLib?.personaNow) {
        const dir = personasLib.personaDataDir(cfg, personasLib.personaNow(cfg))
        cands.push(dir === rootDir ? join(modDataRoot, 'memory', 'graph-state.json') : join(dir, 'graph-state.json'))
      }
    } catch {}
    cands.push(join(modDataRoot, 'memory', 'graph-state.json'))
    for (const file of cands) {
      if (!existsSync(file)) continue
      try { return JSON.parse(readFileSync(file, 'utf8')) } catch {}
    }
    return {}
  }

  open('/memories', async (req) => {
    const memory = memOf()
    if (!memory) return offResult()
    const q = query(req)
    let vec = []
    if (q.q && String(q.q).trim() && typeof memory.vectorHits === 'function') {
      try { vec = await memory.vectorHits(String(q.q).trim(), { respectForget: true }) } catch { vec = [] }
    }
    const limit = Math.min(200, Math.max(1, Math.trunc(Number(q.limit) || 60)))
    const offset = Math.max(0, Math.trunc(Number(q.offset) || 0))
    const page = memory.page(q.q || '', { limit, offset }, vec)
    return { ok: true, items: page.items, total: page.total, hasMore: page.hasMore, stats: memory.stats() }
  })

  open('/memory/graph-state', async () => {
    const memory = memOf()
    if (!memory) return offResult()
    let brightnessFn = fallbackBrightness
    let fadingThreshold = DEFAULT_FADING_THRESHOLD
    try {
      const g = api.lib?.('features/memory-graph.js')
      if (typeof g?.brightness === 'function') brightnessFn = g.brightness
      if (Number.isFinite(Number(g?.FADING_THRESHOLD))) fadingThreshold = Number(g.FADING_THRESHOLD)
    } catch {}
    const now = Date.now()
    const meta = new Map(((typeof memory.metaAll === 'function' ? memory.metaAll() : []) || []).map((x) => [x.id, x]))
    const live = (memory.list('') || []).filter((m) => !m.invalidAt)
    const arch = (typeof memory.archived === 'function' ? memory.archived() : []) || []
    const bright = live.filter((m) => {
      const mt = meta.get(m.id) || {}
      return brightnessFn({ S: mt.tau, lastHit: mt.lastHit || m.lastHit }, m, now) >= 0.7
    }).length
    const dim = live.filter((m) => {
      const mt = meta.get(m.id) || {}
      return brightnessFn({ S: mt.tau, lastHit: mt.lastHit || m.lastHit }, m, now) < fadingThreshold
    }).length
    const regionCount = new Set(live.map((m) => (m.about ? 'person' : String(m.source) === 'event' ? 'event' : 'knowledge'))).size
    const cached = readCachedGraph()
    const cachedGroups = cached && cached.layout && Array.isArray(cached.layout.groups) ? cached.layout.groups.length : 0
    return {
      ok: true,
      setting: { autoRecall: api.config?.()?.memory?.recallMode !== 'trigger' },
      stats: {
        total: live.length + arch.length,
        live: live.length,
        archived: arch.length,
        outdated: 0,
        bright,
        dim,
        clusters: cachedGroups || regionCount,
        lastSync: cached.at || 0,
      },
    }
  })

  open('/persona/overview', async () => {
    const memory = memOf()
    if (!memory) return offResult()
    return { ok: true, list: memory.personaOverview() }
  })
}
