// 只读比对一次性快照和当前数据目录：删了哪些、改了哪些、新增了哪些。
//
// 默认用 latest.json 指向的最新快照；也接受一个 zip 路径。比对不会改任何文件，
// 需要人工核对时用 --extract <目录> 把变化/缺失的文件解出来。

import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { diffBackup, extractBackup, latestSnapshotPath, listSnapshots } from '../src/core/backup.js'

const MAX_LINES = 50

function formatBytes(bytes) {
  if (bytes < 1024) return bytes + ' B'
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB'
  if (bytes < 1024 * 1024 * 1024) return (bytes / 1024 / 1024).toFixed(1) + ' MB'
  return (bytes / 1024 / 1024 / 1024).toFixed(2) + ' GB'
}

function printList(label, items, detail) {
  for (const item of items.slice(0, MAX_LINES)) console.log(`  [${label}] ${item.rel}${detail ? ' ' + detail(item) : ''}`)
  if (items.length > MAX_LINES) console.log(`  ... 还有 ${items.length - MAX_LINES} 个，用 --json 看全部`)
}

export function printReport(report) {
  console.log(`快照：${report.file}`)
  console.log(`创建：${report.manifest.createdAt || '-'}  版本：${report.manifest.version || '-'}  文件：${report.manifest.files}  大小：${formatBytes(report.manifest.bytes || 0)}`)
  console.log(`当前：${report.root}`)
  console.log(`变化：删除 ${report.counts.deleted} / 修改 ${report.counts.modified} / 新增 ${report.counts.added} / 未变 ${report.counts.same}`)
  if (report.manifest.configOnly) console.log('注意：这是仅配置快照，媒体目录本来就不在包里。')
  for (const item of report.memoryErrors) console.log(`  [记忆库] ${item.prefix} 读不了：${item.message}`)
  printList('删除', report.deleted, (item) => `(${formatBytes(item.size)})`)
  printList('修改', report.modified, (item) => item.reason ? `(${item.reason})` : `(${formatBytes(item.before)} -> ${formatBytes(item.after)})`)
  printList('新增', report.added, (item) => `(${formatBytes(item.size)})`)
}

function parseArgs(argv) {
  const options = { json: false, list: false, failOnChange: false, extract: '', file: '' }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--json') options.json = true
    else if (arg === '--list') options.list = true
    else if (arg === '--fail-on-change') options.failOnChange = true
    else if (arg === '--extract') options.extract = argv[++i] || ''
    else if (arg.startsWith('--extract=')) options.extract = arg.slice('--extract='.length)
    else if (arg.startsWith('-')) throw new Error(`不认识的参数：${arg}`)
    else options.file = arg
  }
  return options
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.list) {
    const list = listSnapshots()
    if (!list.length) return console.log('还没有一次性快照。')
    for (const item of list) console.log(`${new Date(item.at).toISOString()}  ${formatBytes(item.bytes)}  ${item.file}`)
    return
  }
  const file = options.file || latestSnapshotPath()
  if (!file) throw new Error('没有找到快照；先用 npm run snapshot:start 启动一次')
  if (!existsSync(file)) throw new Error('快照文件不存在：' + file)
  const report = await diffBackup(file)
  if (options.extract) {
    const rels = [...report.deleted.map((item) => item.rel), ...report.modified.map((item) => item.rel)]
    report.extracted = await extractBackup(file, options.extract, { rels })
    if (!options.json) console.log(`已把 ${report.extracted.files} 个变化/缺失的文件解到：${report.extracted.dir}`)
  }
  if (options.json) console.log(JSON.stringify(report, null, 2))
  else printReport(report)
  if (options.failOnChange && (report.counts.deleted || report.counts.modified)) process.exitCode = 1
}

// 只有被当作脚本直接执行时才跑；测试 import 它只拿 printReport。
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch((error) => {
    console.error(error.message)
    process.exitCode = 1
  })
}
