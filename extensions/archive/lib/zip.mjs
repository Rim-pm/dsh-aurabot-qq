// 纯 JS 标准 ZIP 写入器与工作区会话目录名编码。
// 产出格式与宿主 src/core/backup.js 的 stageRestore() 完全兼容，不依赖宿主私有 API。

import { randomUUID } from 'node:crypto'
import { open, rename, rm } from 'node:fs/promises'
import { crc32, deflateRawSync } from 'node:zlib'

export const SCHEMA = 1
export const MANIFEST = 'aurabot-backup.json'
const MAX_ZIP = 0xfffffff0
const MAX_EXPANDED = 4 * 1024 * 1024 * 1024
const MAX_MANIFEST = 8 * 1024 * 1024
const MAX_DIRECTORY = 64 * 1024 * 1024
const DEFLATE_MAX = 64 * 1024 * 1024
export const STORE_EXT = /\.(png|jpe?g|gif|webp|mp3|mp4|m4a|ogg|opus|webm|zip|7z|rar|pth|onnx|safetensors|bin)$/i

/** DSH 存会话的目录名：工作区路径里的分隔符换成 -，其余特殊字符写成 ~十六进制。 */
export function sessionDirName(cwd) {
  const body = [...String(cwd || '').replace(/[\\/]+$/, '')].map((ch) => {
    if (/[\\/:]/.test(ch)) return '-'
    return /[A-Za-z0-9._-]/.test(ch) ? ch : '~' + ch.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')
  }).join('').replace(/-{2,}/g, '-')
  return `--${body}--`
}

function dosTime(raw) {
  const d = raw instanceof Date && Number.isFinite(raw.getTime()) ? raw : new Date()
  const year = Math.max(1980, d.getFullYear())
  return {
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
    date: ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
  }
}

function localHeader(entry) {
  const name = Buffer.from(entry.name)
  const h = Buffer.alloc(30)
  h.writeUInt32LE(0x04034b50, 0)
  h.writeUInt16LE(20, 4)
  h.writeUInt16LE(0x0800, 6) // UTF-8 文件名标记
  h.writeUInt16LE(entry.method, 8)
  h.writeUInt16LE(entry.time, 10)
  h.writeUInt16LE(entry.date, 12)
  h.writeUInt32LE(entry.crc, 14)
  h.writeUInt32LE(entry.packed, 18)
  h.writeUInt32LE(entry.size, 22)
  h.writeUInt16LE(name.length, 26)
  return Buffer.concat([h, name])
}

function centralHeader(entry) {
  const name = Buffer.from(entry.name)
  const h = Buffer.alloc(46)
  h.writeUInt32LE(0x02014b50, 0)
  h.writeUInt16LE(20, 4)
  h.writeUInt16LE(20, 6)
  h.writeUInt16LE(0x0800, 8)
  h.writeUInt16LE(entry.method, 10)
  h.writeUInt16LE(entry.time, 12)
  h.writeUInt16LE(entry.date, 14)
  h.writeUInt32LE(entry.crc, 16)
  h.writeUInt32LE(entry.packed, 20)
  h.writeUInt32LE(entry.size, 24)
  h.writeUInt16LE(name.length, 28)
  h.writeUInt32LE(entry.offset, 42)
  return Buffer.concat([h, name])
}

/**
 * 把一批数据条目打成标准备份 zip，写到 targetPath。
 * 先写临时文件再原子改名，避免导出中途留下半截 zip。
 */
export async function writeBackupZip(targetPath, sources, buildManifest, { onProgress = () => {}, now = new Date() } = {}) {
  const tmpPath = `${targetPath}.tmp-${randomUUID()}`
  const fh = await open(tmpPath, 'wx', 0o600)
  try {
    const entries = []
    let offset = 0
    const put = async (entryName, data, at) => {
      const method = data.length <= DEFLATE_MAX && !STORE_EXT.test(entryName) ? 8 : 0
      const body = method === 8 ? deflateRawSync(data) : data
      const { time, date } = dosTime(at)
      const entry = { name: entryName, method, time, date, crc: crc32(data), packed: body.length, size: data.length, offset }
      const head = localHeader(entry)
      if (offset + head.length + body.length > MAX_ZIP) throw new Error('数据超过 4GB，一个备份放不下')
      await fh.write(head)
      await fh.write(body)
      offset += head.length + body.length
      entries.push(entry)
    }
    let bytes = 0
    let done = 0
    const skipped = []
    for (const source of sources) {
      const data = source.data ?? await source.read?.()
      if (!data) {
        const idx = source.name.indexOf('/')
        skipped.push(idx >= 0 ? source.name.slice(idx + 1) : source.name)
      } else {
        if (bytes + data.length > MAX_EXPANDED) throw new Error('备份展开大小超过限制')
        await put(source.name, data, source.mtime || now)
        bytes += data.length
      }
      onProgress({ done: ++done, total: sources.length })
      await new Promise((r) => setImmediate(r))
    }
    const manifest = buildManifest({ files: entries.length, bytes, skipped })
    const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2))
    if (manifestBytes.length > MAX_MANIFEST || bytes + manifestBytes.length > MAX_EXPANDED) throw new Error('备份清单或展开大小超过限制')
    await put(MANIFEST, manifestBytes, now)
    if (entries.length > 0xffff) throw new Error('文件太多，一个备份放不下')
    const directorySize = entries.reduce((sum, entry) => sum + 46 + Buffer.byteLength(entry.name), 0)
    if (directorySize > MAX_DIRECTORY || offset + directorySize + 22 > MAX_ZIP) throw new Error('备份目录或文件过大')
    const central = Buffer.concat(entries.map(centralHeader))
    const end = Buffer.alloc(22)
    end.writeUInt32LE(0x06054b50, 0)
    end.writeUInt16LE(entries.length, 8)
    end.writeUInt16LE(entries.length, 10)
    end.writeUInt32LE(central.length, 12)
    end.writeUInt32LE(offset, 16)
    await fh.write(Buffer.concat([central, end]))
    await fh.close()
    await rename(tmpPath, targetPath)
    return { files: entries.length - 1, bytes, skipped }
  } catch (error) {
    await fh.close().catch(() => {})
    await rm(tmpPath, { force: true }).catch(() => {})
    throw error
  }
}
