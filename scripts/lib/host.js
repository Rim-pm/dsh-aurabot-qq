// 本地启动地址：优先环境变量，其次 .local/rimbot.json，最后回环地址。
// 放 .local/（已 gitignore）是为了不把本机 Tailscale 地址提交进仓库。
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const CONFIG = fileURLToPath(new URL('../../.local/rimbot.json', import.meta.url))

export function resolveHost() {
  if (process.env.RIMBOT_HOST) return process.env.RIMBOT_HOST
  try {
    const info = JSON.parse(readFileSync(CONFIG, 'utf8'))
    if (typeof info?.host === 'string' && info.host) return info.host
  } catch { /* 没有本地配置就用默认回环地址 */ }
  return '127.0.0.1'
}

export function hasHostArg(args) {
  return args.some((arg) => arg === '--host' || arg.startsWith('--host='))
}
