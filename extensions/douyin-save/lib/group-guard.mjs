// 非白名单群默认纯下载模式的事件解析、并发/频控护栏、60 秒去重与新群提醒。

import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs'
import { dirname } from 'node:path'

const RESEND_RE = /再发|重发|重新发|再来一遍|再发一次|再发一遍/
const HOUR_MS = 3600_000

function atomicWriteJson(file, data) {
  mkdirSync(dirname(file), { recursive: true })
  const next = `${file}.next`
  writeFileSync(next, JSON.stringify(data), 'utf8')
  renameSync(next, file)
}

function readJson(file) {
  try {
    if (!existsSync(file)) return null
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

/** 从 OneBot 原始群消息事件解析轻量消息对象（兼容消息段数组与字符串 CQ 码）。 */
export function parseOnebotGroupMsg(ev, selfId) {
  if (!ev || ev.post_type !== 'message' || ev.message_type !== 'group') return null
  const groupId = String(ev.group_id ?? '').trim()
  const userId = String(ev.user_id ?? ev.sender?.user_id ?? '').trim()
  if (!groupId || !userId) return null
  const self = String(selfId || ev.self_id || '').trim()
  if (self && userId === self) return null

  let mentioned = false
  let replyId = ''
  const texts = []

  if (Array.isArray(ev.message)) {
    for (const seg of ev.message) {
      if (!seg || typeof seg !== 'object') continue
      const d = seg.data || {}
      switch (seg.type) {
        case 'text':
          texts.push(String(d.text ?? ''))
          break
        case 'at':
          if (self && String(d.qq) === self) mentioned = true
          else if (String(d.qq) !== 'all') texts.push(`@${d.name || d.qq} `)
          break
        case 'reply':
          replyId = String(d.id ?? '')
          break
        case 'json': {
          const jsonVal = typeof seg.data === 'string' ? seg.data : d.data
          try {
            const j = typeof jsonVal === 'string' ? JSON.parse(jsonVal) : jsonVal
            const meta = j?.meta || {}
            const card = meta.detail_1 || meta.news || meta.music || Object.values(meta)[0] || {}
            const parts = [card.qqdocurl, card.jumpUrl, card.url, card.desc, card.title]
              .map((x) => String(x || '').trim())
              .filter(Boolean)
            if (parts.length) texts.push(parts.join(' '))
          } catch {
            const raw = typeof jsonVal === 'string' ? jsonVal : JSON.stringify(jsonVal || '')
            if (raw) texts.push(raw.replace(/\\\//g, '/'))
          }
          break
        }
        case 'xml': {
          const xmlVal = typeof seg.data === 'string' ? seg.data : d.data
          const raw = String(xmlVal || '').replace(/\\\//g, '/').trim()
          if (raw) texts.push(raw)
          break
        }
        default:
          break
      }
    }
  } else if (typeof ev.message === 'string') {
    const raw = ev.message
    if (self) {
      const atRe = new RegExp(`\\[CQ:at,[^\\]]*\\bqq=${self.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:[,\\]])`)
      if (atRe.test(raw)) mentioned = true
    }
    const replyMatch = raw.match(/\[CQ:reply,[^\]]*\bid=([^,\]]+)/)
    if (replyMatch) replyId = String(replyMatch[1] || '').trim()
    texts.push(raw.replace(/\[CQ:[^\]]*\]/g, ''))
  } else {
    return null
  }

  const sender = ev.sender || {}
  return {
    kind: 'group',
    chatId: `group:${groupId}`,
    groupId,
    userId,
    nickname: String(sender.card || sender.nickname || userId),
    messageId: String(ev.message_id ?? ''),
    text: texts.join('').replace(/\s+\n/g, '\n').trim(),
    mentioned,
    replyId,
    raw: ev,
  }
}

/** 创建群下载并发闸、默认群频控/去重及新群首次提醒状态机。 */
export function createGroupGuard({ api, settings, now = () => Date.now(), maxQueue = 4, dedupeMs = 60_000 } = {}) {
  let active = 0
  const waiters = []
  const hourly = new Map() // groupId -> number[]
  const recentLinks = new Map() // `${groupId}|${link}` -> timestamp
  let seenCache = null

  const seenFile = () => api.dataDir('default-groups-seen.json')

  const loadSeen = () => {
    if (seenCache) return seenCache
    const raw = readJson(seenFile())
    seenCache = raw && typeof raw.groups === 'object' && raw.groups ? { groups: { ...raw.groups } } : { groups: {} }
    return seenCache
  }

  const saveSeen = () => {
    try {
      atomicWriteJson(seenFile(), loadSeen())
    } catch (error) {
      api.log?.debug?.('默认群已见记录没写下来：', error.message)
    }
  }

  const markGroupSeen = (groupId) => {
    const gid = String(groupId || '').trim()
    if (!gid) return false
    const store = loadSeen()
    if (Object.hasOwn(store.groups, gid)) return false
    store.groups[gid] = { at: now() }
    saveSeen()
    return true
  }

  const maxConcurrent = () => Math.max(1, Math.min(10, Number(settings().groupMaxConcurrent) || 2))

  const runWithSlot = async (fn) => {
    if (active >= maxConcurrent()) {
      if (waiters.length >= maxQueue) {
        api.log?.warn?.(`群下载并发队列已满（活跃 ${active} / 排队 ${waiters.length}），跳过本次任务`)
        return { skipped: true, reason: 'busy' }
      }
      await new Promise((resolve) => waiters.push(resolve))
    }
    active++
    try {
      return await fn()
    } finally {
      active--
      if (waiters.length && active < maxConcurrent()) {
        const next = waiters.shift()
        next?.()
      }
    }
  }

  const allowDefaultGroup = (groupId, link, text = '') => {
    const gid = String(groupId || '').trim()
    const lnk = String(link || '').trim()
    const t = now()
    const dedupeKey = `${gid}|${lnk}`
    const prevAt = recentLinks.get(dedupeKey)
    if (prevAt && t - prevAt < dedupeMs && !RESEND_RE.test(String(text || ''))) {
      return { ok: false, reason: 'dedupe' }
    }

    const cap = Math.max(0, Number(settings().groupDefaultMaxPerHour ?? 20) || 0)
    const list = (hourly.get(gid) || []).filter((ts) => t - ts < HOUR_MS)
    if (cap > 0 && list.length >= cap) {
      hourly.set(gid, list)
      return { ok: false, reason: 'rate_limit' }
    }

    list.push(t)
    hourly.set(gid, list)
    recentLinks.set(dedupeKey, t)
    if (recentLinks.size > 500) recentLinks.delete(recentLinks.keys().next().value)
    return { ok: true }
  }

  const notifyOwnerDefaultGroup = async ({ groupId, reason = 'trigger' } = {}) => {
    const s = settings()
    if (s.groupDefaultNotifyOwner === false) return false
    const ownerQQ = String(api.config?.()?.ownerQQ || '').trim()
    if (!ownerQQ) return false
    const gid = String(groupId || '').trim()
    if (!gid) return false
    if (!markGroupSeen(gid)) return false

    let gname = ''
    try {
      gname = String(api.core?.hub?.groupName?.(gid) || '').trim()
    } catch {}
    const label = gname ? `${gname}（${gid}）` : gid
    const text = reason === 'join'
      ? `已加入非白名单群 ${label}，默认以纯下载静默模式待命（只响应 @ 发链，其余消息静默不记记忆）。如不想启用请发：/dy ban ${gid}`
      : `非白名单群 ${label} 首次通过默认纯下载模式触发转存（其余消息静默不记记忆）。如不想启用请发：/dy ban ${gid}`
    await api.sendText(`private:${ownerQQ}`, text).catch(() => {})
    return true
  }

  return {
    runWithSlot,
    allowDefaultGroup,
    markGroupSeen,
    notifyOwnerDefaultGroup,
    stats: () => ({ active, queued: waiters.length }),
  }
}
