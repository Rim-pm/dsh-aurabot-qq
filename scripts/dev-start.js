// 正常启动 dsh web：地址取本地保存值，省得每次手敲 Tailscale IP。
import { resolveHost, hasHostArg } from './lib/host.js'
import { spawnDsh } from './lib/dsh.js'

const rest = process.argv.slice(2)
const args = ['web', ...(hasHostArg(rest) ? [] : ['--host', resolveHost()]), ...rest]
spawnDsh(args)
