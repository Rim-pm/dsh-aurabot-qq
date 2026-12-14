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

// 真实痛苦、紧急危机或严肃追问真实 AI 身份时，强制回归纯文字，不加任何舞台微动作。
const SENSITIVE_OR_CRISIS_RE = /(?:想死|自杀|割腕|跳楼|轻生|活不下去|崩溃了|撑不住了|救命|急救|医院|报警|出车祸|说真的.*(?:AI|人工智能|机器人)|严肃问.*(?:AI|人工智能)|别演了.*(?:AI|程序))/i
const ACTION_CUE_RE = /(?:镰刀|喝茶|茶杯|抽鬼牌|面具|好冷|冷笑话|噗|\[戳了戳你\])/i

// 明显的舞台动作括注特征：仅当括号内容符合动作/神态描写时才当微动作校验，避免误伤技术说明或颜文字。
const STAGE_VERB_RE = /(?:轻笑|笑了一下|笑了笑|点头|偏过?头|歪头|低头|低下头|抬起?头|停顿|顿了?一下|停住|思索|思考|抚摸|轻抚|摩挲|放稳|放下|捧着|端起|看了看|望向|看向|鼓起?腮|移到一旁|理好手牌|收起笑意|听着|注意力|眨了?眨眼|叹了?口气|摆摆手|沉默着|无措|微不可察)/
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
  return SENSITIVE_OR_CRISIS_RE.test(String(text || ''))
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

function isStageActionPhrase(inner) {
  const s = String(inner || '').trim()
  if (!s) return false
  if (EMOTICON_RE.test(s)) return false
  return STAGE_VERB_RE.test(s)
}

/**
 * 出站微动作守卫：
 * - allowAction === false：剥离明显的括号舞台动作与星号斜体舞台描写；
 * - allowAction === true：只保留第一处合法全角中文括号微动作（<= maxChars 字），剥离多余或超长动作。
 */
export function sanitizeReplyActions(text, { allowAction = false, maxChars = ACTION_MAX_CHARS } = {}) {
  const raw = String(text || '')
  if (!raw) return raw

  const codes = codeRanges(raw)
  const removals = []
  let keptOne = false

  // 1. 扫描所有括号片段，识别舞台动作描写
  for (const m of raw.matchAll(/[（(]([^（）()\n]{1,60})[）)]/g)) {
    const start = m.index
    const end = start + m[0].length
    if (insideRanges(codes, start, end)) continue
    const inner = m[1]
    if (!isStageActionPhrase(inner)) continue

    const isFullWidth = m[0].startsWith('（') && m[0].endsWith('）')
    const charLen = [...m[0]].length
    if (allowAction && !keptOne && isFullWidth && charLen <= maxChars) {
      keptOne = true
      continue
    }
    removals.push([start, end])
  }

  // 2. 扫描星号舞台动作 *轻笑一声*（非 Markdown 加粗，且含动作词）
  for (const m of raw.matchAll(/(^|[^*])\*([^*\n]{2,40})\*(?!\*)/g)) {
    const prefixLen = m[1].length
    const start = m.index + prefixLen
    const end = m.index + m[0].length
    if (insideRanges(codes, start, end)) continue
    if (!isStageActionPhrase(m[2])) continue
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
