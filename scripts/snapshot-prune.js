// 手动清理旧的一次性快照：只动 aurabot-snapshot-*.zip，latest.json 指向被删的会一并清掉。
// 快照默认不自动清理，避免把还没比对完的基线删掉；需要腾空间时再跑这个脚本。

import { readFileSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { listSnapshots, snapshotDir } from '../src/core/backup.js'

export function pruneSnapshots(keep = 20, dir = snapshotDir()) {
  const list = listSnapshots(dir)
  const dropped = list.slice(Math.max(1, keep))
  for (const item of dropped) rmSync(item.file, { force: true })
  try {
    const latest = JSON.parse(readFileSync(join(dir, 'latest.json'), 'utf8'))
    if (dropped.some((item) => item.file === latest.file)) rmSync(join(dir, 'latest.json'), { force: true })
  } catch { /* 没有指针就不用管 */ }
  return { kept: list.length - dropped.length, dropped: dropped.map((item) => item.name) }
}

function main() {
  const args = process.argv.slice(2)
  let keep = 20
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--keep') keep = Math.max(1, Math.round(Number(args[++i]) || 20))
    else throw new Error(`不认识的参数：${args[i]}`)
  }
  const result = pruneSnapshots(keep)
  console.log(`保留 ${result.kept} 份快照，删掉 ${result.dropped.length} 份。`)
  for (const name of result.dropped) console.log(`  删除 ${name}`)
}

// 只有被当作脚本直接执行时才真的删；测试 import 它只拿 pruneSnapshots。
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try { main() } catch (error) { console.error(error.message); process.exitCode = 1 }
}
