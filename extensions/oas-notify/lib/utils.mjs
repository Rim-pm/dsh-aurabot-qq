import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { MAX_TEXT } from './constants.mjs'

export function paramList(value) {
  if (Array.isArray(value)) return value.map((x) => clean(x, 80)).filter(Boolean)
  if (typeof value === 'string') return value.split(/[\n,，;；]+/).map((x) => x.trim()).filter(Boolean)
  return []
}

/** 审计里不存脚本完整路径、token 之类；只留 App 能看懂的参数摘要。 */
export function sanitizeParams(p = {}) {
  const out = {}
  if (Array.isArray(p.instances)) out.instances = p.instances.map((x) => clean(x, 80)).filter(Boolean)
  if (p.task) out.task = clean(p.task, 120)
  if (typeof p.dryRun === 'boolean') out.dryRun = p.dryRun
  if (typeof p.apply === 'boolean') out.apply = p.apply
  if (typeof p.noMumu === 'boolean') out.noMumu = p.noMumu
  if (p.script) out.script = clean(p.script, 300).split(/[\\/]/).pop()
  if (Array.isArray(p.args)) out.args = p.args.length
  if (Array.isArray(p.pairs)) out.pairs = p.pairs.length
  return out
}

export function clipText(text) {
  return String(text || '')
    .replace(/(token|password|secret|api[_-]?key)\s*[:=]\s*\S+/gi, '$1=***')
    .slice(0, 2000)
}

export function clean(value, max = MAX_TEXT) {
  return String(value == null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, max)
}

export function num(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

export function loadJson(file, fallback) {
  try {
    const v = JSON.parse(readFileSync(file, 'utf8'))
    return v && typeof v === 'object' ? v : fallback
  } catch (error) {
    return fallback
  }
}

export function writeTextAtomic(file, text) {
  const tmp = `${file}.tmp`
  try {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(tmp, String(text ?? ''))
    renameSync(tmp, file)
    return true
  } catch {
    try { rmSync(tmp, { force: true }) } catch {}
    return false
  }
}

export function saveJsonAtomic(file, data) {
  return writeTextAtomic(file, JSON.stringify(data, null, 2))
}

export function saveJson(file, data) {
  return saveJsonAtomic(file, data)
}

export function appendJsonl(file, row) {
  try { appendFileSync(file, JSON.stringify(row) + '\n') } catch (error) {}
}

export function readJsonl(file, { includeFalsy = false } = {}) {
  try {
    if (!existsSync(file)) return []
    const rows = []
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      if (!line.trim()) continue
      try {
        const row = JSON.parse(line)
        if (row || includeFalsy) rows.push(row)
      } catch (error) {}
    }
    return rows
  } catch (error) {
    return []
  }
}

const pad2 = (n) => String(n).padStart(2, '0')
export function dayKey(ms = Date.now()) {
  const d = new Date(ms)
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}

export function parseHM(value) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(value || '').trim())
  if (!m) return null
  const v = Number(m[1]) * 60 + Number(m[2])
  return v >= 0 && v < 1440 ? v : null
}

export function withTimeout(promise, ms) {
  let timer
  const timeout = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(new Error('timeout')), ms)
    if (timer && typeof timer.unref === 'function') timer.unref()
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)))
}

export function seqOfRow(row, index = 0) {
  const direct = num(row?.seq, 0)
  if (direct > 0) return Math.floor(direct)
  const m = /(\d+)\s*$/.exec(String(row?.id || ''))
  return m ? Number(m[1]) : index + 1
}
