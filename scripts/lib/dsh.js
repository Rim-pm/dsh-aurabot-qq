import { spawn } from 'node:child_process'

function dshCommand() {
  return process.platform === 'win32' ? 'dsh.cmd' : 'dsh'
}

// Windows 的 .cmd 不能直接 spawn，走 shell；给带空格的参数补引号，避免路径被拆开。
function quoteArg(arg) {
  const text = String(arg)
  if (process.platform === 'win32') return /[\s"&|<>^]/u.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text
  return /[^A-Za-z0-9_./:=@%+-]/u.test(text) ? "'" + text.replace(/'/g, "'\\''") + "'" : text
}

/** 用继承的 stdio 启动 dsh，子进程退出码透传给当前进程。 */
export function spawnDsh(args) {
  const command = [dshCommand(), ...args].map(quoteArg).join(' ')
  const child = spawn(command, { stdio: 'inherit', env: process.env, shell: true, windowsHide: true })
  child.on('error', (error) => {
    console.error(`[dsh] 启动失败：${error.message}`)
    process.exitCode = 1
  })
  child.on('exit', (code, signal) => {
    process.exit(code ?? (signal ? 1 : 0))
  })
}
