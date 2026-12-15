// Aurabot 扩展：琳 · 酒馆人格外挂（纯 ESM，零外部依赖）。
//
// 为原版琳（#10007，Pre-Chaos 时间切片）提供：
//   1. 按需世界书（LB-01~LB-10）与混沌琳/冒充教主边界守卫
//   2. 私聊 / 群聊场域面具（Scene Masks）与幽灵生活感轻布景
//   3. 默认关闭且可调频的中文括号微动作开关（actionRate + 出站 <= 15 字硬护卫）
//   4. 三层中文冷笑话灵感脑 + 两段式钓鱼抖包袱 + 小本本持久化 + 心情联动

import { BUNDLED_JOKES } from './lib/jokes-data.mjs'
import { matchLorebook, formatLorebookHint, detectBoundaryProbe } from './lib/lorebook.mjs'
import {
  ACTION_MAX_CHARS,
  shouldAllowAction,
  buildActionPromptHint,
  sanitizeReplyActions,
} from './lib/actions.mjs'
import {
  createJokeVault,
  selectJokeCandidate,
  formatJokePromptHint,
  formatPendingPunchlineHint,
  detectPunchlineSetupUsed,
  detectUserJokeFeedback,
  isJokeBlockedContext,
} from './lib/jokes.mjs'
import { buildSceneRule } from './lib/scene-masks.mjs'

const CHAT_STATE_MAX = 200
const RECENT_JOKES_MAX = 15

function resolvePersonaId(api, sessionId) {
  const fromHub = sessionId && api.core?.hub?.personaOf?.(sessionId)
  if (fromHub) return String(fromHub)
  try {
    const personasMod = api.lib?.('persona/personas.js')
    if (personasMod?.personaNow) {
      const scoped = personasMod.personaNow(api.config())
      if (scoped) return String(scoped)
    }
  } catch {}
  return String(api.config?.()?.persona?.current || '')
}

function isTargetPersona(api, settings, sessionId) {
  if (settings.enabled === false) return false
  const target = String(settings.personaId || 'rim').trim()
  if (!target || target === '*') return true
  const current = resolvePersonaId(api, sessionId)
  if (!current) return false
  return current === target
}

function clampRate(v) {
  const n = Number(v)
  if (!Number.isFinite(n)) return 0
  return Math.min(1, Math.max(0, Math.round(n * 100) / 100))
}

function clampInt(v, d, lo, hi) {
  const n = Number(v)
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.round(n))) : d
}

/** @type {import('../aurabot').AurabotModule} */
export default {
  id: 'rim-tavern',
  name: '琳 · 酒馆人格外挂',
  version: '0.1.0',
  api: 1,
  tab: 'persona',
  navGroup: 'self',
  description: '原版琳专属：按需世界书、私聊/群聊面具、可调频短微动作开关、三层中文冷笑话与两段式钓鱼抖包袱',
  defaults: {
    enabled: true,
    personaId: 'rim',
    lorebookEnabled: true,
    jokesEnabled: true,
    actionRate: 0,
    actionMaxChars: ACTION_MAX_CHARS,
    jokeCooldownTurns: 4,
    moodNudgeEnabled: true,
    groupSilentJokes: true,
  },
  settings: [
    { key: 'enabled', label: '启用琳酒馆外挂', type: 'switch', hint: '总开关；关闭后不再注入世界书、冷笑话或微动作规则' },
    { key: 'personaId', label: '生效人格 ID', type: 'text', placeholder: 'rim', hint: '默认只在人格 ID 为 rim 时生效（填 * 可强制所有生效）' },
    { key: 'lorebookEnabled', label: '按需世界书（LB-01~10）', type: 'switch', hint: '仅当聊天提到对应原典关键词时注入，避免长设定常驻挤占记忆' },
    { key: 'jokesEnabled', label: '中文冷笑话灵感脑', type: 'switch', hint: '支持语境匹配、冷却门控、两段式钓鱼包袱与小本本偷师' },
    { key: 'actionRate', label: '微动作概率（0=纯对话）', type: 'number', min: 0, max: 1, step: 0.05, hint: '默认 0 为纯对话流；试水推荐 0.15~0.30，不好用随时改回 0；群聊强制为 0' },
    { key: 'actionMaxChars', label: '微动作最大字数（含括号）', type: 'number', min: 6, max: 20, step: 1, hint: '默认 15 字，超过长度会在出站时自动剥离，防止写成小作文' },
    { key: 'jokeCooldownTurns', label: '冷笑话最小冷却轮数', type: 'number', min: 1, max: 20, step: 1, hint: '成功抛出冷笑话后至少间隔几轮再考虑下一个，避免刷屏' },
    { key: 'moodNudgeEnabled', label: '冷场/接梗情绪联动', type: 'switch', hint: '被接梗时轻度提升心情，被嫌冷时微降心情' },
    { key: 'groupSilentJokes', label: '群聊热场静默保护', type: 'switch', hint: '开启后群聊不主动触发冷笑话候选，保持更克制的短句风格' },
  ],

  setup(api) {
    const settings = () => ({ ...this.defaults, ...(api.settings?.() || {}) })
    const vault = createJokeVault({ dataDir: () => api.dataDir() })
    const chatStates = new Map()

    function stateOf(chatId) {
      const key = String(chatId || 'default')
      if (!chatStates.has(key)) {
        if (chatStates.size >= CHAT_STATE_MAX) {
          const oldest = chatStates.keys().next().value
          chatStates.delete(oldest)
        }
        chatStates.set(key, {
          cooldownLeft: 0,
          recentIds: [],
          pendingPunchline: null,
          offeredJoke: null,
          lastAllowAction: false,
          lastActionRate: 0,
          justSettledFeedback: '',
          stats: { offered: 0, delivered: 0, positive: 0, cold: 0 },
        })
      }
      return chatStates.get(key)
    }

    function pushRecent(st, jokeId) {
      st.recentIds = [jokeId, ...st.recentIds.filter((x) => x !== jokeId)].slice(0, RECENT_JOKES_MAX)
    }

    // 1. 按私聊 / 群聊注入场域面具规则（仅在当前人格为 rim 时生效）
    api.rule((kind) => {
      const s = settings()
      if (!isTargetPersona(api, s)) return ''
      return buildSceneRule(kind, s)
    })

    // 2. 每轮 prompt 动态注入：世界书 + 冷笑话灵感/收网 + 可选短微动作提示
    api.on('prompt', (content, info = {}) => {
      if (!info || !info.chat || info.chat.kind === 'system' || !Array.isArray(content)) return content
      const s = settings()
      if (!isTargetPersona(api, s, info.sessionId)) return content

      const chatId = info.chat.chatId || `${info.chat.kind}:${info.chat.userId || info.chat.groupId || 'unknown'}`
      const st = stateOf(chatId)
      const queryText = String(info.queryText || '').trim()
      const blocks = []

      // 重置本轮临时标记
      st.offeredJoke = null
      st.justSettledFeedback = ''
      st.lastActionRate = clampRate(s.actionRate)

      const probe = detectBoundaryProbe(queryText)
      if (probe) blocks.push(probe.hint)

      if (s.lorebookEnabled !== false && queryText) {
        const hits = matchLorebook(queryText, { kind: info.chat.kind })
        const loreHint = formatLorebookHint(hits)
        if (loreHint) blocks.push(loreHint)
      }

      if (s.jokesEnabled !== false && queryText) {
        if (st.pendingPunchline) {
          const pending = st.pendingPunchline
          const fb = detectUserJokeFeedback(queryText)
          if (fb === 'stop' || isJokeBlockedContext(queryText)) {
            st.pendingPunchline = null
          } else {
            blocks.push(formatPendingPunchlineHint(pending))
            // 无论本轮是抖包袱还是没接茬嘟囔收尾，都在本轮后消耗掉，绝不反复纠缠
            st.pendingPunchline.ttlTurns = (st.pendingPunchline.ttlTurns || 1) - 1
          }
        } else {
          const candidate = selectJokeCandidate(queryText, {
            kind: info.chat.kind,
            state: st,
            jokes: vault.all(),
            cooldownTurns: clampInt(s.jokeCooldownTurns, 4, 1, 20),
            groupSilentJokes: s.groupSilentJokes !== false,
          })
          if (candidate) {
            st.offeredJoke = candidate
            st.stats.offered++
            blocks.push(formatJokePromptHint(candidate))
          }
        }
      }

      const allowAction = shouldAllowAction({
        kind: info.chat.kind,
        actionRate: clampRate(s.actionRate),
        queryText,
      })
      st.lastAllowAction = allowAction
      if (allowAction) {
        blocks.push(buildActionPromptHint(clampInt(s.actionMaxChars, ACTION_MAX_CHARS, 6, 20)))
      }

      if (!blocks.length) return content
      return [...content, { type: 'text', text: blocks.join('\n\n') }]
    })

    // 3. 出站微动作硬守卫：actionRate=0 或群聊时剥离舞台括号动作，开启时限制最多 1 条且 <= 15 字
    api.on('reply', (text, info = {}) => {
      const s = settings()
      if (!isTargetPersona(api, s)) return undefined
      const chatId = String(info.chatId || '')
      const isGroup = chatId.startsWith('group:')
      const st = chatStates.get(chatId)
      const allowAction = !isGroup && Boolean(st?.lastAllowAction) && clampRate(s.actionRate) > 0
      const cleaned = sanitizeReplyActions(text, {
        allowAction,
        maxChars: clampInt(s.actionMaxChars, ACTION_MAX_CHARS, 6, 20),
      })
      return cleaned === text ? undefined : cleaned
    })

    // 4. 观察交互状态：冷却倒计时、arm 两段式钓鱼状态、记录冷场/接梗反馈并轻度联动心情
    api.on('activity', (a) => {
      if (!a || !a.chatId || String(a.chatId).startsWith('system:')) return
      const s = settings()
      if (!isTargetPersona(api, s)) return
      const st = stateOf(a.chatId)

      if (a.kind === 'in' && a.text && s.jokesEnabled !== false) {
        if (st.cooldownLeft > 0) st.cooldownLeft--
        const fb = detectUserJokeFeedback(a.text)
        if (st.justSettledFeedback === 'waiting') {
          if (fb === 'positive') {
            st.stats.positive++
            st.justSettledFeedback = 'positive'
            if (s.moodNudgeEnabled !== false) api.use?.('mood')?.nudge?.(0.06, '冷笑话被接住了', a.chatId)
          } else if (fb === 'cold') {
            st.stats.cold++
            st.justSettledFeedback = 'cold'
            if (s.moodNudgeEnabled !== false) api.use?.('mood')?.nudge?.(-0.03, '冷笑话冷场了', a.chatId)
          } else if (fb !== 'bite') {
            st.justSettledFeedback = ''
          }
        }
      }

      if (a.kind === 'out' && a.reply) {
        const cooldownMax = clampInt(s.jokeCooldownTurns, 4, 1, 20)

        // 若上一轮已有待收网包袱，本轮回复完后清理（最多保留 1 次追问窗口）
        if (st.pendingPunchline) {
          const ttl = Number(st.pendingPunchline.ttlTurns ?? 0)
          if (ttl <= 0) {
            st.pendingPunchline = null
            st.justSettledFeedback = 'waiting'
          }
        }

        // 若本轮给了候选且模型确实用了它，激活冷却或两段式钓鱼状态
        if (st.offeredJoke) {
          const cand = st.offeredJoke
          st.offeredJoke = null
          if (cand.mode === 'two_turn' && detectPunchlineSetupUsed(a.reply, cand)) {
            st.pendingPunchline = {
              jokeId: cand.id,
              setup: cand.setup,
              punchline: cand.punchline,
              missMutter: cand.missMutter,
              ttlTurns: 1,
            }
            st.cooldownLeft = cooldownMax
            st.stats.delivered++
            pushRecent(st, cand.id)
          } else if (cand.mode === 'one_liner') {
            const kws = (cand.keywords || []).filter((k) => k && k.length >= 2)
            const setupWords = String(cand.setup || '').slice(0, 6)
            if (kws.some((k) => a.reply.includes(k)) || (setupWords && a.reply.includes(setupWords))) {
              st.cooldownLeft = cooldownMax
              st.stats.delivered++
              st.justSettledFeedback = 'waiting'
              pushRecent(st, cand.id)
            }
          }
        }
      }
    })

    // 5. 私聊专属工具：把对方讲的新冷笑话偷师记进「小本本」
    api.tool(({ chat, level, sessionId }) => {
      if (chat?.kind !== 'private' || level !== 'full') return []
      const s = settings()
      if (!isTargetPersona(api, s, sessionId) || s.jokesEnabled === false) return []
      return [
        api.defineTool({
          name: 'rim_save_joke',
          description: '当对方在聊天里讲了一个你觉得有意思的新冷笑话或谐音梗，且你想记进自己的「冷笑话小本本」以后现学现卖时调用。',
          properties: {
            setup: { type: 'string', description: '冷笑话正文，或两段式笑话的前半句铺垫' },
            punchline: { type: 'string', description: '可选；如果是两段式笑话，写谜底，否则留空' },
            keywords: { type: 'array', items: { type: 'string' }, description: '2 到 4 个方便以后触发的中文关键词' },
            source: { type: 'string', description: '来源说明，例如：刚才聊天听到的' },
          },
          required: ['setup', 'keywords'],
          execute: async ({ setup, punchline = '', keywords = [], source = '聊天偷师' }) => {
            if (api.core?.hub?.turnSendersAllOwner && !api.core.hub.turnSendersAllOwner(sessionId)) {
              return { ok: false, message: '仅支持在主人私聊中记录小本本' }
            }
            const item = vault.add({ setup, punchline, keywords, source })
            return { ok: true, message: `已记进小本本（${item.id}）：${item.setup}` }
          },
        }),
      ]
    })

    // 6. 主人快捷调试命令：/rimaction、/rimjoke、/rimlore
    api.command({
      name: 'rimaction',
      desc: '查看或设置琳的私聊微动作概率：/rimaction [0~1]',
      run: (arg) => {
        const s = settings()
        const raw = String(arg || '').trim()
        if (!raw) {
          return `琳微动作当前概率：${clampRate(s.actionRate)}（上限 ${clampInt(s.actionMaxChars, ACTION_MAX_CHARS, 6, 20)} 字，群聊强制关闭）`
        }
        const next = Number(raw)
        if (!Number.isFinite(next) || next < 0 || next > 1) {
          return '用法：/rimaction 0（关闭）或 /rimaction 0.2（0 到 1 之间）'
        }
        const clamped = clampRate(next)
        api.saveSettings({ actionRate: clamped })
        return clamped === 0
          ? '已关闭琳的微动作描写（actionRate = 0，纯对话流）。'
          : `已将琳的私聊微动作概率设为 ${clamped}（单条最多 1 处，含括号 <= ${clampInt(s.actionMaxChars, ACTION_MAX_CHARS, 6, 20)} 字）。`
      },
    })

    api.command({
      name: 'rimjoke',
      desc: '查看冷笑话库统计或向小本本加一条：/rimjoke [add 铺垫 || 谜底 || 关键词1,关键词2]',
      run: (arg) => {
        const raw = String(arg || '').trim()
        if (raw.startsWith('add ')) {
          const body = raw.slice(4).trim()
          const [setup = '', punchline = '', kwText = ''] = body.split('||').map((x) => x.trim())
          if (!setup) return '用法：/rimjoke add 前半句 || 谜底（可空） || 关键词1,关键词2'
          const keywords = kwText ? kwText.split(/[,，\s]+/).filter(Boolean) : [setup.slice(0, 4)]
          const item = vault.add({ setup, punchline, keywords, source: '主人手动添加' })
          return `已写入小本本 ${item.id}（${item.mode}）：${item.setup}`
        }
        const custom = vault.listCustom()
        return `琳冷笑话库：内置精选 ${BUNDLED_JOKES.length} 条 + 小本本自定义 ${custom.length} 条（冷却 ${clampInt(settings().jokeCooldownTurns, 4, 1, 20)} 轮）。`
      },
    })

    api.command({
      name: 'rimlore',
      desc: '预览某句话会命中琳世界书的哪些条目：/rimlore <测试文本>',
      run: (arg) => {
        const q = String(arg || '').trim()
        if (!q) return '用法：/rimlore <一句测试消息>'
        const hits = matchLorebook(q, { kind: 'private' })
        if (!hits.length) return '未命中任何世界书条目。'
        return '命中世界书：' + hits.map((h) => `${h.id}(${h.key})`).join('、')
      },
    })

    return {
      vault,
      stateOf,
      matchLorebook,
      sanitizeReplyActions,
    }
  },
}
