// 表情缩略图转码与本地缓存：sharp（WebP）优先，ffmpeg（libwebp / PNG）兜底，全部不可用时回退原图。

import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

export const THUMB_WIDTHS = [160, 320, 480]

const webpSupport = new Map()

export async function findSharp({ resourcesPath = process.resourcesPath, importer = (u) => import(u) } = {}) {
  try {
    const m = await importer('sharp')
    if (m) return m.default || m
  } catch {}
  const cands = resourcesPath ? [
    join(resourcesPath, 'app.asar', 'dsh', 'node_modules', 'sharp', 'dist', 'index.mjs'),
    join(resourcesPath, 'dsh', 'node_modules', 'sharp', 'dist', 'index.mjs'),
    join(resourcesPath, 'app', 'node_modules', 'sharp', 'dist', 'index.mjs'),
  ] : []
  for (const file of cands) {
    if (!existsSync(file)) continue
    try {
      const m = await importer(pathToFileURL(file).href)
      if (m) return m.default || m
    } catch {}
  }
  return null
}

export function resolveFfmpeg(api) {
  try {
    const fromMedia = api?.core?.media?.ffmpegPath?.()
    if (fromMedia) return String(fromMedia)
  } catch {}
  try {
    const imgLib = api?.lib?.('core/img.js')
    if (typeof imgLib?.findFfmpeg === 'function') {
      return String(imgLib.findFfmpeg(api?.config?.()?.bili?.ffmpegPath || '') || '')
    }
  } catch {}
  return ''
}

export async function thumbWithSharp(sharp, buf, maxSide) {
  if (typeof sharp !== 'function') return null
  try {
    const out = await sharp(buf, { animated: false })
      .rotate()
      .resize({ width: maxSide, height: maxSide, fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 78 })
      .toBuffer()
    return Buffer.isBuffer(out) && out.length ? out : null
  } catch {
    return null
  }
}

export function ffmpegSupportsWebp(ffmpeg, { spawnImpl = spawn, timeoutMs = 5000 } = {}) {
  if (!ffmpeg) return Promise.resolve(false)
  const cached = webpSupport.get(ffmpeg)
  if (cached) return cached
  const job = new Promise((resolve) => {
    let settled = false
    const finish = (v) => { if (!settled) { settled = true; resolve(v) } }
    let proc
    try {
      proc = spawnImpl(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-encoders'], { windowsHide: true })
    } catch {
      return finish(false)
    }
    const out = []
    const timer = setTimeout(() => { try { proc.kill() } catch {} finish(false) }, timeoutMs)
    proc.stdout?.on('data', (d) => out.push(d))
    proc.stderr?.on('data', () => {})
    proc.on('error', () => { clearTimeout(timer); finish(false) })
    proc.on('close', () => { clearTimeout(timer); finish(Buffer.concat(out).toString().includes('libwebp')) })
  })
  webpSupport.set(ffmpeg, job)
  return job
}

export function thumbWithFfmpeg(buf, maxSide, ffmpeg, { timeoutMs = 30000, codec = 'png', spawnImpl = spawn } = {}) {
  if (!ffmpeg) return Promise.resolve(null)
  const args = codec === 'webp'
    ? ['-c:v', 'libwebp', '-quality', '78', '-f', 'webp']
    : ['-f', 'image2pipe', '-c:v', 'png']
  return new Promise((resolve) => {
    let settled = false
    const finish = (v) => { if (!settled) { settled = true; resolve(v) } }
    let proc
    try {
      proc = spawnImpl(ffmpeg, [
        '-hide_banner', '-loglevel', 'error', '-nostdin',
        '-i', 'pipe:0',
        '-vf', `scale='min(${maxSide},iw)':-2`,
        '-frames:v', '1', ...args, 'pipe:1',
      ], { windowsHide: true })
    } catch {
      return finish(null)
    }
    const out = []
    const timer = setTimeout(() => { try { proc.kill() } catch {} finish(null) }, timeoutMs)
    proc.stdout.on('data', (d) => out.push(d))
    proc.stderr.on('data', () => {})
    proc.stdin.on('error', () => { clearTimeout(timer); try { proc.kill() } catch {} finish(null) })
    proc.on('error', () => { clearTimeout(timer); finish(null) })
    proc.on('close', () => { clearTimeout(timer); const b = Buffer.concat(out); finish(b.length ? b : null) })
    try { proc.stdin.end(buf) } catch { finish(null) }
  })
}

export async function buildStickerThumb(buf, w, { sharp = null, ffmpeg = '', webp = null } = {}) {
  const webpOut = await thumbWithSharp(sharp, buf, w)
  if (webpOut) return { buf: webpOut, type: 'image/webp', ext: 'webp' }
  if (!ffmpeg) return null
  const useWebp = webp === null ? await ffmpegSupportsWebp(ffmpeg) : webp === true
  const out = await thumbWithFfmpeg(buf, w, ffmpeg, { codec: useWebp ? 'webp' : 'png' })
  if (out) return { buf: out, type: useWebp ? 'image/webp' : 'image/png', ext: useWebp ? 'webp' : 'png' }
  if (useWebp) {
    const png = await thumbWithFfmpeg(buf, w, ffmpeg, { codec: 'png' })
    if (png) return { buf: png, type: 'image/png', ext: 'png' }
  }
  return null
}

export function thumbCachePath(thumbDir, md5, w) {
  for (const ext of ['webp', 'png']) {
    const file = join(thumbDir, `${md5}-${w}.${ext}`)
    if (existsSync(file)) return { path: file, type: ext === 'webp' ? 'image/webp' : 'image/png' }
  }
  return null
}

export function createThumbLoader({ thumbDir, getSharp, getFfmpeg, log }) {
  const inflight = new Map()
  return async function loadThumb({ md5, w, readSource, sourceType }) {
    const cached = thumbCachePath(thumbDir, md5, w)
    const sharp = await getSharp()
    const ffmpeg = sharp ? '' : getFfmpeg()
    const canWebp = Boolean(sharp) || (ffmpeg ? await ffmpegSupportsWebp(ffmpeg) : false)
    // 宿主新具备 WebP 能力时，把旧 PNG 缓存升级重生成一次
    if (cached && !(cached.type === 'image/png' && canWebp)) {
      try { return { buf: readFileSync(cached.path), type: cached.type } } catch {}
    }
    const key = `${md5}-${w}`
    if (inflight.has(key)) return inflight.get(key)
    const job = (async () => {
      const src = await readSource()
      if (!src) return null
      const out = await buildStickerThumb(src, w, { sharp, ffmpeg, webp: canWebp })
      if (!out) {
        if (cached) {
          try { return { buf: readFileSync(cached.path), type: cached.type } } catch {}
        }
        return { buf: src, type: sourceType, fallback: true }
      }
      const file = join(thumbDir, `${md5}-${w}.${out.ext}`)
      try {
        mkdirSync(dirname(file), { recursive: true })
        writeFileSync(file, out.buf)
        if (out.ext === 'webp' && cached?.type === 'image/png') unlinkSync(cached.path)
      } catch (error) {
        log?.warn?.('缩略图落盘失败：', error.message)
      }
      return { buf: out.buf, type: out.type }
    })().finally(() => inflight.delete(key))
    inflight.set(key, job)
    return job
  }
}
