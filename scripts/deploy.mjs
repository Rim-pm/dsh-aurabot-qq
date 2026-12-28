// 单向可控部署脚本：本机检查 -> 推送 GitHub 校验 -> SSH 增量推送 -> 远端切换/同步扩展/重启自检。
import { execFileSync, spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  buildGitPushUrl,
  buildRemoteDeployScript,
  buildRemoteStatusScript,
  loadDeployConfig,
  parseDeployArgs,
  parseMarkerOutput,
  rewriteTunnelUrl
} from './lib/deploy.mjs'

const REPO = fileURLToPath(new URL('../', import.meta.url))

function printHelp() {
  console.log(`注意：本脚本仅适用于历史宿主机 systemd 部署；统一容器栈宿主请改用独立控制面仓。

用法：
  npm run deploy                              发布当前已推送到 origin/main 的提交到远端服务器
  npm run deploy -- --status                  只读查看远端代码版本、扩展同步与服务状态
  npm run deploy -- --dry-run                 演练发前检查与将执行的远端步骤（不推不重启）
  npm run deploy -- --rollback                回滚到上一次部署前记录的 refs/deploy/prev
  npm run deploy -- --rollback --ref <sha>    回滚到远端仓库中已存在的指定提交

选项：
  --host <sshHost>      覆盖目标 SSH 主机别名（默认取 .local/rimbot.json 的 deploy.sshHost）
  --ref <ref>           指定要部署的本地提交或引用（默认 HEAD）
  --allow-branch        允许从非主分支部署（默认要求处于配置的 branch）
  --allow-unpushed      允许部署尚未推送到 origin/<branch> 的提交（仅应急用）
  --skip-lint           跳过本地 npm run lint 检查
  --no-restart          只更新代码与扩展，不重启服务
  --legacy-systemd      忽略 deploy.mode=container-stack 护栏，强制按旧宿主机 systemd 模式执行
  -h, --help            显示本帮助`)
}

function runGit(args, { allowFail = false } = {}) {
  try {
    return execFileSync('git', args, { cwd: REPO, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  } catch (err) {
    if (allowFail) return null
    const msg = (err.stderr || err.message || '').toString().trim()
    throw new Error(`git ${args.join(' ')} 失败：${msg}`)
  }
}

function runRemoteBash(sshHost, script) {
  const res = spawnSync('ssh', [sshHost, 'bash', '-s'], {
    cwd: REPO,
    input: script,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe']
  })
  if (res.error) throw new Error(`调用 ssh 失败：${res.error.message}`)
  if (res.status !== 0) {
    const errText = [res.stderr, res.stdout].filter(Boolean).join('\n').trim()
    throw new Error(errText || `远端脚本执行失败，退出码 ${res.status}`)
  }
  return res.stdout || ''
}

function printWebUrls(rawUrl, config) {
  if (!rawUrl) {
    console.log('  面板地址：暂未从近期日志捕获到 dsh web 登录链接')
    return
  }
  const tunnelUrl = rewriteTunnelUrl(rawUrl, config)
  console.log(`  远端面板：${rawUrl}`)
  if (tunnelUrl !== rawUrl) {
    console.log(`  本地隧道：${tunnelUrl}`)
  }
}

function handleStatus(config) {
  const stdout = runRemoteBash(config.sshHost, buildRemoteStatusScript(config))
  const m = parseMarkerOutput(stdout)
  console.log(`[deploy] 远端状态（${config.sshHost}:${config.appDir}）`)
  console.log(`  当前提交：${m.STATUS_HEAD_SHA || '-'}  ${m.STATUS_HEAD_SUBJECT || ''}`)
  console.log(`  回滚锚点：${m.STATUS_PREV_SHA || '（暂无 refs/deploy/prev）'}`)
  console.log(`  工作区脏：${m.STATUS_DIRTY_COUNT || '?'} 个文件`)
  console.log(`  扩展同步：${m.STATUS_SYNC === 'ok' ? '一致（sync-ext:check 通过）' : '存在漂移（需 sync-ext）'}`)
  console.log(`  服务状态：${config.service} -> ${m.STATUS_SERVICE || 'unknown'}`)
  printWebUrls(m.STATUS_WEB_URL, config)
}

function handleRollback(opts, config) {
  const targetRef = opts.ref || 'refs/deploy/prev'
  console.log(`[deploy] 准备回滚远端 ${config.sshHost}:${config.appDir} -> ${targetRef}`)
  if (opts.dryRun) {
    console.log('  [dry-run] 远端将依次执行：')
    console.log(`    1. 校验 ${config.appDir} 工作区干净`)
    console.log(`    2. 解析并切换到 ${targetRef}（同步更新 refs/deploy/prev）`)
    console.log('    3. npm run sync-ext && npm run sync-ext:check')
    console.log(opts.restart ? `    4. systemctl --user restart ${config.service} 并等待健康检查` : '    4. --no-restart：跳过重启')
    return
  }

  const script = buildRemoteDeployScript({
    appDir: config.appDir,
    service: config.service,
    targetRef,
    branch: config.branch,
    isRollback: true,
    restart: opts.restart,
    healthTimeoutSec: config.healthTimeoutSec
  })
  const stdout = runRemoteBash(config.sshHost, script)
  const m = parseMarkerOutput(stdout)
  console.log(`[deploy] 回滚完成：${m.DEPLOY_OLD_SHA?.slice(0, 7)} -> ${m.DEPLOY_NEW_SHA?.slice(0, 7)}`)
  console.log(`  服务状态：${m.DEPLOY_SERVICE_STATUS || '-'}`)
  if (m.DEPLOY_GATEWAY_LINE) console.log(`  网关日志：${m.DEPLOY_GATEWAY_LINE}`)
  printWebUrls(m.DEPLOY_WEB_URL, config)
}

function runPreflight(opts, config) {
  const failures = []
  const targetExpr = opts.ref || 'HEAD'
  const targetSha = runGit(['rev-parse', '--verify', `${targetExpr}^{commit}`], { allowFail: true })
  const targetShort = targetSha ? targetSha.slice(0, 7) : '-'
  const targetSubject = targetSha ? runGit(['log', '-1', '--pretty=%s', targetSha], { allowFail: true }) : ''

  const dirty = runGit(['status', '--porcelain'])
  if (dirty) {
    const count = dirty.split(/\r?\n/).filter(Boolean).length
    failures.push(`本机工作区不干净（${count} 项未提交或未跟踪改动），禁止把未提交状态发布到生产`)
  }

  const curBranch = runGit(['rev-parse', '--abbrev-ref', 'HEAD'])
  if (!opts.ref && !opts.allowBranch && curBranch !== config.branch) {
    failures.push(`当前分支为 ${curBranch}，要求在 ${config.branch} 分支发布（或显式传 --allow-branch / --ref）`)
  }

  const originRef = `refs/remotes/origin/${config.branch}`
  const hasOriginRef = runGit(['rev-parse', '--verify', originRef], { allowFail: true })
  let pushedOk = false
  if (!targetSha) {
    failures.push(`本地不存在目标提交：${targetExpr}`)
  } else if (!opts.allowUnpushed) {
    if (!hasOriginRef) {
      failures.push(`缺少 ${originRef}，无法校验提交是否已推送 GitHub（请先 git fetch origin，或应急加 --allow-unpushed）`)
    } else {
      const check = spawnSync('git', ['merge-base', '--is-ancestor', targetSha, originRef], { cwd: REPO })
      if (check.status === 0) {
        pushedOk = true
      } else {
        failures.push(`目标提交 ${targetShort} 尚未推送到 origin/${config.branch}（请先 git push origin ${config.branch}）`)
      }
    }
  }

  return {
    failures,
    targetSha,
    targetShort,
    targetSubject,
    curBranch,
    dirtyClean: !dirty,
    pushedOk
  }
}

function handleForwardDeploy(opts, config) {
  const pre = runPreflight(opts, config)
  const pushUrl = buildGitPushUrl(config.sshHost, config.appDir)

  console.log(`[deploy] 发布目标：${config.sshHost}:${config.appDir}`)
  console.log(`  本地分支：${pre.curBranch}  目标提交：${pre.targetShort} ${pre.targetSubject}`)
  console.log(`  推送地址：${pushUrl} -> ${config.remoteRef}`)
  console.log(`  前置检查：工作区${pre.dirtyClean ? '干净' : '有改动'} ｜ origin/${config.branch}${opts.allowUnpushed ? '（已跳过校验）' : pre.pushedOk ? '已包含该提交' : '未包含或缺失'}`)

  if (pre.failures.length > 0) {
    console.error('\n[deploy] 前置检查未通过：')
    for (const reason of pre.failures) console.error(`  - ${reason}`)
    process.exit(1)
  }

  if (!opts.skipLint && !opts.dryRun) {
    console.log('[deploy] 执行本地 lint 校验...')
    const lintRes = spawnSync(
      process.execPath,
      ['--experimental-vm-modules', '--no-warnings', join(REPO, 'scripts', 'lint.js')],
      { cwd: REPO, stdio: 'inherit' }
    )
    if (lintRes.status !== 0) {
      throw new Error('本地 npm run lint 未通过，已中止发布')
    }
  }

  if (opts.dryRun) {
    console.log('\n[dry-run] 演练模式未做任何写操作，正式执行将进行：')
    console.log(`  1. git push ${pushUrl} ${pre.targetSha}:${config.remoteRef} --force`)
    console.log(`  2. 远端校验 ${config.appDir} 工作区干净并记录回滚点 refs/deploy/prev`)
    console.log(`  3. 远端切换 ${config.branch} 至 ${pre.targetShort} 并跑 npm run sync-ext && npm run sync-ext:check`)
    console.log(opts.restart ? `  4. 远端重启 ${config.service} 并等待健康检查` : '  4. --no-restart：跳过重启')
    return
  }

  console.log('[deploy] 正在通过 SSH 增量推送提交到服务器...')
  const pushRes = spawnSync('git', ['push', pushUrl, `${pre.targetSha}:${config.remoteRef}`, '--force'], {
    cwd: REPO,
    stdio: 'inherit'
  })
  if (pushRes.status !== 0) {
    throw new Error(`git push 至服务器失败（退出码 ${pushRes.status}）`)
  }

  console.log('[deploy] 正在远端切换版本、同步扩展并重启服务...')
  const script = buildRemoteDeployScript({
    appDir: config.appDir,
    service: config.service,
    targetRef: config.remoteRef,
    branch: config.branch,
    isRollback: false,
    restart: opts.restart,
    healthTimeoutSec: config.healthTimeoutSec
  })
  const stdout = runRemoteBash(config.sshHost, script)
  const m = parseMarkerOutput(stdout)

  console.log(`\n[deploy] 发布成功：${(m.DEPLOY_OLD_SHA || '').slice(0, 7)} -> ${(m.DEPLOY_NEW_SHA || '').slice(0, 7)}`)
  console.log(`  服务状态：${m.DEPLOY_SERVICE_STATUS || '-'}`)
  if (m.DEPLOY_GATEWAY_LINE) console.log(`  网关日志：${m.DEPLOY_GATEWAY_LINE}`)
  printWebUrls(m.DEPLOY_WEB_URL, config)
  console.log(`  如需回滚：npm run deploy -- --rollback（将切回 ${(m.DEPLOY_PREV_SHA || '').slice(0, 7)}）`)
}

function main() {
  const opts = parseDeployArgs(process.argv.slice(2))
  if (opts.help) {
    printHelp()
    return
  }

  const config = loadDeployConfig({
    overrides: opts.host ? { sshHost: opts.host } : {}
  })
  if (!config.sshHost) {
    throw new Error('未配置 deploy.sshHost：请在 .local/rimbot.json 中设置 deploy.sshHost，或传入 --host / 环境变量 RIMBOT_DEPLOY_HOST')
  }
  if (config.mode === 'container-stack' && !opts.legacySystemd) {
    throw new Error(
      `目标 ${config.sshHost} 已标记为统一容器栈模式（deploy.mode = container-stack），已拦截旧宿主机 systemd 发版脚本。请改用独立控制面仓执行发版与体检（见 docs/fork/SERVER-DEPLOY.md）；若确需针对历史裸机执行，请显式传入 --legacy-systemd`
    )
  }

  if (opts.status) {
    handleStatus(config)
  } else if (opts.rollback) {
    handleRollback(opts, config)
  } else {
    handleForwardDeploy(opts, config)
  }
}

try {
  main()
} catch (err) {
  console.error(`[deploy] ${err.message}`)
  process.exit(1)
}
