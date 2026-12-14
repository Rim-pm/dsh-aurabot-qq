import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_DEPLOY_CONFIG,
  loadDeployConfig,
  parseDeployArgs,
  parseProxyArgs,
  shQuote,
  buildGitPushUrl,
  buildRemoteDeployScript,
  buildRemoteStatusScript,
  parseMarkerOutput,
  rewriteTunnelUrl,
  buildProxySshArgs
} from '../scripts/lib/deploy.mjs'

const ROOT = fileURLToPath(new URL('../', import.meta.url))

test('loadDeployConfig：无配置文件时回退默认值并支持三层优先级合并', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rimbot-deploy-cfg-'))
  try {
    const missing = join(dir, 'missing.json')
    const def = loadDeployConfig({ configPath: missing, env: {} })
    assert.equal(def.sshHost, '')
    assert.equal(def.appDir, DEFAULT_DEPLOY_CONFIG.appDir)
    assert.equal(def.proxy.localPort, 7890)
    assert.equal(def.proxy.remotePort, 17890)

    const cfgPath = join(dir, 'rimbot.json')
    writeFileSync(cfgPath, JSON.stringify({
      deploy: {
        sshHost: 'demo-file',
        appDir: '/srv/rimbot/app',
        tunnelLocalPort: 24080,
        proxy: { localPort: 8888, remotePort: 18888 }
      }
    }))

    const fromFile = loadDeployConfig({ configPath: cfgPath, env: {} })
    assert.equal(fromFile.sshHost, 'demo-file')
    assert.equal(fromFile.appDir, '/srv/rimbot/app')
    assert.equal(fromFile.tunnelLocalPort, 24080)
    assert.equal(fromFile.proxy.localPort, 8888)
    assert.equal(fromFile.proxy.remotePort, 18888)

    const fromEnv = loadDeployConfig({
      configPath: cfgPath,
      env: {
        RIMBOT_DEPLOY_HOST: 'demo-env',
        RIMBOT_PROXY_REMOTE_PORT: '19999'
      },
      overrides: {
        proxy: { localPort: undefined }
      }
    })
    assert.equal(fromEnv.sshHost, 'demo-env')
    assert.equal(fromEnv.proxy.localPort, 8888, 'undefined 覆盖项不能抹掉下层配置')
    assert.equal(fromEnv.proxy.remotePort, 19999)

    const fromOverride = loadDeployConfig({
      configPath: cfgPath,
      env: { RIMBOT_DEPLOY_HOST: 'demo-env' },
      overrides: { sshHost: 'demo-cli', proxy: { localPort: 7891 } }
    })
    assert.equal(fromOverride.sshHost, 'demo-cli')
    assert.equal(fromOverride.proxy.localPort, 7891)
    assert.equal(fromOverride.proxy.remotePort, 18888)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('loadDeployConfig：非法端口、相对路径或错误 ref 抛出可读错误', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rimbot-deploy-bad-'))
  const missing = join(dir, 'missing.json')
  try {
    assert.throws(
      () => loadDeployConfig({ configPath: missing, env: {}, overrides: { proxy: { localPort: 70000 } } }),
      /1\.\.65535/
    )
    assert.throws(
      () => loadDeployConfig({ configPath: missing, env: {}, overrides: { appDir: 'relative/path' } }),
      /绝对 POSIX 路径/
    )
    assert.throws(
      () => loadDeployConfig({ configPath: missing, env: {}, overrides: { remoteRef: 'heads/main' } }),
      /refs\//
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('parseDeployArgs：支持全部开关并拒绝未知参数', () => {
  const opts = parseDeployArgs([
    '--dry-run',
    '--rollback',
    '--status',
    '--ref=abc1234',
    '--host', 'demo-box',
    '--allow-unpushed',
    '--allow-branch',
    '--skip-lint',
    '--no-restart'
  ])
  assert.deepEqual(opts, {
    dryRun: true,
    rollback: true,
    status: true,
    ref: 'abc1234',
    host: 'demo-box',
    allowUnpushed: true,
    allowBranch: true,
    skipLint: true,
    restart: false,
    help: false
  })

  assert.throws(() => parseDeployArgs(['--unknown']), /未知参数/)
  assert.throws(() => parseDeployArgs(['--host']), /缺少取值/)
})

test('parseProxyArgs：正确切分代理参数与远端命令参数', () => {
  const tunnelOnly = parseProxyArgs(['--host', 'demo-box', '--local-port=7890'])
  assert.equal(tunnelOnly.host, 'demo-box')
  assert.equal(tunnelOnly.localPort, 7890)
  assert.deepEqual(tunnelOnly.remoteCmd, [])

  const withDashDash = parseProxyArgs([
    '--host', 'demo-box',
    '--remote-port', '17890',
    '--',
    'curl', '-I', '--max-time', '10', 'https://github.com'
  ])
  assert.equal(withDashDash.remotePort, 17890)
  assert.deepEqual(withDashDash.remoteCmd, ['curl', '-I', '--max-time', '10', 'https://github.com'])

  const withoutDashDash = parseProxyArgs([
    '--dry-run',
    'curl', '-I', 'https://api.github.com/zen'
  ])
  assert.equal(withoutDashDash.dryRun, true)
  assert.deepEqual(withoutDashDash.remoteCmd, ['curl', '-I', 'https://api.github.com/zen'])
})

test('buildGitPushUrl 与 rewriteTunnelUrl：格式规范且保留 token 参数', () => {
  assert.equal(buildGitPushUrl('demo-box', '/opt/rimbot/app/'), 'ssh://demo-box/opt/rimbot/app')

  const rewritten = rewriteTunnelUrl('http://127.0.0.1:3080/?token=abc-123_XYZ', {
    remotePort: 3080,
    tunnelLocalPort: 23080
  })
  assert.equal(rewritten, 'http://127.0.0.1:23080/?token=abc-123_XYZ')

  const untouched = rewriteTunnelUrl('http://127.0.0.1:5099/?token=keep', {
    remotePort: 3080,
    tunnelLocalPort: 23080
  })
  assert.equal(untouched, 'http://127.0.0.1:5099/?token=keep')
})

test('buildRemoteDeployScript：包含脏工作区拦截、回滚点、sync-ext、systemd 总线变量及分支选项', () => {
  const forward = buildRemoteDeployScript({
    appDir: '/opt/rimbot/app',
    service: 'rimbot-dsh.service',
    targetRef: 'refs/remotes/deploy/main',
    isRollback: false,
    restart: true,
    healthTimeoutSec: 20
  })
  assert.match(forward, /git status --porcelain -- \. ':\(exclude\)cordis\.patch\.yml'/)
  assert.match(forward, /git checkout -- cordis\.patch\.yml 2>\/dev\/null \|\| true/)
  assert.match(forward, /git update-ref refs\/deploy\/prev "\$OLD_SHA"/)
  assert.match(forward, /npm run sync-ext/)
  assert.match(forward, /npm run sync-ext:check/)
  assert.match(forward, /export XDG_RUNTIME_DIR=/)
  assert.match(forward, /export DBUS_SESSION_BUS_ADDRESS=/)
  assert.match(forward, /systemctl --user restart "\$SERVICE"/)

  const rollbackNoRestart = buildRemoteDeployScript({
    appDir: '/opt/rimbot/app',
    service: 'rimbot-dsh.service',
    targetRef: '',
    isRollback: true,
    restart: false
  })
  assert.match(rollbackNoRestart, /TARGET_REF='refs\/deploy\/prev'/)
  assert.doesNotMatch(rollbackNoRestart, /systemctl --user restart/)
  assert.match(rollbackNoRestart, /DEPLOY_SERVICE_STATUS=skipped/)
})

test('buildRemoteStatusScript 与 parseMarkerOutput：只读检查并解析标记行', () => {
  const statusScript = buildRemoteStatusScript({
    appDir: '/opt/rimbot/app',
    service: 'rimbot-dsh.service'
  })
  assert.match(statusScript, /STATUS_HEAD_SHA=/)
  assert.match(statusScript, /git status --porcelain -- \. ':\(exclude\)cordis\.patch\.yml'/)
  assert.match(statusScript, /npm run sync-ext:check/)
  assert.doesNotMatch(statusScript, /systemctl --user restart/)

  const parsed = parseMarkerOutput([
    'plain log line',
    'STATUS_HEAD_SHA=02e7748',
    'STATUS_SYNC=ok',
    'STATUS_WEB_URL=http://127.0.0.1:3080/?token=tok'
  ].join('\n'))
  assert.deepEqual(parsed, {
    STATUS_HEAD_SHA: '02e7748',
    STATUS_SYNC: 'ok',
    STATUS_WEB_URL: 'http://127.0.0.1:3080/?token=tok'
  })
})

test('buildProxySshArgs：强绑定远端 127.0.0.1 并支持常驻隧道与一次性命令', () => {
  const tunnel = buildProxySshArgs({
    sshHost: 'demo-box',
    localPort: 7890,
    remotePort: 17890
  })
  assert.deepEqual(tunnel, [
    '-o', 'ExitOnForwardFailure=yes',
    '-R', '127.0.0.1:17890:127.0.0.1:7890',
    '-N',
    '-o', 'ServerAliveInterval=30',
    'demo-box'
  ])

  const multiArg = buildProxySshArgs({
    sshHost: 'demo-box',
    localPort: 7890,
    remotePort: 17890,
    remoteCmd: ['curl', '-I', "https://example.com?a='1'"]
  })
  assert.equal(multiArg[0], '-o')
  assert.equal(multiArg[3], '127.0.0.1:17890:127.0.0.1:7890')
  assert.equal(multiArg[4], 'demo-box')
  assert.match(multiArg[5], /'HTTP_PROXY=http:\/\/127\.0\.0\.1:17890'/)
  assert.match(multiArg[5], /'curl' '-I' 'https:\/\/example\.com\?a='\\''1'\\'''/)

  const shellStr = buildProxySshArgs({
    sshHost: 'demo-box',
    localPort: 7890,
    remotePort: 17890,
    remoteCmd: ['curl -s https://api.github.com/zen | head -n 1']
  })
  assert.match(shellStr[5], /bash -lc 'curl -s https:\/\/api\.github\.com\/zen \| head -n 1'/)
  assert.equal(shQuote("a'b"), "'a'\\''b'")
})

test('CLI 冒烟：deploy --help 与 server-proxy --dry-run 正常输出', () => {
  const deployHelp = spawnSync(process.execPath, [join(ROOT, 'scripts', 'deploy.mjs'), '--help'], {
    cwd: ROOT,
    encoding: 'utf8'
  })
  assert.equal(deployHelp.status, 0, deployHelp.stderr)
  assert.match(deployHelp.stdout, /--rollback/)

  const proxyHelp = spawnSync(process.execPath, [join(ROOT, 'scripts', 'server-proxy.mjs'), '--help'], {
    cwd: ROOT,
    encoding: 'utf8'
  })
  assert.equal(proxyHelp.status, 0, proxyHelp.stderr)
  assert.match(proxyHelp.stdout, /127\.0\.0\.1:<remotePort>/)

  const proxyDry = spawnSync(
    process.execPath,
    [
      join(ROOT, 'scripts', 'server-proxy.mjs'),
      '--dry-run',
      '--host', 'demo-box',
      '--local-port', '7890',
      '--remote-port', '17890',
      '--',
      'curl', '-I', 'https://github.com'
    ],
    { cwd: ROOT, encoding: 'utf8' }
  )
  assert.equal(proxyDry.status, 0, proxyDry.stderr)
  assert.match(proxyDry.stdout, /-o ExitOnForwardFailure=yes/)
  assert.match(proxyDry.stdout, /-R 127\.0\.0\.1:17890:127\.0\.0\.1:7890/)
  assert.match(proxyDry.stdout, /'HTTPS_PROXY=http:\/\/127\.0\.0\.1:17890'/)
})
