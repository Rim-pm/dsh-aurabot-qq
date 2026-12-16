// 订阅 UP 主动态引擎：订阅列表独立存于 api.dataDir('subs.json')，游标与判定历史存于 api.dataDir('subs-state.json')。
// 消息全部走标准 api.sendText / sendImage / sendSegments，彻底不依赖宿主私有 hub 内部结构。

import { createBiliApi, UA } from './bili-api.mjs'
import { cleanExamples } from './examples.mjs'
import { createJudge, formatDigest, formatSummary, isLongNotice, pickImages } from './judge.mjs'
import { inHourWindow, readJson, writeJson } from './util.mjs'

const MAX_SUBS = 50
const IMG_MAX = 5 * 1024 * 1024

export const FILTER_WORDS = ['forward', 'lottery', 'video', 'article', 'draw', 'live', 'live_end']

const clip = (s, n) => (String(s || '').length > n ? String(s).slice(0, n) + '…' : String(s || ''))

export function resolveFilters(list = []) {
  const kinds = new Set()
  const regex = []
  for (const raw of Array.isArray(list) ? list : String(list || '').split(/[\s,，]+/)) {
    const s = String(raw || '').trim()
    if (!s) continue
    if (FILTER_WORDS.includes(s)) kinds.add(s)
    else {
      try { regex.push(new RegExp(s, 'i')) } catch {}
    }
  }
  return { kinds, regex }
}

export function keepDynamic(item, filters) {
  const f = filters && filters.kinds ? filters : resolveFilters(filters)
  const { kinds, regex } = f
  if (kinds.has('forward') && item.forward) return false
  if (kinds.has('lottery') && item.lottery) return false
  if (kinds.has('video') && item.kind === 'video') return false
  if (kinds.has('article') && item.kind === 'article') return false
  if (kinds.has('draw') && item.kind === 'draw') return false
  if (kinds.has('live') && item.kind === 'live') return false
  if (kinds.has('live_end') && item.kind === 'live' && item.live?.status !== 1) return false
  for (const re of regex) if (re.test(item.text || '') || re.test(item.title || '')) return false
  return true
}

export function compareId(a, b) {
  try {
    const x = BigInt(String(a || '0'))
    const y = BigInt(String(b || '0'))
    return x < y ? -1 : x > y ? 1 : 0
  } catch {
    return String(a || '').length - String(b || '').length
  }
}

export function parseTarget(text) {
  const s = String(text || '').trim()
  if (!s) return {}
  const space = s.match(/space\.bilibili\.com\/(\d{3,})/i)
  if (space) return { mid: space[1] }
  const param = s.match(/(?:mid|uid)=(\d{3,})/i)
  if (param) return { mid: param[1] }
  const dyn = s.match(/(?:t\.bilibili\.com|bilibili\.com\/(?:opus|dynamic))\/(\d{10,})/i)
  if (dyn) return { dynId: dyn[1] }
  const bare = s.match(/^(\d{3,})$/)
  if (bare) return { ambiguous: bare[1] }
  return { name: s }
}

export function findMid(text) {
  return parseTarget(text).mid || ''
}

function bodyOf(text, lines = 0) {
  const body = String(text || '').trim()
  if (!body || !lines) return body
  const all = body.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
  if (all.length <= lines) return all.join('\n')
  return all.slice(0, lines).join('\n') + '…'
}

const RAW_KIND_LABEL = { video: '视频投稿', live: '直播动态', article: '专栏公告' }

export function formatDynamic(item, sub, { bodyLines = 0 } = {}) {
  const who = (sub && sub.name) || item.author || 'UP主'
  const kindLabel = RAW_KIND_LABEL[item.kind] || '新动态'
  const headLines = [`📢 ${who} · ${kindLabel}`]
  if (item.kind === 'video' && item.title) headLines.push(`投稿了视频《${item.title}》`)
  else if (item.kind === 'live') headLines.push(item.live?.status === 1 ? `开播了${item.live.title ? '：' + item.live.title : ''}` : `下播了${item.live?.title ? '：' + item.live.title : ''}`)
  else if (item.title) headLines.push(`《${item.title}》`)

  const blocks = [headLines.join('\n')]
  const body = bodyOf(item.text, bodyLines)
  if (body) blocks.push(body)
  else if (item.kind !== 'video' && item.kind !== 'live' && !item.title) blocks.push('（这条没有正文）')

  const tail = []
  if (item.images?.length) tail.push(`（配图 ${item.images.length} 张）`)
  if (item.url) tail.push(`原文：${item.url}`)
  if (tail.length) blocks.push(tail.join('\n'))
  return blocks.filter(Boolean).join('\n\n')
}

function needsExpand(item) {
  return Boolean(item && item.id && (item.hasMore || (item.kind === 'article' && /(?:\.\.\.|…)$/.test(String(item.text || '').trim()))))
}

async function grabImage(url, fetchImpl = fetch) {
  try {
    const r = await fetchImpl(url, {
      headers: { 'user-agent': UA, referer: 'https://www.bilibili.com/' },
      signal: AbortSignal.timeout(20000),
    })
    if (!r.ok) return null
    const buf = Buffer.from(await r.arrayBuffer())
    return buf.length && buf.length <= IMG_MAX ? buf : null
  } catch {
    return null
  }
}

export function createSubs({
  dataDir,
  getSettings,
  getConfig,
  getCookie,
  sendText,
  sendImage,
  sendSegments,
  getFeedChatId,
  memory,
  log,
  api: injected,
  ask,
  canSee,
  sleep,
  fetchImpl = fetch,
} = {}) {
  const cfg = () => (typeof getSettings === 'function' ? getSettings() : null) || getConfig?.()?.bili || {}
  const cookieFn = typeof getCookie === 'function' ? getCookie : () => cfg().cookie || ''
  const api = injected || createBiliApi({ getCookie: cookieFn, log, fetchImpl })
  const wait = sleep || ((ms) => new Promise((r) => setTimeout(r, ms)))
  const stateFile = () => dataDir('subs-state.json')
  const subsFile = () => dataDir('subs.json')
  const load = () => readJson(stateFile(), () => ({ cursors: {}, lastPoll: 0, judged: [] }))
  const save = (s) => writeJson(stateFile(), s)

  const subs = () => {
    const stored = readJson(subsFile(), null)
    if (stored && Array.isArray(stored.items)) return stored.items
    const legacy = getConfig?.()?.bili?.subs
    return Array.isArray(legacy) ? legacy : []
  }
  const saveSubs = (items) => writeJson(subsFile(), { version: 1, items })

  const judge = createJudge({ getSettings: cfg, getConfig, ask, canSee, log, fetchImpl })
  let busy = false

  const ownerChat = () => {
    try { const id = getFeedChatId?.(); if (id) return id } catch {}
    const qq = getConfig?.()?.ownerQQ
    return qq ? `private:${qq}` : ''
  }
  const intervalMs = () => Math.max(1, Number(cfg().subIntervalMin) || 15) * 60_000

  async function deliverText(to, text) {
    if (typeof sendText !== 'function') return false
    const r = await sendText(to, text)
    return r !== null
  }

  async function deliverImage(to, src) {
    if (typeof sendImage !== 'function') return null
    return sendImage(to, src).catch(() => null)
  }

  async function pushOne(sub, item, verdict) {
    const g = getConfig?.() || {}
    const c = cfg()
    const to = ownerChat()
    if (!to) return false
    const ai = Boolean(verdict && verdict.by === 'ai')
    const failed = Boolean(verdict && verdict.by === 'fail')
    let text = ai
      ? formatSummary(item, sub, verdict, { images: c.subForwardImages, link: c.aiFilterLink })
      : formatDynamic(item, sub, { bodyLines: failed ? 2 : 0 })
    if (failed) text += '\n\n（AI 没判成，原样转给你）'
    if (g.dryRun) {
      log?.info?.(`试运行：本来要推送 B 站动态（${sub.name || item.author || sub.mid}）${clip(item.text || item.title, 40)}${ai ? `（AI 判 ${verdict.level} 级）` : ''}`)
      return false
    }
    const withImages = Boolean(c.subForwardImages)
    let sent = false
    if (ai && withImages && typeof sendSegments === 'function') {
      const urls = pickImages(item, verdict).slice(0, 9)
      const bufs = urls.length ? (await Promise.all(urls.map((url) => grabImage(url, fetchImpl)))).filter(Boolean) : []
      if (bufs.length) {
        const segs = [
          { type: 'text', data: { text } },
          ...bufs.map((buf) => ({ type: 'image', data: { file: 'base64://' + buf.toString('base64') } })),
        ]
        try {
          const r = await sendSegments(to, segs, '[B站动态] ' + clip(text, 40))
          if (r === null) return false
          sent = true
        } catch (error) {
          log?.warn?.('图文一条没发出去，拆开发：', error.message)
          try {
            const ok = await deliverText(to, text)
            if (!ok) return false
          } catch (e2) {
            log?.warn?.('推送 B 站动态失败：', e2.message)
            return false
          }
          for (const buf of bufs) await deliverImage(to, 'base64://' + buf.toString('base64'))
          sent = true
        }
      }
    }
    if (!sent) {
      try {
        const ok = await deliverText(to, text)
        if (!ok) return false
      } catch (error) {
        log?.warn?.('推送 B 站动态失败：', error.message)
        return false
      }
      if (withImages) {
        const urls = (ai ? pickImages(item, verdict) : (item.images || [])).slice(0, 9)
        for (const url of urls) {
          const buf = await grabImage(url, fetchImpl)
          if (!buf) continue
          await deliverImage(to, 'base64://' + buf.toString('base64'))
        }
      }
    }
    memory?.addEvent?.({ text: `在B站看到${sub.name || item.author || 'UP主'}发了动态：${clip(verdict?.title || item.text || item.title || '（无正文）', 60)}`, tags: ['B站', '动态'], importance: 0.4 })
    log?.info?.(`推送了 B 站动态：${sub.name || item.author || sub.mid} ${item.id}${ai ? `（AI：${verdict.level} 级）` : ''}`)
    return true
  }

  function noteDigest(sub, entries) {
    for (const e of entries) {
      memory?.addEvent?.({ text: `在B站看到${sub.name || e.item.author || 'UP主'}发了动态：${clip(e.verdict?.title || e.item.text || e.item.title || '（无正文）', 60)}`, tags: ['B站', '动态'], importance: 0.4 })
    }
    log?.info?.(`推送了 B 站动态（合并 ${entries.length} 条）：${sub.name || sub.mid} ${entries.map((e) => e.item.id).join(',')}`)
  }

  async function pushDigest(sub, entries) {
    const g = getConfig?.() || {}
    const c = cfg()
    const to = ownerChat()
    if (!to || !entries.length) return []
    if (g.dryRun) {
      log?.info?.(`试运行：本来要合并推送 B 站动态（${sub.name || sub.mid}）${entries.length} 条`)
      return []
    }
    const split = async (why) => {
      log?.warn?.(`合并推送没发出去（${why}），拆回一条一条发`)
      const ok = []
      for (const e of entries) if (await pushOne(sub, e.item, e.verdict)) ok.push(e.item.id)
      return ok
    }
    let text = ''
    let images = []
    try {
      ({ text, images } = formatDigest(sub, entries, { images: c.subForwardImages, link: c.aiFilterLink }))
    } catch (error) {
      return split('排版出错：' + error.message)
    }
    const bufs = images.length ? (await Promise.all(images.map((url) => grabImage(url, fetchImpl)))).filter(Boolean) : []
    if (images.length && !bufs.length) {
      try {
        ({ text } = formatDigest(sub, entries, { images: false, link: c.aiFilterLink }))
      } catch {}
    }
    if (bufs.length && typeof sendSegments === 'function') {
      const segs = [
        { type: 'text', data: { text } },
        ...bufs.map((buf) => ({ type: 'image', data: { file: 'base64://' + buf.toString('base64') } })),
      ]
      try {
        const r = await sendSegments(to, segs, '[B站动态] ' + clip(text, 40))
        if (r === null) return []
        noteDigest(sub, entries)
        return entries.map((e) => e.item.id)
      } catch (error) {
        return split(error.message)
      }
    }
    try {
      const ok = await deliverText(to, text)
      if (!ok) return []
    } catch (error) {
      return split(error.message)
    }
    for (const buf of bufs) await deliverImage(to, 'base64://' + buf.toString('base64'))
    noteDigest(sub, entries)
    return entries.map((e) => e.item.id)
  }

  function recordJudged(s, sub, item, verdict, keep) {
    s.judged = Array.isArray(s.judged) ? s.judged : []
    s.judged.unshift({
      at: Date.now(),
      mid: String(sub.mid),
      name: sub.name || '',
      id: item.id,
      keep,
      level: Number(verdict.level) || 0,
      by: verdict.by || '',
      title: verdict.title || clip(item.text || item.title || '（无正文）', 40),
      why: verdict.why || '',
    })
    s.judged.length = Math.min(s.judged.length, 40)
  }

  async function poll({ force = false } = {}) {
    const g = getConfig?.() || {}
    const c = cfg()
    if (busy) return { ok: false, message: '正在查' }
    if (g.enabled === false || !c.enabled) return { ok: false, message: '插件或 B 站没打开' }
    const list = subs()
    if (!list.length) return { ok: false, message: '还没有订阅的 UP 主' }
    busy = true
    const s = load()
    const gap = Math.max(0, Number(c.subGapSec) || 0) * 1000
    const limit = Math.max(1, Number(c.subMaxPerPoll) || 3)
    let pushed = 0
    let failed = 0
    let checked = 0
    try {
      for (const sub of list) {
        if (!sub || !sub.mid) continue
        if (!s.cursors[sub.mid]) s.cursors[sub.mid] = { cursor: '', fails: 0, lastPollAt: 0, lastError: '' }
        const st = s.cursors[sub.mid]
        if (!force && st.lastPollAt && Date.now() - st.lastPollAt < intervalMs()) continue
        if (checked && gap) await wait(gap)
        checked++
        st.lastPollAt = Date.now()
        let items
        try {
          items = await api.dynamicFeed(sub.mid)
        } catch (error) {
          st.fails = (st.fails || 0) + 1
          st.lastError = error.message
          failed++
          log?.debug?.(`查 ${sub.name || sub.mid} 的动态失败：`, error.message)
          continue
        }
        // B 站对风控会静默返回空列表，不能把 0 条当没发而推进游标
        if (!items.length) {
          if (st.cursor) {
            st.fails = (st.fails || 0) + 1
            st.lastError = 'B 站返回空列表（可能是风控）'
          } else {
            st.fails = 0
            st.lastError = ''
          }
          continue
        }
        st.fails = 0
        st.lastError = ''
        const top = items.reduce((a, b) => (compareId(b.id, a) > 0 ? b.id : a), st.cursor || '0')
        if (!st.cursor) { st.cursor = top; continue }
        const filters = resolveFilters(sub.filters)
        const pending = items
          .filter((it) => it.id && keepDynamic(it, filters) && compareId(it.id, st.cursor) > 0)
          .sort((a, b) => compareId(a.id, b.id))
        const batch = pending.slice(-limit)
        const done = new Set()
        for (const it of pending.slice(0, pending.length - batch.length)) done.add(it.id)
        const deliverable = !g.dryRun && Boolean(ownerChat())
        if (batch.length) {
          const expandedBatch = []
          for (const it of batch) {
            if (!needsExpand(it) || typeof api.opusDetail !== 'function') {
              expandedBatch.push(it)
              continue
            }
            try {
              const detail = await api.opusDetail(it.id)
              if (detail && detail.text && detail.text.length > String(it.text || '').length) {
                expandedBatch.push({
                  ...it,
                  title: it.title || detail.title || '',
                  text: detail.text,
                  images: detail.images?.length ? detail.images : it.images,
                  hasMore: false,
                  expanded: true,
                })
              } else if (detail && !it.title && detail.title) {
                expandedBatch.push({ ...it, title: detail.title })
              } else {
                expandedBatch.push(it)
              }
            } catch (error) {
              log?.debug?.(`展开长动态 ${it.id} 失败（沿用摘要）：`, error.message)
              expandedBatch.push(it)
            }
          }
          const verdicts = await judge.judge(sub, expandedBatch).catch((error) => {
            log?.debug?.('整批判定出错（原样转）：', error.message)
            return []
          })
          const byId = new Map(verdicts.map((v) => [v.id, v]))
          const floor = judge.minLevelOf(sub)
          const kept = []
          for (const it of expandedBatch) {
            const v = byId.get(it.id) || { id: it.id, keep: true, level: 2, by: 'fail', why: '没拿到判定，照转' }
            const keep = v.by === 'ai' ? v.keep !== false && v.level >= floor : v.keep !== false
            if (!keep) { recordJudged(s, sub, it, v, false); done.add(it.id); continue }
            kept.push({ item: it, verdict: v })
          }
          const aiKept = kept.filter((e) => e.verdict.by === 'ai')
          const rawKept = kept.filter((e) => e.verdict.by !== 'ai')
          const standalone = aiKept.filter((e) => isLongNotice(e.item, e.verdict))
          const digestable = aiKept.filter((e) => !isLongNotice(e.item, e.verdict))
          const sentIds = new Set()
          for (const e of standalone) if (await pushOne(sub, e.item, e.verdict)) sentIds.add(e.item.id)
          if (c.subDigest && judge.modeOf(sub) === 'ai' && digestable.length > 1) {
            for (const id of await pushDigest(sub, digestable)) sentIds.add(id)
          } else {
            for (const e of digestable) if (await pushOne(sub, e.item, e.verdict)) sentIds.add(e.item.id)
          }
          for (const e of rawKept) if (await pushOne(sub, e.item, e.verdict)) sentIds.add(e.item.id)
          for (const e of kept) {
            if (sentIds.has(e.item.id) || !deliverable) { done.add(e.item.id); recordJudged(s, sub, e.item, e.verdict, true) }
          }
          pushed += sentIds.size
        }
        const allDone = pending.every((it) => done.has(it.id))
        if (allDone) {
          st.cursor = top
        } else {
          let next = st.cursor
          for (const it of pending) {
            if (!done.has(it.id)) break
            next = it.id
          }
          st.cursor = next
        }
      }
      s.lastPoll = Date.now()
      return {
        ok: true,
        message: `查了 ${checked} 个，推送 ${pushed} 条${failed ? `，${failed} 个失败` : ''}`,
        pushed, checked, failed,
      }
    } finally {
      save(s)
      busy = false
    }
  }

  async function subscribe(input, filters = []) {
    const target = parseTarget(input)
    let mid = target.mid || ''
    let name = ''
    if (!mid && target.ambiguous) {
      const n = target.ambiguous
      try {
        const c = await api.card(n)
        if (c && c.name) { mid = c.mid; name = c.name }
      } catch (error) { log?.debug?.(`按 UID ${n} 查不到：`, error.message) }
      if (!mid) {
        try {
          const who = await api.dynamicAuthor(n)
          mid = who.mid
          name = who.name
        } catch (error) {
          return { ok: false, message: `这串数字既查不到 UP 主，也查不到动态（${error.message}）` }
        }
      }
    }
    if (!mid && target.dynId) {
      try {
        const who = await api.dynamicAuthor(target.dynId)
        mid = who.mid
        name = who.name
      } catch (error) {
        return { ok: false, message: `这条动态查不到作者（${error.message}）。填 UP 主的 UID，或者直接说 UP 主的名字` }
      }
    }
    if (!mid && target.name) {
      try {
        const hits = await api.searchUser(target.name)
        if (!hits.length) return { ok: false, message: `没搜到叫「${target.name}」的 UP 主` }
        mid = hits[0].mid
        name = hits[0].name
      } catch (error) {
        return { ok: false, message: `搜「${target.name}」失败（${error.message}），可以填 UID 试试` }
      }
    }
    if (!mid) return { ok: false, message: '没认出要订阅谁：填 UID、主页链接、动态链接，或者 UP 主的名字' }
    const cur = subs()
    if (cur.some((x) => String(x.mid) === mid)) return { ok: false, message: `已经订阅过 ${name || mid} 了` }
    if (cur.length >= MAX_SUBS) return { ok: false, message: `最多订阅 ${MAX_SUBS} 个` }
    if (!name) {
      try { name = (await api.card(mid)).name } catch (error) { log?.debug?.('查 UP 主名字失败：', error.message) }
    }
    const wanted = (Array.isArray(filters) ? filters : String(filters || '').split(/[\s,，]+/))
      .map((f) => String(f).trim()).filter(Boolean)
    const next = { mid, name, filters: wanted, prompt: '', mode: 'auto', minLevel: 0, examples: [] }
    saveSubs([...cur, next])
    try {
      const items = await api.dynamicFeed(mid)
      const top = items.reduce((a, b) => (compareId(b.id, a) > 0 ? b.id : a), '0')
      const s = load()
      s.cursors[mid] = { cursor: top === '0' ? '' : top, fails: 0, lastPollAt: Date.now(), lastError: '' }
      save(s)
    } catch (error) {
      log?.debug?.('记订阅游标失败（下次轮询再记）：', error.message)
    }
    return { ok: true, message: `订阅了 ${name || mid}${name ? '（' + mid + '）' : ''}，它发动态时会私聊告诉你`, mid, name }
  }

  function unsubscribe(input) {
    const raw = String(input || '').trim()
    const mid = findMid(raw) || raw
    const cur = subs()
    const hit = cur.find((x) => String(x.mid) === mid || (x.name && x.name === raw))
    if (!hit) return { ok: false, message: `没订阅 ${raw}` }
    saveSubs(cur.filter((x) => String(x.mid) !== String(hit.mid)))
    const s = load()
    delete s.cursors[hit.mid]
    if (Array.isArray(s.judged)) s.judged = s.judged.filter((x) => String(x.mid) !== String(hit.mid))
    save(s)
    return { ok: true, message: `取消订阅了 ${hit.name || hit.mid}` }
  }

  function update(mid, patch = {}) {
    const key = String(mid || '').trim()
    const cur = subs()
    const hit = cur.find((x) => String(x.mid) === key)
    if (!hit) return { ok: false, message: `没订阅 ${key || '这个号'}` }
    const prompt = patch.prompt === undefined ? (hit.prompt || '') : String(patch.prompt || '').trim().slice(0, 500)
    const mode = ['auto', 'raw'].includes(patch.mode) ? patch.mode : (hit.mode === 'raw' ? 'raw' : 'auto')
    const own = patch.minLevel === undefined ? Number(hit.minLevel) || 0 : Math.round(Number(patch.minLevel) || 0)
    const minLevel = Math.max(0, Math.min(3, own))
    let examples = cleanExamples(hit.examples)
    if (patch.examples !== undefined) {
      if (!Array.isArray(patch.examples)) return { ok: false, message: '例子的格式不对，没存（原来的没动）' }
      examples = cleanExamples(patch.examples)
    }
    try {
      saveSubs(cur.map((x) => (String(x.mid) === key ? { ...x, prompt, mode, minLevel, examples } : x)))
    } catch (error) {
      return { ok: false, message: `没存进去（${error.message}），原来的没动` }
    }
    const saved = subs().find((x) => String(x.mid) === key) || hit
    return {
      ok: true,
      message: `改了 ${hit.name || hit.mid} 的判定设置`,
      item: { mid: key, prompt: saved.prompt || '', mode: saved.mode === 'raw' ? 'raw' : 'auto', minLevel: Number(saved.minLevel) || 0, examples: cleanExamples(saved.examples) },
    }
  }

  function list() {
    const s = load()
    return subs().map((sub) => {
      const st = s.cursors[sub.mid] || {}
      return {
        mid: sub.mid,
        name: sub.name || '',
        filters: Array.isArray(sub.filters) ? sub.filters : [],
        prompt: sub.prompt || '',
        mode: sub.mode === 'raw' ? 'raw' : 'auto',
        minLevel: Number(sub.minLevel) || 0,
        examples: cleanExamples(sub.examples),
        cursor: st.cursor || '',
        fails: st.fails || 0,
        lastError: st.lastError || '',
        lastPollAt: st.lastPollAt || 0,
      }
    })
  }

  function judged() {
    return (load().judged || []).slice(0, 40)
  }

  async function tick() {
    const g = getConfig?.() || {}
    const c = cfg()
    if (g.enabled === false || !c.enabled || !subs().length) return
    if (!inHourWindow(Date.now(), g?.speakUp?.awakeFrom ?? 8, g?.speakUp?.awakeTo ?? 23)) return
    if (Date.now() - (load().lastPoll || 0) < intervalMs()) return
    try {
      await poll()
    } catch (error) {
      log?.warn?.('查 B 站动态出错：', error.message)
    }
  }

  return {
    poll, subscribe, unsubscribe, update, list, judged, tick,
    state: () => ({ count: subs().length, lastPoll: load().lastPoll || 0, judgedCount: (load().judged || []).length }),
  }
}
