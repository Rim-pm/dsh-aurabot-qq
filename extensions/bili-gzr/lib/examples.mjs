// 判定例子：主人给的「这种要推 / 这种别推」，内联为扩展自包含实现。

export const EXAMPLES_MAX = 5
export const EXAMPLE_TEXT_MAX = 200
export const EXAMPLE_WHY_MAX = 80

const clip = (s, n) => {
  const t = String(s || '').replace(/\s+/g, ' ').trim()
  return t.length > n ? t.slice(0, n) + '…' : t
}

/** 把面板 / 老配置里的例子收成统一形状：{ text, keep, why }。 */
export function cleanExamples(list) {
  return (Array.isArray(list) ? list : [])
    .map((x) => {
      if (!x || typeof x !== 'object') return null
      const text = clip(x.text ?? x.content ?? '', EXAMPLE_TEXT_MAX)
      if (!text) return null
      return {
        text,
        keep: x.keep !== false,
        why: clip(x.why ?? x.reason ?? '', EXAMPLE_WHY_MAX),
      }
    })
    .filter(Boolean)
    .slice(0, EXAMPLES_MAX)
}

/** 提示词里的几行例子；没有例子就返回空数组，不占提示词。 */
export function exampleLines(list) {
  return cleanExamples(list).map((e) => `- ${e.keep ? '推' : '不推'}：${e.text}${e.why ? ' —— ' + e.why : ''}`)
}
