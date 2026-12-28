// 部署与按需 SSH 反向代理的共享纯函数，无顶层副作用以便离线单测。
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const DEFAULT_CONFIG_PATH = fileURLToPath(new URL('../../.local/rimbot.json', import.meta.url))

const VALID_DEPLOY_MODES = new Set(['systemd', 'container-stack'])

export const DEFAULT_DEPLOY_CONFIG = Object.freeze({
  sshHost: '',
  mode: 'systemd',
  appDir: '/opt/rimbot/app',
  service: 'rimbot-dsh.service',
  branch: 'main',
  remoteRef: 'refs/remotes/deploy/main',
  healthTimeoutSec: 25,
  tunnelLocalPort: 23080,
  remotePort: 3080,
  proxy: Object.freeze({
    localPort: 7890,
    remotePort: 17890
  })
})

function assertPort(value, name) {
  const num = Number(value)
  if (!Number.isInteger(num) || num < 1 || num > 65535) {
    throw new Error(`${name} 必须是 1..65535 的整数，当前为：${value}`)
  }
  return num
}

function assertPositiveInt(value, name) {
  const num = Number(value)
  if (!Number.isInteger(num) || num < 1) {
    throw new Error(`${name} 必须是正整数，当前为：${value}`)
  }
  return num
}

function readLocalDeploySection(configPath) {
  try {
    const raw = JSON.parse(readFileSync(configPath, 'utf8'))
    return raw && typeof raw === 'object' && raw.deploy && typeof raw.deploy === 'object'
      ? raw.deploy
      : {}
  } catch {
    // 本地配置不存在或尚未创建时静默回退默认值
    return {}
  }
}

function pickDefined(obj) {
  const out = {}
  if (!obj || typeof obj !== 'object') return out
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) out[k] = v
  }
  return out
}

/**
 * 合并部署配置，优先级：overrides > 环境变量 > .local/rimbot.json > 默认值。
 */
export function loadDeployConfig({ configPath = DEFAULT_CONFIG_PATH, env = process.env, overrides = {} } = {}) {
  const fileCfg = readLocalDeploySection(configPath)
  const fileProxy = pickDefined(fileCfg.proxy)

  const envCfg = {}
  if (env.RIMBOT_DEPLOY_HOST) envCfg.sshHost = env.RIMBOT_DEPLOY_HOST
  if (env.RIMBOT_DEPLOY_MODE) envCfg.mode = env.RIMBOT_DEPLOY_MODE
  if (env.RIMBOT_DEPLOY_DIR) envCfg.appDir = env.RIMBOT_DEPLOY_DIR
  if (env.RIMBOT_DEPLOY_SERVICE) envCfg.service = env.RIMBOT_DEPLOY_SERVICE
  if (env.RIMBOT_DEPLOY_BRANCH) envCfg.branch = env.RIMBOT_DEPLOY_BRANCH
  if (env.RIMBOT_DEPLOY_REMOTE_REF) envCfg.remoteRef = env.RIMBOT_DEPLOY_REMOTE_REF

  const envProxy = {}
  if (env.RIMBOT_PROXY_LOCAL_PORT !== undefined && env.RIMBOT_PROXY_LOCAL_PORT !== '') {
    envProxy.localPort = Number(env.RIMBOT_PROXY_LOCAL_PORT)
  }
  if (env.RIMBOT_PROXY_REMOTE_PORT !== undefined && env.RIMBOT_PROXY_REMOTE_PORT !== '') {
    envProxy.remotePort = Number(env.RIMBOT_PROXY_REMOTE_PORT)
  }

  const cleanOverrides = pickDefined(overrides)
  const overrideProxy = pickDefined(cleanOverrides.proxy)

  const merged = {
    ...DEFAULT_DEPLOY_CONFIG,
    ...pickDefined(fileCfg),
    ...envCfg,
    ...cleanOverrides,
    proxy: {
      ...DEFAULT_DEPLOY_CONFIG.proxy,
      ...fileProxy,
      ...envProxy,
      ...overrideProxy
    }
  }

  merged.sshHost = String(merged.sshHost || '').trim()
  merged.mode = String(merged.mode || 'systemd').trim().toLowerCase()
  merged.appDir = String(merged.appDir || '').trim()
  merged.service = String(merged.service || '').trim()
  merged.branch = String(merged.branch || '').trim()
  merged.remoteRef = String(merged.remoteRef || '').trim()

  if (!VALID_DEPLOY_MODES.has(merged.mode)) {
    throw new Error(`deploy.mode 仅支持 systemd 或 container-stack，当前为：${merged.mode}`)
  }

  if (!merged.appDir.startsWith('/')) {
    throw new Error(`appDir 必须是绝对 POSIX 路径（以 / 开头），当前为：${merged.appDir}`)
  }
  if (!merged.remoteRef.startsWith('refs/')) {
    throw new Error(`remoteRef 必须以 refs/ 开头，当前为：${merged.remoteRef}`)
  }
  if (!merged.service) {
    throw new Error('service 不能为空')
  }
  if (!merged.branch) {
    throw new Error('branch 不能为空')
  }

  merged.healthTimeoutSec = assertPositiveInt(merged.healthTimeoutSec, 'healthTimeoutSec')
  merged.tunnelLocalPort = assertPort(merged.tunnelLocalPort, 'tunnelLocalPort')
  merged.remotePort = assertPort(merged.remotePort, 'remotePort')
  merged.proxy.localPort = assertPort(merged.proxy.localPort, 'proxy.localPort')
  merged.proxy.remotePort = assertPort(merged.proxy.remotePort, 'proxy.remotePort')

  return merged
}

function readArgValue(argv, index, flag) {
  const next = argv[index + 1]
  if (next === undefined || next.startsWith('-')) {
    throw new Error(`参数 ${flag} 缺少取值`)
  }
  return next
}

/**
 * 解析 deploy CLI 参数。
 */
export function parseDeployArgs(argv = []) {
  const opts = {
    dryRun: false,
    rollback: false,
    status: false,
    ref: '',
    host: '',
    allowUnpushed: false,
    allowBranch: false,
    skipLint: false,
    restart: true,
    legacySystemd: false,
    help: false
  }

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '-h' || arg === '--help') {
      opts.help = true
    } else if (arg === '--dry-run') {
      opts.dryRun = true
    } else if (arg === '--rollback') {
      opts.rollback = true
    } else if (arg === '--status') {
      opts.status = true
    } else if (arg === '--allow-unpushed') {
      opts.allowUnpushed = true
    } else if (arg === '--allow-branch') {
      opts.allowBranch = true
    } else if (arg === '--skip-lint') {
      opts.skipLint = true
    } else if (arg === '--no-restart') {
      opts.restart = false
    } else if (arg === '--legacy-systemd') {
      opts.legacySystemd = true
    } else if (arg === '--ref') {
      opts.ref = readArgValue(argv, i, '--ref')
      i++
    } else if (arg.startsWith('--ref=')) {
      opts.ref = arg.slice('--ref='.length)
      if (!opts.ref) throw new Error('参数 --ref= 缺少取值')
    } else if (arg === '--host') {
      opts.host = readArgValue(argv, i, '--host')
      i++
    } else if (arg.startsWith('--host=')) {
      opts.host = arg.slice('--host='.length)
      if (!opts.host) throw new Error('参数 --host= 缺少取值')
    } else {
      throw new Error(`未知参数：${arg}（可用 --help 查看帮助）`)
    }
  }

  return opts
}

/**
 * 解析 server-proxy CLI 参数；遇到 `--` 或第一个非 `-` 参数时把剩余部分原样交给远端。
 */
export function parseProxyArgs(argv = []) {
  const opts = {
    host: '',
    localPort: undefined,
    remotePort: undefined,
    dryRun: false,
    help: false,
    remoteCmd: []
  }

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--') {
      opts.remoteCmd = argv.slice(i + 1)
      break
    }
    if (!arg.startsWith('-')) {
      opts.remoteCmd = argv.slice(i)
      break
    }
    if (arg === '-h' || arg === '--help') {
      opts.help = true
    } else if (arg === '--dry-run') {
      opts.dryRun = true
    } else if (arg === '--host') {
      opts.host = readArgValue(argv, i, '--host')
      i++
    } else if (arg.startsWith('--host=')) {
      opts.host = arg.slice('--host='.length)
      if (!opts.host) throw new Error('参数 --host= 缺少取值')
    } else if (arg === '--local-port') {
      opts.localPort = Number(readArgValue(argv, i, '--local-port'))
      i++
    } else if (arg.startsWith('--local-port=')) {
      const val = arg.slice('--local-port='.length)
      if (!val) throw new Error('参数 --local-port= 缺少取值')
      opts.localPort = Number(val)
    } else if (arg === '--remote-port') {
      opts.remotePort = Number(readArgValue(argv, i, '--remote-port'))
      i++
    } else if (arg.startsWith('--remote-port=')) {
      const val = arg.slice('--remote-port='.length)
      if (!val) throw new Error('参数 --remote-port= 缺少取值')
      opts.remotePort = Number(val)
    } else {
      throw new Error(`未知参数：${arg}（远端命令请放在 -- 之后，或直接跟在选项后面）`)
    }
  }

  return opts
}

/**
 * POSIX 单引号安全转义，避免 Windows/OpenSSH 嵌套引号撕裂。
 */
export function shQuote(str) {
  return `'${String(str).replace(/'/g, "'\\''")}'`
}

/**
 * 构造 git push 使用的 SSH URL。
 */
export function buildGitPushUrl(sshHost, appDir) {
  if (!sshHost) throw new Error('sshHost 不能为空')
  const raw = String(appDir || '').trim()
  const withLead = raw.startsWith('/') ? raw : `/${raw}`
  const normalized = withLead.length > 1 ? withLead.replace(/\/+$/, '') : withLead
  return `ssh://${sshHost}${normalized}`
}

/**
 * 生成远端部署/回滚脚本，经 `ssh <host> bash -s` 标准输入执行。
 */
export function buildRemoteDeployScript({
  appDir,
  service,
  targetRef,
  branch = 'main',
  isRollback = false,
  restart = true,
  healthTimeoutSec = 25
}) {
  const effectiveRef = isRollback && !targetRef ? 'refs/deploy/prev' : targetRef
  if (!effectiveRef) throw new Error('缺少 targetRef')

  const lines = [
    'set -euo pipefail',
    'export PATH="/usr/local/bin:$HOME/.local/bin:$PATH"',
    'export XDG_RUNTIME_DIR="/run/user/$(id -u)"',
    'export DBUS_SESSION_BUS_ADDRESS="unix:path=${XDG_RUNTIME_DIR}/bus"',
    `APP_DIR=${shQuote(appDir)}`,
    `SERVICE=${shQuote(service)}`,
    `TARGET_REF=${shQuote(effectiveRef)}`,
    `BRANCH=${shQuote(branch)}`,
    `TIMEOUT_SEC=${Number(healthTimeoutSec)}`,
    '',
    'cd "$APP_DIR"',
    "DIRTY_LIST=$(git status --porcelain -- . ':(exclude)cordis.patch.yml')",
    'if [ -n "$DIRTY_LIST" ]; then',
    '  echo "DEPLOY_ERROR=生产目录存在未提交改动，已中止部署以防覆盖：" >&2',
    '  printf "%s\\n" "$DIRTY_LIST" >&2',
    '  exit 1',
    'fi',
    'git checkout -- cordis.patch.yml 2>/dev/null || true',
    '',
    'OLD_SHA=$(git rev-parse HEAD)',
    'if ! NEW_SHA=$(git rev-parse --verify "${TARGET_REF}^{commit}" 2>/dev/null); then',
    isRollback
      ? '  echo "DEPLOY_ERROR=未找到可回滚的引用 ${TARGET_REF}（请确认此前至少部署过一次或通过 --ref 指定提交）" >&2'
      : '  echo "DEPLOY_ERROR=远端未找到目标提交引用 ${TARGET_REF}" >&2',
    '  exit 1',
    'fi',
    '',
    'PREV_SHA="$OLD_SHA"',
    'if [ "$OLD_SHA" != "$NEW_SHA" ]; then',
    '  git update-ref refs/deploy/prev "$OLD_SHA"',
    'fi',
    '',
    'git checkout -B "$BRANCH" "$NEW_SHA" --quiet',
    'npm run sync-ext',
    'npm run sync-ext:check',
    '',
    'echo "DEPLOY_OLD_SHA=$OLD_SHA"',
    'echo "DEPLOY_NEW_SHA=$NEW_SHA"',
    'echo "DEPLOY_PREV_SHA=$PREV_SHA"'
  ]

  if (restart) {
    lines.push(
      '',
      'BEFORE_TS=$(date "+%Y-%m-%d %H:%M:%S")',
      'systemctl --user restart "$SERVICE"',
      '',
      'SERVICE_STATUS=""',
      'WEB_URL=""',
      'i=0',
      'while [ "$i" -lt "$TIMEOUT_SEC" ]; do',
      '  SERVICE_STATUS=$(systemctl --user is-active "$SERVICE" || true)',
      '  if [ "$SERVICE_STATUS" = "failed" ]; then',
      '    echo "DEPLOY_ERROR=服务启动失败，最近日志：" >&2',
      '    journalctl --user -u "$SERVICE" -n 30 --no-pager >&2 || true',
      '    exit 1',
      '  fi',
      '  WEB_URL=$(journalctl --user -u "$SERVICE" --since "$BEFORE_TS" --no-pager | grep -oE "http://127\\.0\\.0\\.1:[0-9]+/\\?token=[^[:space:]]+" | tail -n 1 || true)',
      '  if [ "$SERVICE_STATUS" = "active" ] && [ -n "$WEB_URL" ]; then',
      '    break',
      '  fi',
      '  sleep 1',
      '  i=$((i + 1))',
      'done',
      '',
      'if [ "$SERVICE_STATUS" != "active" ]; then',
      '  echo "DEPLOY_ERROR=等待服务 active 超时（当前：$SERVICE_STATUS）" >&2',
      '  journalctl --user -u "$SERVICE" -n 30 --no-pager >&2 || true',
      '  exit 1',
      'fi',
      '',
      'LOG_FILE="$HOME/.dsh/plugins-data/aurabot/logs/aurabot-$(date +%F).log"',
      'GATEWAY_LINE=""',
      'if [ -f "$LOG_FILE" ]; then',
      '  GATEWAY_LINE=$(tail -n 120 "$LOG_FILE" | grep -F "QQ 网关：connected" | tail -n 1 || true)',
      'fi',
      '',
      'echo "DEPLOY_SERVICE_STATUS=$SERVICE_STATUS"',
      'echo "DEPLOY_WEB_URL=$WEB_URL"',
      'echo "DEPLOY_GATEWAY_LINE=$GATEWAY_LINE"'
    )
  } else {
    lines.push(
      'echo "DEPLOY_SERVICE_STATUS=skipped"',
      'echo "DEPLOY_WEB_URL="',
      'echo "DEPLOY_GATEWAY_LINE="'
    )
  }

  return lines.join('\n') + '\n'
}

/**
 * 生成只读状态检查脚本，用于 `npm run deploy -- --status`。
 */
export function buildRemoteStatusScript({ appDir, service }) {
  return [
    'set -euo pipefail',
    'export PATH="/usr/local/bin:$HOME/.local/bin:$PATH"',
    'export XDG_RUNTIME_DIR="/run/user/$(id -u)"',
    'export DBUS_SESSION_BUS_ADDRESS="unix:path=${XDG_RUNTIME_DIR}/bus"',
    `APP_DIR=${shQuote(appDir)}`,
    `SERVICE=${shQuote(service)}`,
    '',
    'cd "$APP_DIR"',
    'HEAD_SHA=$(git rev-parse --short HEAD)',
    'HEAD_SUBJECT=$(git log -1 --pretty=%s)',
    'PREV_SHA=$(git rev-parse --short refs/deploy/prev 2>/dev/null || true)',
    "DIRTY_COUNT=$(git status --porcelain -- . ':(exclude)cordis.patch.yml' | wc -l | tr -d \" \")",
    'SYNC_STATUS="ok"',
    'if ! npm run sync-ext:check >/dev/null 2>&1; then',
    '  SYNC_STATUS="drift"',
    'fi',
    'SERVICE_STATUS=$(systemctl --user is-active "$SERVICE" || true)',
    'WEB_URL=$(journalctl --user -u "$SERVICE" -n 30 --no-pager | grep -oE "http://127\\.0\\.0\\.1:[0-9]+/\\?token=[^[:space:]]+" | tail -n 1 || true)',
    '',
    'echo "STATUS_HEAD_SHA=$HEAD_SHA"',
    'echo "STATUS_HEAD_SUBJECT=$HEAD_SUBJECT"',
    'echo "STATUS_PREV_SHA=$PREV_SHA"',
    'echo "STATUS_DIRTY_COUNT=$DIRTY_COUNT"',
    'echo "STATUS_SYNC=$SYNC_STATUS"',
    'echo "STATUS_SERVICE=$SERVICE_STATUS"',
    'echo "STATUS_WEB_URL=$WEB_URL"',
    ''
  ].join('\n')
}

/**
 * 解析远端输出中的 `KEY=VALUE` 标记行。
 */
export function parseMarkerOutput(stdout) {
  const result = {}
  for (const rawLine of String(stdout || '').split(/\r?\n/)) {
    const idx = rawLine.indexOf('=')
    if (idx <= 0) continue
    const key = rawLine.slice(0, idx).trim()
    if (!/^[A-Z0-9_]+$/.test(key)) continue
    result[key] = rawLine.slice(idx + 1).trim()
  }
  return result
}

/**
 * 把远端回环面板地址（如 127.0.0.1:3080）改写为本地聚合 SSH 隧道端口（如 127.0.0.1:23080）。
 */
export function rewriteTunnelUrl(webUrl, { remotePort = 3080, tunnelLocalPort = 23080 } = {}) {
  if (!webUrl) return ''
  try {
    const parsed = new URL(webUrl)
    const isLoopback = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost'
    if (isLoopback && Number(parsed.port || 80) === Number(remotePort)) {
      parsed.port = String(tunnelLocalPort)
      return parsed.toString()
    }
    return webUrl
  } catch {
    return webUrl
  }
}

/**
 * 构造 `ssh` 反向代理参数：强制远端只绑 127.0.0.1，且只对单条命令注入代理环境变量。
 */
export function buildProxySshArgs({ sshHost, localPort, remotePort, remoteCmd = [] }) {
  if (!sshHost) throw new Error('sshHost 不能为空')
  const lPort = assertPort(localPort, 'localPort')
  const rPort = assertPort(remotePort, 'remotePort')

  const base = [
    '-o', 'ExitOnForwardFailure=yes',
    '-R', `127.0.0.1:${rPort}:127.0.0.1:${lPort}`
  ]

  if (!remoteCmd || remoteCmd.length === 0) {
    return [
      ...base,
      '-N',
      '-o', 'ServerAliveInterval=30',
      sshHost
    ]
  }

  const proxyUrl = `http://127.0.0.1:${rPort}`
  const envPrefix = [
    'env',
    `HTTP_PROXY=${proxyUrl}`,
    `HTTPS_PROXY=${proxyUrl}`,
    `ALL_PROXY=${proxyUrl}`,
    `http_proxy=${proxyUrl}`,
    `https_proxy=${proxyUrl}`,
    `all_proxy=${proxyUrl}`,
    'NO_PROXY=127.0.0.1,localhost',
    'no_proxy=127.0.0.1,localhost'
  ].map(shQuote).join(' ')

  let cmdPart
  if (remoteCmd.length === 1 && /[\s|&;<>()$`\\"']/.test(remoteCmd[0])) {
    cmdPart = `bash -lc ${shQuote(remoteCmd[0])}`
  } else {
    cmdPart = remoteCmd.map(shQuote).join(' ')
  }

  return [
    ...base,
    sshHost,
    `${envPrefix} ${cmdPart}`
  ]
}
