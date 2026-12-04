// 一次性启动快照：先全量备份到数据目录之外，成功后才启动 dsh web。
//
// 为什么不给 dsh web 加 --snapshot：DSH 的 web app 用 Commander 解析自己的参数，
// 未知参数会直接报错退出；包装脚本还能保证备份发生在 DSH 读配置和插件初始化之前。
// 备份失败时不启动，避免测试在没有保护的情况下跑起来。

import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createSnapshot, snapshotDir } from '../src/core/backup.js'
import { loadConfig } from '../src/core/config.js'
import { workspaceDirOf } from '../src/chat/hub.js'
import { dataDir } from '../src/core/store.js'

function version() {
  try { return JSON.parse(readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8')).version } catch { return '' }
}

function formatBytes(bytes) {
  if (bytes < 1024) return bytes + ' B'
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB'
  if (bytes < 1024 * 1024 * 1024) return (bytes / 1024 / 1024).toFixed(1) + ' MB'
  return (bytes / 1024 / 1024 / 1024).toFixed(2) + ' GB'
}

function dshCommand() {
  return process.platform === 'win32' ? 'dsh.cmd' : 'dsh'
}

// Windows 的 .cmd 不能直接 spawn，走 shell；这里给带空格的参数补引号，避免路径被拆开。
function quoteArg(arg) {
  const text = String(arg)
  if (process.platform === 'win32') return /[\s"&|<>^]/u.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text
  return /[^A-Za-z0-9_./:=@%+-]/u.test(text) ? "'" + text.replace(/'/g, "'\\''") + "'" : text
}

async function main() {
  const args = process.argv.slice(2)
  const rest = args[0] === 'web' ? args.slice(1) : args
  const dshArgs = ['web', ...rest]
  console.log(`[snapshot] 数据目录：${dataDir()}`)
  console.log(`[snapshot] 快照目录：${snapshotDir()}`)
  let last = 0
  const onProgress = ({ done, total }) => {
    if (!total || (done !== total && done - last < 200)) return
    last = done
    process.stdout.write(`\r[snapshot] 打包 ${done}/${total}`)
  }
  let result
  try {
    result = await createSnapshot({
      version: version(),
      workspaceDir: workspaceDirOf(loadConfig()),
      onProgress,
    })
  } catch (error) {
    if (last) process.stdout.write('\n')
    console.error(`[snapshot] 备份失败，未启动 dsh：${error.message}`)
    process.exitCode = 1
    return
  }
  if (last) process.stdout.write('\n')
  console.log(`[snapshot] 完成：${result.file}`)
  console.log(`[snapshot] ${result.files} 个文件，${formatBytes(result.bytes)}`)
  console.log('[snapshot] 测试结束后比对：npm run snapshot:diff')
  const command = [dshCommand(), ...dshArgs].map(quoteArg).join(' ')
  const child = spawn(command, { stdio: 'inherit', env: process.env, shell: true })
  child.on('error', (error) => {
    console.error(`[snapshot] 启动 dsh 失败：${error.message}`)
    process.exitCode = 1
  })
  child.on('exit', (code, signal) => {
    process.exit(code ?? (signal ? 1 : 0))
  })
}

main().catch((error) => {
  console.error(`[snapshot] 启动前准备失败：${error.message}`)
  process.exitCode = 1
})
