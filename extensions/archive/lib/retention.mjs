// GFS（祖父-父-子）快照留存策略：在保住长期时间跨度的同时控制单文件库（如 memory.sqlite）的长期膨胀。

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

/** 计算 YYYY-MM-DD 对应的 ISO 周标识（YYYY-Www），用于按周聚合留存。 */
export function isoWeekKey(dateStr) {
  if (!DATE_RE.test(String(dateStr || ''))) return ''
  const [y, m, d] = dateStr.split('-').map(Number)
  const dt = new Date(Date.UTC(y, m - 1, d))
  const dayNum = dt.getUTCDay() || 7
  dt.setUTCDate(dt.getUTCDate() + 4 - dayNum)
  const yearStart = new Date(Date.UTC(dt.getUTCFullYear(), 0, 1))
  const weekNo = Math.ceil((((dt - yearStart) / 86400_000) + 1) / 7)
  return `${dt.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`
}

/**
 * 规划快照留存：
 * - keepDaily: 保留最近 N 天
 * - keepWeekly: 保留最近 N 个 ISO 周（每周取最新一天）
 * - keepMonthly: 保留最近 N 个自然月（每月取最新一天）
 * 始终保留最新 1 份快照；三个保留数都 <= 0 时视作「全部保留」。
 */
export function planRetention(dates, { keepDaily = 14, keepWeekly = 8, keepMonthly = 12 } = {}) {
  const sorted = [...new Set((Array.isArray(dates) ? dates : []).filter((d) => DATE_RE.test(String(d))))].sort()
  const kd = Math.max(0, Math.floor(Number(keepDaily) || 0))
  const kw = Math.max(0, Math.floor(Number(keepWeekly) || 0))
  const km = Math.max(0, Math.floor(Number(keepMonthly) || 0))

  if (sorted.length <= 1 || (kd === 0 && kw === 0 && km === 0)) {
    return { keep: sorted, drop: [] }
  }

  const kept = new Set()
  kept.add(sorted[sorted.length - 1]) // 最新一份永远不能被策略误删

  if (kd > 0) {
    for (const d of sorted.slice(-kd)) kept.add(d)
  }

  if (kw > 0) {
    const byWeek = new Map()
    for (const d of sorted) {
      const wk = isoWeekKey(d)
      if (wk) byWeek.set(wk, d) // 已按日期升序，后面的自然覆盖成该周最新一天
    }
    const weeks = [...byWeek.entries()].sort((a, b) => a[0].localeCompare(b[0])).slice(-kw)
    for (const [, d] of weeks) kept.add(d)
  }

  if (km > 0) {
    const byMonth = new Map()
    for (const d of sorted) {
      byMonth.set(d.slice(0, 7), d)
    }
    const months = [...byMonth.entries()].sort((a, b) => a[0].localeCompare(b[0])).slice(-km)
    for (const [, d] of months) kept.add(d)
  }

  const keep = sorted.filter((d) => kept.has(d))
  const drop = sorted.filter((d) => !kept.has(d))
  return { keep, drop }
}
