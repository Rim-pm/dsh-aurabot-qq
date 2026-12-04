// 一次性启动快照：先全量备份到数据目录之外，成功后才启动 dsh web。
//
// 为什么不给 dsh web 加 --snapshot：DSH 的 web app 用 Commander 解析自己的参数，
// 未知参数会直接报错退出；包装脚本还能保证备份发生在 DSH 读配置和插件初始化之前。
// 备份失败时不启动，避免测试在没有保护的情况下跑起来。

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createSnapshot, snapshotDir } from '../src/core/backup.js'
import { loadConfig } from '../src/core/config.js'
import { workspaceDirOf } from '../src/chat/hub.js'
import { dataDir } from '../src/core/store.js'
import { resolveHost, hasHostArg } from './lib/host.js'
import { spawnDsh } from './lib/dsh.js'

function version() {
  try { return JSON.parse(readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8')).version } catch { return '' }
}

function formatBytes(bytes) {
  if (bytes < 1024) return bytes + ' B'
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB'
  if (bytes < 1024 * 1024 * 1024) return (bytes / 1024 / 1024).toFixed(1) + ' MB'
  return (bytes / 1024 / 1024 / 1024).toFixed(2) + ' GB'
}

async function main() {
  const args = process.argv.slice(2)
  const rest = args[0] === 'web' ? args.slice(1) : args
  const dshArgs = ['web', ...(hasHostArg(rest) ? [] : ['--host', resolveHost()]), ...rest]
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
  spawnDsh(dshArgs)
}

main().catch((error) => {
  console.error(`[snapshot] 启动前准备失败：${error.message}`)
  process.exitCode = 1
})
