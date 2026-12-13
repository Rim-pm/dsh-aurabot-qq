// 按需 SSH 反向代理：让服务器仅在必要时临时借道本机代理访问受限站点，用完即停，不污染服务端全局环境。
import { spawn } from 'node:child_process'
import { buildProxySshArgs, loadDeployConfig, parseProxyArgs } from './lib/deploy.mjs'

function printHelp() {
  console.log(`用法：
  npm run server:proxy                                  打开交互式反向代理隧道（Ctrl+C 关闭即断）
  npm run server:proxy -- <远端命令...>                 一次性带代理执行单条远端命令（结束即断）
  npm run server:proxy -- --dry-run [远端命令...]       只打印将执行的 ssh 参数，不建连

选项：
  --host <sshHost>        覆盖目标 SSH 主机别名（默认取 .local/rimbot.json）
  --local-port <port>     本机本地代理端口（默认 7890）
  --remote-port <port>    远端仅绑 127.0.0.1 的临时映射端口（默认 17890）
  --dry-run               演练模式，仅输出 ssh 命令
  -h, --help              显示本帮助

安全边界：
  1. 远端仅绑定 127.0.0.1:<remotePort>，严禁暴露给公网。
  2. 仅对当前命令注入临时环境变量，绝不写入服务器全局或 systemd 配置。`)
}

function main() {
  const opts = parseProxyArgs(process.argv.slice(2))
  if (opts.help) {
    printHelp()
    return
  }

  const config = loadDeployConfig({
    overrides: {
      sshHost: opts.host || undefined,
      proxy: {
        localPort: opts.localPort,
        remotePort: opts.remotePort
      }
    }
  })

  if (!config.sshHost) {
    throw new Error('未配置 deploy.sshHost：请在 .local/rimbot.json 中设置 deploy.sshHost，或传入 --host / 环境变量 RIMBOT_DEPLOY_HOST')
  }

  const sshArgs = buildProxySshArgs({
    sshHost: config.sshHost,
    localPort: config.proxy.localPort,
    remotePort: config.proxy.remotePort,
    remoteCmd: opts.remoteCmd
  })

  if (opts.dryRun) {
    console.log('[server:proxy] [dry-run] 将执行：')
    console.log(`  ssh ${sshArgs.join(' ')}`)
    return
  }

  if (opts.remoteCmd.length === 0) {
    const rPort = config.proxy.remotePort
    console.log(`[server:proxy] 已请求建立按需反向代理隧道：远端 127.0.0.1:${rPort} -> 本机 127.0.0.1:${config.proxy.localPort}`)
    console.log('  安全约束：远端仅绑 127.0.0.1，断开即失效，请勿写进服务器全局或 systemd 环境。')
    console.log('  另一 SSH 会话按需临时使用：')
    console.log(`    export HTTP_PROXY=http://127.0.0.1:${rPort} HTTPS_PROXY=http://127.0.0.1:${rPort} NO_PROXY=127.0.0.1,localhost`)
    console.log('  按 Ctrl+C 立即关闭隧道。')
  }

  const child = spawn('ssh', sshArgs, { stdio: 'inherit' })
  child.on('error', (err) => {
    console.error(`[server:proxy] 启动 ssh 失败：${err.message}`)
    process.exitCode = 1
  })
  child.on('exit', (code, signal) => {
    process.exit(code ?? (signal ? 1 : 0))
  })
}

try {
  main()
} catch (err) {
  console.error(`[server:proxy] ${err.message}`)
  process.exit(1)
}
