import { mkdir, writeFile } from 'node:fs/promises'
import { gunzipSync } from 'node:zlib'
import { setTimeout as delay } from 'node:timers/promises'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { redact } from './redact.js'
import { assertPublicUrl } from './net.js'
import { preflightV2 } from './v2-preflight.js'

const PLATFORM_LABEL = { win32: 'Windows', darwin: 'macOS', linux: 'Linux' }
const REPO = 'aureth-labs/dsh-aurabot'
const MANIFEST = 'https://github.com/' + REPO + '/releases/download/v2-development/latest.json'
const SOURCE = 'https://raw.githubusercontent.com/' + REPO + '/v2/package.json'
const V2_VERSION = /^2\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/
const FIRST_V2_AUTO_PROMPT = '2.0.1'

/** 比较 x.y.z、x.y.z-beta.n、x.y.z-rc.n：a > b 返回正数；同一版本号里 beta < rc < 正式版。 */
export function compareVersions(a, b) {
  const parts = value => String(value || '0').split('+')[0].match(/^(\d+)\.(\d+)\.(\d+)(?:-(.+))?$/)
  const left = parts(a), right = parts(b)
  if (!left || !right) return 0
  for (let i = 1; i <= 3; i++) {
    const delta = Number(left[i]) - Number(right[i])
    if (delta) return delta
  }
  if (!left[4] || !right[4]) return Number(!left[4]) - Number(!right[4])
  const x = left[4].split('.'), y = right[4].split('.')
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    if (x[i] === y[i]) continue
    const xn = /^\d+$/.test(x[i]), yn = /^\d+$/.test(y[i])
    if (xn && yn) return Number(x[i]) - Number(y[i])
    if (xn !== yn) return xn ? -1 : 1
    return x[i] < y[i] ? -1 : 1
  }
  return x.length - y.length
}

/** 找 dsh CLI：桌面版优先用安装目录里的 cli，找不到就用 PATH 里的 dsh。 */
export function findCli({ platform = process.platform, exePath = process.execPath, resourcesPath = process.resourcesPath || '', env = process.env } = {}) {
  const bin = platform === 'win32' ? 'dsh.cmd' : 'dsh'
  const roots = []
  if (resourcesPath) roots.push(resourcesPath)
  if (exePath) {
    const dir = dirname(exePath)
    roots.push(platform === 'darwin' ? join(dir, '..', 'Resources') : join(dir, 'resources'))
  }
  if (platform === 'win32' && env.LOCALAPPDATA) roots.push(join(env.LOCALAPPDATA, 'Programs', 'DeepSeek Harness', 'resources'))
  for (const root of roots) {
    const p = join(root, 'runtime', 'cli', 'bin', bin)
    if (existsSync(p)) return { cli: p, mode: 'desktop', resourcesPath: root }
  }
  return { cli: 'dsh', mode: 'web', resourcesPath: '' }
}

/** 宿主环境：面板据此决定命令怎么写、显示哪个平台标签。 */
export function hostEnv(opts = {}) {
  const platform = opts.platform || process.platform
  const profile = opts.profile || process.env.DSH_PROFILE || 'desktop'
  const found = opts.cli ? { cli: opts.cli, mode: opts.mode || 'custom', resourcesPath: opts.resourcesPath || '' } : findCli({ ...opts, platform })
  return {
    platform,
    label: PLATFORM_LABEL[platform] || platform,
    mode: found.mode,
    modeLabel: found.mode === 'desktop' ? '桌面版' : found.mode === 'web' ? '网页版' : '自定义',
    profile,
    cli: found.cli,
    resourcesPath: found.resourcesPath,
    shell: platform === 'win32' ? 'powershell' : 'shell',
  }
}

// 仅使用能直接给 DSH 传递 .tgz URL 的镜像。EdgeOne / 香港使用迁移后的域名，避免重定向。
export const MIRROR_PRESETS = [
  { id: 'edgeone', label: 'EdgeOne', prefix: 'https://edgeone.gh-proxy.org/' },
  { id: 'hk', label: '香港', prefix: 'https://hk.gh-proxy.org/' },
  { id: 'ghproxy', label: 'GH Proxy', prefix: 'https://gh-proxy.com/' },
  { id: 'llkk', label: 'LLKK', prefix: 'https://gh.llkk.cc/' },
  { id: 'ghfast', label: 'ghfast.top', prefix: 'https://ghfast.top/' },
]

export function resolveMirror(value) {
  const raw = String(value || '').trim().replace(/\/+$/, '')
  const key = raw.toLowerCase().replace(/^(https:\/\/(?:edgeone|hk)\.gh-proxy)\.com$/, '$1.org')
  if (key === 'gh-proxy') return 'https://gh-proxy.com/'
  const preset = MIRROR_PRESETS.find((p) => [p.id, new URL(p.prefix).host, p.prefix.slice(0, -1)].includes(key))
  if (preset) return preset.prefix
  // 自定义前缀也会作为 CLI 参数传递，只允许 HTTPS 主机和简单路径。
  if (!/^https:\/\/[\w.-]+(?::\d+)?(?:\/[\w.-]+)*$/i.test(raw)) return ''
  try {
    const url = new URL(raw + '/')
    if (/(^|\.)(github\.com|githubusercontent\.com|npmjs\.org|npmjs\.com)\.?$/i.test(url.hostname)) return ''
    return url.href
  } catch { return '' }
}

export function selectedMirrors({ mirror, proxies } = {}) {
  // 保留旧版指定的单一镜像。空配置自动并行，错误配置不能降级为直连。
  if (mirror) {
    const prefix = resolveMirror(mirror)
    if (!prefix) return []
    return [MIRROR_PRESETS.find((p) => p.prefix === prefix) || { prefix, label: new URL(prefix).host }]
  }
  return MIRROR_PRESETS.filter((p) => !proxies?.length || proxies.includes(p.id))
}

/**
 * 本地 `link:` 安装保护：读 profile 的 package.json，返回这个插件被 link 的依赖值（不是 link 返回空串）。
 * profileDir 为空、文件不存在、JSON 坏了都按「没有保护信息」处理，调用方继续正常更新流程。
 * readFile 可注入，方便单测不依赖真实 DSH profile。
 */
export function linkInstallOf({ profileDir = '', packageName = '', readFile = readFileSync } = {}) {
  if (!profileDir || !packageName) return ''
  try {
    const pkg = JSON.parse(readFile(join(profileDir, 'package.json'), 'utf8'))
    const dep = pkg?.dependencies?.[packageName]
    return typeof dep === 'string' && dep.startsWith('link:') ? dep : ''
  } catch (error) {
    return ''
  }
}

export function updatePlan({ latest, mirror, env = hostEnv() }) {
  if (!V2_VERSION.test(latest) || !mirror || resolveMirror(mirror.prefix) !== mirror.prefix) throw Error('无效的 V2 更新目标')
  if (!/^[\w.-]+$/.test(env.profile)) throw Error('无效的 DSH 配置名称')
  const tag = 'v' + latest
  const releaseUrl = 'https://github.com/' + REPO + '/releases'
  const installUrl = mirror.prefix + releaseUrl + '/download/' + tag + '/aurabot-' + latest + '.tgz'
  const args = ['plugin', '--profile', env.profile, 'add', installUrl, '--ignore-scripts']
  const command = (env.platform === 'win32' ? '& ' : '') + '"' + env.cli + '" ' + args.join(' ')
  return { tag, latest, mirror: mirror.prefix, mirrorLabel: mirror.label, installUrl, args, command, tagUrl: releaseUrl + '/tag/' + tag }
}

const transient = (error) => /fetch failed|terminated|network|timeout|timed out|EAI_AGAIN|ENOTFOUND|ECONN|ETIMEDOUT|ENET|EHOST|EPIPE|socket|(?:FETCH_|HTTP )(?:408|429|5\d\d)|下载中断/i.test(
  [error?.name, error?.message, error?.code, error?.cause?.code, error?.output].join(' '),
)

// 仅重试当前联网步骤。版本变化、权限错误等须交还用户处理。
async function retryStep(run, report = () => {}, wait = delay) {
  for (let attempt = 1; ; attempt++) {
    try { return await run() } catch (error) {
      if (attempt >= 3 || !transient(error)) throw error
      report({ retry: attempt + 1 })
      await wait(1000 * attempt)
      report({ retry: 0 })
    }
  }
}

// 分支源码缺少 lib 和 dist。只在同一镜像既能识别 V2 清单、又能读取编译好的发布包时提示升级。
async function readVersion(mirror, { pkg, env, fetchImpl, signal }) {
  if (!mirror.id) await assertPublicUrl(mirror.prefix)
  const options = { signal, redirect: 'error', headers: { 'Cache-Control': 'no-cache' } }
  const revision = '?t=' + Math.floor(Date.now() / 60_000)
  let response
  try {
    response = await fetchImpl(mirror.prefix + MANIFEST + revision, options)
    if (!response.ok) throw Error('清单 HTTP ' + response.status)
  } catch (error) {
    signal.throwIfAborted()
    response = await fetchImpl(mirror.prefix + SOURCE + revision, options)
  }
  if (!response.ok) throw Error('清单 HTTP ' + response.status)
  const { name, version } = await response.json()
  if (name !== pkg.name || typeof version !== 'string' || !V2_VERSION.test(version)) throw Error('无效的 V2 清单')
  return updatePlan({ latest: version, mirror, env })
}

async function probe(plan, fetchImpl, signal) {
  const options = { signal, redirect: 'error' }
  const archive = await fetchImpl(plan.installUrl, { ...options, headers: { Range: 'bytes=0-2' } })
  const reader = archive.body?.getReader()
  try {
    if (!archive.ok || !reader) throw Error('安装包 HTTP ' + archive.status)
    const magic = [0x1f, 0x8b, 0x08]
    let i = 0
    while (i < magic.length) {
      const { done, value } = await reader.read()
      if (done) throw Error('安装包不完整')
      for (const byte of value) {
        if (byte !== magic[i++]) throw Error('镜像没有返回 gzip 安装包')
        if (i === magic.length) break
      }
    }
  } finally {
    // 镜像可能忽略 Range，探测阶段不要下载整个包。
    await reader?.cancel()
  }
  return plan
}

export function createUpdateChecker({ pkg, log, env = hostEnv(), fetchImpl = fetch, settings = () => ({}) }) {
  let cache
  async function lookup(mirrors, report, confirmedMirror) {
    const stop = new AbortController()
    try {
      const plans = await retryStep(async () => {
        const rows = []
        const round = new AbortController()
        const signal = AbortSignal.any([round.signal, AbortSignal.timeout(8000)])
        let grace
        const results = await Promise.allSettled(mirrors.map(async (mirror) => {
          const plan = await readVersion(mirror, { pkg, env, fetchImpl, signal })
          rows.push(plan)
          // 给其他镜像留出响应时间，避免最快的旧缓存决定目标版本。
          if (rows.length === 1) grace = setTimeout(() => round.abort(), 1500)
        }))
        clearTimeout(grace)
        if (!rows.length) {
          const errors = results.map((r) => r.reason)
          throw errors.find(transient) || errors[0]
        }
        rows.sort((a, b) => compareVersions(b.latest, a.latest))
        return rows.filter((r) => r.latest === rows[0].latest)
      }, report)
      const eligible = plans.filter((p) => !confirmedMirror || p.mirror === confirmedMirror)
      if (!eligible.length) return { ok: false, message: '所选镜像未返回最新 V2，请重新检测并确认。' }
      const plan = await retryStep(async () => {
        const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(10000)])
        try { return await Promise.any(eligible.map((item) => probe(item, fetchImpl, signal))) }
        catch (error) { throw error.errors.find(transient) || error.errors[0] }
      }, report)
      const newer = compareVersions(plan.latest, pkg.version) > 0
      const autoPrompt = newer && !plan.latest.includes('-') && compareVersions(plan.latest, FIRST_V2_AUTO_PROMPT) >= 0
      return { ok: true, current: pkg.version, newer, autoPrompt, ...plan }
    } catch (error) {
      log?.debug?.('V2 镜像检查失败', error.message)
      return { ok: false, message: '无法通过所选 GitHub 镜像读取 V2 版本或安装包，请稍后重试或在「安全防护」更换镜像。' }
    } finally {
      stop.abort()
    }
  }
  return async function check({ force = false, confirmedMirror, report } = {}) {
    const mirrors = selectedMirrors(settings())
    if (!mirrors.length || (confirmedMirror && !mirrors.some((m) => m.prefix === confirmedMirror))) return { ok: false, message: 'GitHub 镜像配置无效或已更改，请检查「安全防护」后重新检测。' }
    if (confirmedMirror) return lookup(mirrors, report, confirmedMirror)
    const key = mirrors.map((m) => m.prefix).join(',')
    if (cache?.key === key && (cache.pending || (!force && cache.until > Date.now()))) return cache.value
    const entry = { key, pending: true, value: lookup(mirrors) }
    cache = entry
    const result = await entry.value
    entry.pending = false
    entry.until = result.ok ? Date.now() + 60_000 : 0
    return result
  }
}

// 只转发当前发布包的字节和依赖计数。ndjson 还包含整份 manifest 和环境路径，不能直接交给面板。
export function updateReporter(installUrl, report) {
  let total = 0, packages = 0, added = 0, resolved = 0
  let installing = false
  return (line) => {
    let event
    try { event = JSON.parse(line) } catch { return }
    if (event?.name === 'pnpm:fetching-progress' && event.packageId === installUrl) {
      if (event.status === 'started') total = Number(event.size) || 0
      report({ phase: 'download', received: Number(event.downloaded) || 0, total })
    } else if (event?.name === 'pnpm:progress') {
      if (event.status === 'resolved') resolved++
      if (event.status === 'imported') added++
      if (event.packageId === installUrl && ['fetched', 'found_in_store'].includes(event.status)) installing = true
      if (installing) report({ phase: 'install', added, packages, resolved })
    } else if (event?.name === 'pnpm:stats' && Number.isInteger(event.added)) {
      installing = true
      packages = event.added
      report({ phase: 'install', added, packages, resolved })
    } else if (event?.name === 'pnpm:stage' && event.stage === 'importing_done') {
      report({ phase: 'verify' })
    }
  }
}

// 下载和安装分开，依赖下载失败时不重新拉取框架包。
export async function downloadV2(plan, profileDir, report, fetchImpl = fetch) {
  report({ phase: 'download', received: 0, total: 0 })
  const res = await fetchImpl(plan.installUrl, { redirect: 'error', signal: AbortSignal.timeout(90000) })
  if (!res.ok || !res.body) throw Error('下载 HTTP ' + res.status)
  const total = Number(res.headers.get('content-length')) || 0
  let received = 0
  const chunks = []
  for await (const chunk of res.body) {
    received += chunk.length
    if (received > 128 * 1024 * 1024) throw Error('安装包过大')
    chunks.push(chunk)
    report({ phase: 'download', received, total })
  }
  if (total && received !== total) throw Error('安装包下载中断')
  const buf = Buffer.concat(chunks)
  try { gunzipSync(buf, { maxOutputLength: 512 * 1024 * 1024 }) }
  catch { throw Error('安装包下载中断或损坏') }
  const cache = join(profileDir, '.aurabot-releases')
  await mkdir(cache, { recursive: true })
  const file = join(cache, 'aurabot-' + plan.latest + '.tgz')
  await writeFile(file, buf)
  return file
}

// 所有宿主都使用当前 DSH CLI。仅本次安装跳过依赖生命周期脚本，不修改全局构建授权。
export async function installV2({ plan, pkg, manager, profileDir, runCli, report = () => {}, prepare = downloadV2, wait = delay, preflight = preflightV2 }) {
  if (linkInstallOf({ profileDir, packageName: pkg.name }) || process.env.AURABOT_DEV === '1') {
    return { ok: false, message: '当前为本地链接或开发模式，已保留源码，请在正式安装的 V1 中升级。' }
  }
  if (compareVersions(process.versions.node, '22.18.0') < 0) {
    return { ok: false, message: 'V2 需要 Node.js 22.18.0 或更高版本，请先更新 DSH 运行环境。' }
  }
  if (manager?.listBundles) {
    const bundle = (await manager.listBundles()).find((b) => b.name === pkg.name)
    // 旧版命令可能在写入包以后才报 ERR_PNPM_IGNORED_BUILDS，允许对同一目标重试。
    if (!bundle?.installed || bundle.availability !== 'profile' ||
        (!bundle.version?.startsWith('1.') && bundle.version !== plan.latest)) {
      return { ok: false, message: '当前 DSH 配置中没有可替换的 V1 安装，请检查插件管理。' }
    }
  }
  // V2 起不来时 V1 已被替换，用户没有面板可用，所以先按 V2 的启动规则检查数据目录。
  report({ phase: 'check' })
  const ready = await preflight(process.env, plan.latest)
  if (!ready.ok) return ready
  const file = await retryStep(() => prepare(plan, profileDir, report), report, wait)
  const args = plan.args.map((arg) => arg === plan.installUrl ? file : arg)
  try {
    await retryStep(async () => {
      report({ phase: 'install', added: 0, packages: 0, resolved: 0 })
      const result = await runCli([...args, '--reporter=ndjson'], updateReporter(file, report))
      if (!result.ok) throw result
    }, report, wait)
  } catch (error) {
    if (error?.ok === false) return error
    throw error
  }
  report({ phase: 'verify' })
  if (profileDir) {
    const dir = join(profileDir, 'node_modules', pkg.name)
    const actual = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
    const files = ['index.mjs', 'lib/packages/app/index.js', 'dist/client.js', 'cordis.patch.yml']
    if (actual.name !== pkg.name || actual.version !== plan.latest || files.some((f) => !existsSync(join(dir, f)))) {
      return { ok: false, message: '安装包版本不符或缺少运行文件，请检查 DSH 插件管理。' }
    }
  }
  return { ok: true }
}

// V1 → V2 更换了模块入口、预设和前端资源。仅 restart 当前 fiber 会再次执行旧模块。
export async function reloadAuraBot(hmr) {
  if (typeof hmr?.runExclusive !== 'function' || typeof hmr?.reconcileProfile !== 'function') {
    throw Error('当前宿主未启用插件热重载')
  }
  const result = await hmr.runExclusive(() => hmr.reconcileProfile(['aurabot']))
  const pending = result?.pending?.find((m) => m.url?.includes('/dsh-aurabot-qq/'))
  if (result?.restartReason || pending) throw Error('宿主要求重启（' + (result.restartReason || pending.reason) + '）')
}

// 后台任务由宿主持有，刷新概览或关闭浏览器不会重复安装。只保留当前任务的最新快照。
export function createUpdateApplier({ check, install, reload, log }) {
  let state = { phase: 'idle', busy: false }
  const report = (patch) => { state = { ...state, ...patch } }
  async function run(body) {
    const plan = await check({ force: true, confirmedMirror: body.mirror, report })
    if (!plan.ok) return plan
    if (!plan.newer || plan.latest !== body.version || plan.mirror !== body.mirror) return { ok: false, message: 'V2 版本或镜像已变化，请重新检测并确认。' }
    report({ mirrorLabel: plan.mirrorLabel })
    const result = await install(plan, report)
    if (!result.ok) return result
    const installed = '已通过 ' + plan.mirrorLabel + ' 镜像安装 v' + plan.latest + '。'
    if (reload) {
      report({ phase: 'reload' })
      try {
        await reload()
        return { ok: true, reloading: true, message: installed + '正在切换到 V2…' }
      } catch (error) {
        log?.warn?.('V2 自动重载失败：' + redact(error.message))
      }
    }
    return { ok: true, restartRequired: true, message: installed + '自动重载不可用，请重启 DSH，在 V2 引导中选择「备份后迁移」。' }
  }
  async function apply(body) {
    // 旧版面板的单次点击只发送 confirm，不能直接开始大版本安装。
    if (body?.confirm !== true || !Number.isSafeInteger(body.heldMs) || body.heldMs < 5000) {
      return { ok: false, message: '请刷新概览，阅读升级风险并长按 5 秒确认升级。' }
    }
    if (typeof body.version !== 'string' || !V2_VERSION.test(body.version) || typeof body.mirror !== 'string' || !body.mirror) return { ok: false, message: '请先确认 V2 大版本升级和数据丢失风险。' }
    if (state.busy) return { ok: false, message: '正在更新，请稍候。', progress: state }
    if (state.phase === 'done') return state.result
    state = { busy: true, phase: 'check', latest: body.version, startedAt: Date.now() }
    const task = run(body).catch((error) => ({ ok: false, message: 'V2 更新失败：' + redact(error.message) }))
      .then((result) => {
        report({ busy: false, phase: result.ok ? 'done' : 'failed', result })
        return result
      })
    return body.background === true ? { ok: true, progress: state } : task
  }
  apply.progress = () => state
  return apply
}

/** CHANGELOG.md 里某个版本那一段（「## 0.3.0」到下一个「## 」）。 */
export function changelogSection(text, version) {
  const lines = String(text || '').split(/\r?\n/)
  const start = lines.findIndex((l) => new RegExp(`^##\\s+v?${String(version).replace(/\./g, '\\.')}\\b`).test(l))
  if (start < 0) return ''
  const end = lines.findIndex((l, i) => i > start && /^##\s/.test(l))
  return lines.slice(start + 1, end < 0 ? undefined : end).join('\n').trim()
}
