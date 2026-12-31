// 中文冷笑话灵感脑：关键词触发 + 冷却门控 + 两段式钓鱼抖包袱 + 小本本持久化。

import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { BUNDLED_JOKES } from './jokes-data.mjs'
import { isSensitiveOrCrisis } from './actions.mjs'

const STOP_OR_DISTRESS_RE = /(?:别讲(?:冷)?笑话|别开玩笑|别逗了|别逗我笑|不想听(?:冷)?笑话|别说了|认真说|正经说|难受死|崩溃|撑不住|很焦虑|很害怕|帮我看看报错|救命|急事)/i
const QUIET_TALK_RE = /(?:安静(?:说|聊|待|陪)|只想(?:安静|吐槽|说说话|说两句)|别吵|让我静静|不想听大道理)/i
const NEGATED_JOKE_RE = /(?:别|不要|不想|莫|不用)(?:再|给我)?(?:讲个?(?:冷)?笑话|听个?(?:冷)?笑话|来个?(?:冷)?梗|逗我笑)/i
const EXPLICIT_WANT_JOKE_RE = /(?<![别不莫])(?:想听个?(?:冷)?笑话|讲个?(?:冷)?笑话|来个?(?:冷)?梗|逗我笑)/i
const POSITIVE_FEEDBACK_RE = /(?:哈哈|好笑|噗|有点意思|接住了|妙啊|还不错|这梗行|冷到了|哈哈哈哈)/i
const COLD_FEEDBACK_RE = /(?:好冷|真冷|冷死|冷场|不好笑|什么鬼|冷到了|好尬|好冷啊|冷啊)/i
const BITE_QUESTION_RE = /(?:为什么|怎么了|啥意思|什么意思|哪里|然后呢|细说|展开说说|怎么讲|啥呀)/i

export function isJokeBlockedContext(text) {
  const s = String(text || '').trim()
  if (!s) return false
  if (STOP_OR_DISTRESS_RE.test(s) || NEGATED_JOKE_RE.test(s)) return true
  if (isSensitiveOrCrisis(s)) return true
  // 用户明确只求安静说两句时，不投放冷笑话候选（明确主动点名想听笑话的例外）
  if (QUIET_TALK_RE.test(s) && !EXPLICIT_WANT_JOKE_RE.test(s)) return true
  return false
}

export function detectUserJokeFeedback(text) {
  const s = String(text || '').trim()
  if (!s) return 'neutral'
  if (STOP_OR_DISTRESS_RE.test(s)) return 'stop'
  if (COLD_FEEDBACK_RE.test(s) && !/哈哈/.test(s)) return 'cold'
  if (POSITIVE_FEEDBACK_RE.test(s)) return 'positive'
  if (BITE_QUESTION_RE.test(s) || s.endsWith('？') || s.endsWith('?')) return 'bite'
  return 'neutral'
}

/** 判断模型回复是否真的抛出了 two_turn 的半截包袱，避免模型选择“忍住不讲”时误挂状态。 */
export function detectPunchlineSetupUsed(replyText, candidate) {
  if (!candidate || candidate.mode !== 'two_turn') return false
  const reply = String(replyText || '').trim()
  if (!reply) return false
  // 如果模型直接把谜底也说穿了，就不再进入下一轮收网态
  if (candidate.punchline && reply.includes(candidate.punchline.slice(0, Math.min(8, candidate.punchline.length)))) {
    return false
  }
  const setupTokens = String(candidate.setup || '')
    .replace(/[，。！？、“”"‘’…\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 2)
  const kwTokens = (candidate.keywords || []).filter((k) => k && k.length >= 2)
  const hitSetup = setupTokens.some((tok) => reply.includes(tok))
  const hitKw = kwTokens.some((kw) => reply.includes(kw))
  return hitSetup || (hitKw && /[？?…]$/.test(reply))
}

/** 原子读写自定义“冷笑话小本本”。 */
export function createJokeVault({ dataDir }) {
  const filePath = join(typeof dataDir === 'function' ? dataDir() : String(dataDir), 'joke-vault.json')

  function readCustom() {
    try {
      if (!existsSync(filePath)) return []
      const data = JSON.parse(readFileSync(filePath, 'utf8'))
      return Array.isArray(data.custom) ? data.custom : []
    } catch {
      return []
    }
  }

  function writeCustom(custom) {
    mkdirSync(dirname(filePath), { recursive: true })
    const tmp = `${filePath}.tmp`
    writeFileSync(tmp, JSON.stringify({ version: 1, custom }, null, 2) + '\n', 'utf8')
    renameSync(tmp, filePath)
  }

  function add({ setup, punchline = '', keywords = [], source = '用户分享', tier = 'T2_PUN' }) {
    const cleanSetup = String(setup || '').trim()
    if (!cleanSetup) throw new Error('笑话内容不能为空')
    const cleanPunch = String(punchline || '').trim()
    const custom = readCustom()
    const id = `JK-USR-${String(custom.length + 1).padStart(3, '0')}`
    const item = {
      id,
      tier,
      mode: cleanPunch ? 'two_turn' : 'one_liner',
      topics: ['custom'],
      keywords: Array.isArray(keywords) && keywords.length ? keywords.map((k) => String(k).trim()).filter(Boolean) : [cleanSetup.slice(0, 4)],
      setup: cleanSetup,
      punchline: cleanPunch,
      missMutter: cleanPunch ? '……看来这次没接上。' : '',
      toneNote: `来自小本本（${String(source || '聊天偷师').trim()}）`,
      custom: true,
    }
    custom.push(item)
    writeCustom(custom)
    return item
  }

  function listCustom() {
    return readCustom()
  }

  function all() {
    return [...readCustom(), ...BUNDLED_JOKES]
  }

  return { filePath, add, listCustom, all }
}

/** 从三层冷笑话库 + 小本本中挑出最契合当前消息的 1 条候选。 */
export function selectJokeCandidate(queryText, { kind = 'private', state = {}, jokes = BUNDLED_JOKES, cooldownTurns = 4, groupSilentJokes = true } = {}) {
  const text = String(queryText || '').trim()
  if (!text) return null
  if (kind !== 'private' && groupSilentJokes) return null
  if (isJokeBlockedContext(text)) return null
  if ((state.cooldownLeft || 0) > 0) return null

  const recentIds = new Set(Array.isArray(state.recentIds) ? state.recentIds : [])
  const lower = text.toLowerCase()
  const scored = []

  for (const joke of jokes) {
    if (recentIds.has(joke.id)) continue
    let hits = 0
    for (const kw of joke.keywords || []) {
      const k = String(kw || '').toLowerCase()
      if (k && lower.includes(k)) hits++
    }
    if (!hits) continue
    const bonus = joke.custom ? 4 : joke.tier === 'T1_GHOST' ? 2 : 1
    scored.push({ joke, score: hits * 10 + bonus })
  }

  if (!scored.length) return null
  scored.sort((a, b) => b.score - a.score)
  return scored[0].joke
}

export function formatJokePromptHint(joke) {
  if (!joke) return ''
  const tierLabel = {
    T1_GHOST: '幽灵/均衡原创梗',
    T2_PUN: '中文谐音冷笑话',
    T3_DEADPAN: '轻冷幽默',
  }[joke.tier] || '冷笑话'

  if (joke.mode === 'two_turn') {
    return [
      '【灵感备忘 · 轻松闲聊优先自然带出】',
      `你刚刚脑海里闪过一个${tierLabel}念头。只要当前气氛轻松、对方不是在难受/焦虑/忙正事，请优先顺手用琳自然软乎的私聊口吻（用「你」，别用生硬的「您」）先只抛出前半句钩子等对方追问，不要一次把谜底说完；确实不合时宜时再略过：`,
      `- 前半句（抛钩参考，可用自己的话自然顺出）：${joke.setup}`,
      `- 适用语境：${joke.toneNote || '轻松闲聊'}`,
    ].join('\n')
  }

  return [
    '【灵感备忘 · 轻松闲聊优先自然带出】',
    `你刚刚脑海里闪过一个${tierLabel}念头。只要当前气氛轻松、对方不是在难受/焦虑/忙正事，请优先顺手用琳自然软乎的私聊口吻（用「你」，别用生硬的「您」）把这句冷幽默融进回复里（不用硬念原文）；确实不合时宜时再略过：`,
    `- 梗核参考：${joke.setup}`,
    `- 适用语境：${joke.toneNote || '轻松闲聊'}`,
  ].join('\n')
}

export function formatPendingPunchlineHint(pending) {
  if (!pending) return ''
  return [
    '【上一轮的半截冷笑话（待收尾）】',
    `你上一轮刚抛出前半句：「${pending.setup}」，原定谜底是：「${pending.punchline}」。`,
    '- 如果对方在追问「为什么 / 怎么了 / 然后呢」或顺着猜：自然抖出谜底，看看对方怎么反应；',
    `- 如果对方直接聊起了别的事、没接这茬：先稳稳回应对方的新话题，只在句尾极轻地带一句「${pending.missMutter || '……算了，本来想讲个冷笑话来着。'}」（也可干脆略过，绝不强拉回来）；`,
    '- 如果对方明确叫停或显露不适：立刻放弃这个包袱，专心处理对方的话。',
  ].join('\n')
}
