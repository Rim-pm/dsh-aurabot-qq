// 动态微动作开关（action_rate）与出站长度护卫。
// 默认 actionRate = 0 纯对话流；开启时仅允许私聊每条最多 1 处中文全角括号短动作（含括号 <= 15 字），
// 并在出站清洗时小心绕开代码块、颜文字和正常语义括注。

export const ACTION_MAX_CHARS = 15

export const MICRO_ACTIONS = [
  '（稍稍停顿）',
  '（微微偏过头）',
  '（思索片刻）',
  '（忍不住轻笑）',
  '（没忍住笑了一下）',
  '（轻轻点头）',
  '（略微低下头）',
  '（动作顿了一下）',
  '（有些无措地停住）',
  '（轻抚镰刀柄）',
  '（看了看镰刀）',
  '（把镰刀放稳）',
  '（轻轻放下茶杯）',
  '（捧着茶杯）',
  '（看了看杯沿）',
  '（略微鼓起腮帮）',
  '（把面具移到一旁）',
  '（重新理好手牌）',
  '（收起笑意）',
  '（认真地听着）',
  '（把注意力放回来）',
]

// 真实痛苦、紧急危机、突发现实跌落险情或严肃追问真实 AI 身份时，强制回归纯文字，不加任何舞台微动作。
const SENSITIVE_OR_CRISIS_RE = /(?:想死|自杀|割腕|跳楼|轻生|活不下去|崩溃了|撑不住了|救命|急救|医院|报警|出车祸|说真的.*(?:AI|人工智能|机器人)|严肃问.*(?:AI|人工智能)|别演了.*(?:AI|程序))/i
const ACUTE_ACCIDENT_RE = /(?:踩空|摔下来|摔倒|跌倒|滑倒|磕破|流血|烫伤|割伤|扭伤|砸到|差点摔|险些摔)/
const FICTIONAL_OR_GAME_RE = /(?:游戏里|在游戏|游戏中|角色|副本|BOSS|剧情里|动画里|漫画里|梦里)/i
const ACTION_CUE_RE = /(?:镰刀|喝茶|茶杯|抽鬼牌|面具|好冷|冷笑话|噗|\[戳了戳你\])/i

// 明显的舞台动作括注特征：配合独立位置判定识别，避免新动词绕过且不误伤语义括注或颜文字。
const STAGE_VERB_RE = /(?:轻笑|笑了一下|笑了笑|点头|偏过?头|歪头|低头|低下头|抬起?头|转过?头|把头|停顿|顿了?一下|停住|思索|思考|抚摸|轻抚|摩挲|放稳|放下|捧着|端起|看了看|看了一眼|瞄了一眼|望向|看向|鼓起?腮|移到一旁|理好手牌|收起笑意|听着|注意力|眨了?眨眼|叹了?口气|摆摆手|沉默着|无措|微不可察|吓了一跳|愣了?一下|叠起|握紧|松开|揉了揉|伸手|转身|撇嘴|挑眉|抿嘴|咽了口|深吸)/
const SEMANTIC_GLOSS_RE = /^(?:注[:：]?|即|也就是|换句话说|比如|例如|如[:：]?|含|不含|见|约|共|仅|限|第?[0-9一二三四五六七八九十]+|上午|下午|晚上|中午|周一|周二|周三|周四|周五|周六|周日|星期.|可选|必填|略|暂定|原话|译|附|顺带一提|顺便一提|另外|补充[:：]?|其实|不过|虽然|不是|算是|大概|应该|至少|或者|以及|包括|又称|简称|俗称|全称)/
const EMOTICON_RE = /[￣▽△ω･｀´╯╰≧≦ﾟДﾟ∀・｀_´\-_+\^]/

function codeRanges(text) {
  const ranges = []
  for (const m of text.matchAll(/```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]+`/g)) {
    ranges.push([m.index, m.index + m[0].length])
  }
  return ranges
}

function insideRanges(ranges, start, end) {
  return ranges.some(([s, e]) => start >= s && end <= e)
}

export function isSensitiveOrCrisis(text) {
  const s = String(text || '')
  if (!s) return false
  if (SENSITIVE_OR_CRISIS_RE.test(s)) return true
  return ACUTE_ACCIDENT_RE.test(s) && !FICTIONAL_OR_GAME_RE.test(s)
}

export function shouldAllowAction({ kind = 'private', actionRate = 0, queryText = '', rng = Math.random } = {}) {
  if (kind !== 'private') return false
  const rate = Number(actionRate)
  if (!Number.isFinite(rate) || rate <= 0) return false
  if (isSensitiveOrCrisis(queryText)) return false
  const effective = ACTION_CUE_RE.test(String(queryText || '')) ? Math.min(1, rate * 1.4) : Math.min(1, rate)
  return rng() < effective
}

export function buildActionPromptHint(maxChars = ACTION_MAX_CHARS) {
  return [
    '【本轮微动作提示（可选，非强制）】',
    `本轮允许最多点缀 1 处中文全角括号短微动作（如：（稍稍停顿）（轻抚镰刀柄）（忍不住轻笑）（略微低下头）），含括号严格不超过 ${maxChars} 字，禁止换行、禁止描写对方动作、禁止写成小说旁白；觉得不自然也可以不加。`,
  ].join('\n')
}

function findOutermostBrackets(raw, codes) {
  const spans = []
  const maxSpan = 120
  let i = 0
  while (i < raw.length) {
    const ch = raw[i]
    if ((ch !== '（' && ch !== '(') || insideRanges(codes, i, i + 1)) {
      i++
      continue
    }
    const start = i
    const open = ch
    let depth = 1
    let hasNested = false
    let hasNewline = false
    let j = i + 1
    let matchedEnd = -1
    while (j < raw.length && j - start <= maxSpan) {
      const c = raw[j]
      if (c === '\n' || c === '\r') hasNewline = true
      if (c === '（' || c === '(') {
        depth++
        hasNested = true
      } else if (c === '）' || c === ')') {
        depth--
        if (depth === 0) {
          matchedEnd = j + 1
          break
        }
      }
      j++
    }
    if (matchedEnd !== -1) {
      const close = raw[matchedEnd - 1]
      spans.push({
        start,
        end: matchedEnd,
        open,
        close,
        inner: raw.slice(start + 1, matchedEnd - 1),
        hasNested,
        hasNewline,
      })
      i = matchedEnd
    } else {
      i++
    }
  }
  return spans
}

function isStandaloneSlot(raw, start, prevCandidateEnd) {
  if (prevCandidateEnd >= 0 && /^[ \t]*$/.test(raw.slice(prevCandidateEnd, start))) {
    return true
  }
  const before = raw.slice(0, start).replace(/[ \t]+$/, '')
  return !before || /[\n。！？…]$/.test(before)
}

function isStageCandidate(raw, start, inner, open, prevCandidateEnd) {
  const trimmed = String(inner || '').trim()
  if (!trimmed) return false
  if (EMOTICON_RE.test(trimmed)) return false
  if (open === '(' && start > 0 && /[A-Za-z0-9_$]/.test(raw[start - 1])) return false
  if (!/[\u4e00-\u9fff]/.test(trimmed)) return false
  if (SEMANTIC_GLOSS_RE.test(trimmed)) return false
  return STAGE_VERB_RE.test(trimmed) || isStandaloneSlot(raw, start, prevCandidateEnd)
}

/**
 * 出站微动作守卫：
 * - allowAction === false：剥离独立舞台括号动作与星号斜体舞台描写；
 * - allowAction === true：只保留第一处合法全角中文括号微动作（单层无换行，<= maxChars 字），剥离多余、半角或超长动作。
 */
export function sanitizeReplyActions(text, { allowAction = false, maxChars = ACTION_MAX_CHARS } = {}) {
  const raw = String(text || '')
  if (!raw) return raw

  const codes = codeRanges(raw)
  const removals = []
  let keptOne = false
  let prevCandidateEnd = -1

  // 1. 扫描所有最外层括号片段，按句法独立位与动作特征识别舞台描写
  for (const span of findOutermostBrackets(raw, codes)) {
    const { start, end, open, close, inner, hasNested, hasNewline } = span
    if (insideRanges(codes, start, end)) continue
    if (!isStageCandidate(raw, start, inner, open, prevCandidateEnd)) continue

    prevCandidateEnd = end
    const isFullWidth = open === '（' && close === '）'
    const charLen = [...raw.slice(start, end)].length
    if (allowAction && !keptOne && isFullWidth && !hasNested && !hasNewline && charLen <= maxChars) {
      keptOne = true
      continue
    }
    removals.push([start, end])
  }

  // 2. 扫描星号舞台动作 *轻笑一声*（避开 a*b*c 与 Markdown 加粗）
  for (const m of raw.matchAll(/(?<![A-Za-z0-9_*])\*([^*\n]{2,120})\*(?![A-Za-z0-9_*])/g)) {
    const start = m.index
    const end = start + m[0].length
    if (insideRanges(codes, start, end)) continue
    const trimmed = m[1].trim()
    if (!/[\u4e00-\u9fff]/.test(trimmed) || EMOTICON_RE.test(trimmed)) continue
    if (SEMANTIC_GLOSS_RE.test(trimmed)) continue
    if (!STAGE_VERB_RE.test(trimmed) && !isStandaloneSlot(raw, start, -1)) continue
    removals.push([start, end])
  }

  if (!removals.length) return raw

  removals.sort((a, b) => a[0] - b[0])
  let out = ''
  let cursor = 0
  for (const [s, e] of removals) {
    if (s < cursor) continue
    out += raw.slice(cursor, s)
    cursor = e
  }
  out += raw.slice(cursor)

  return out
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/^[ \t]+|[ \t]+$/g, '')
    .replace(/\n{3,}/g, '\n\n')
}
