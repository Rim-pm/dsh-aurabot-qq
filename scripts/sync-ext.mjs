// 把仓库 extensions/<id> 同步到 Aurabot 用户模块目录 modules/<id>（方案 3：可控、可回滚的副本同步）。
//
// 为什么需要它：插件实际加载的是 ~/.dsh/plugins-data/aurabot/modules/<id>/ 下的**用户自装副本**，
// 和仓库 extensions/<id>/ 是两份。改仓库不会自动同步过去（本次 B 站观察者就踩过：运行中的是旧副本）。
//
// 做法：
//   · 只同步「发布文件」——module.json / LICENSE / index.mjs / panel.js / package.json / README.md / 子目录里的 .js/.mjs；
//     跳过测试目录（test/）、测试文件（*.test.mjs）、scripts/、node_modules/、.aurabot-cache/；
//   · 覆盖前先把用户目录整体备份到 modules 之外（modules/.sync-backup/<id>-<时间戳>），
//     避免备份目录被模块扫描器当成一个模块（之前把 .bak-* 放进 modules/ 就报过错）；
//   · 只覆盖、不删除用户目录里仓库没有的文件（用户自己加的配置/数据不会被删）。
//
// 用法：
//   node scripts/sync-ext.mjs                # 同步所有已安装的扩展
//   node scripts/sync-ext.mjs bili-gzr       # 只同步一个
//   node scripts/sync-ext.mjs --dry-run      # 只打印会做什么，不写盘
//   node scripts/sync-ext.mjs --check        # 只比较、不写盘；有漂移就非零退出（没装的扩展跳过）
//
// 环境变量同扩展自己的 install.mjs：AURABOT_DATA_DIR / DSH_HOME，或用第二个参数显式指定目标根。

import { existsSync, mkdirSync, readdirSync, readFileSync, copyFileSync, renameSync, statSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'

const REPO = fileURLToPath(new URL('../', import.meta.url))
const EXT_DIR = join(REPO, 'extensions')
const SKIP_NAMES = new Set(['scripts', 'test', 'node_modules', '.aurabot-cache', '.git'])
const isCodeFile = (name) => name === 'module.json' || name === 'LICENSE' || name === 'index.mjs' || name === 'panel.js' || name === 'package.json' || name === 'README.md' || /\.(js|mjs)$/.test(name)
const isTest = (name) => /\.test\.mjs$/.test(name) || /\.test\.js$/.test(name)

const args = process.argv.slice(2)
const dryRun = args.includes('--dry-run')
const check = args.includes('--check')
const only = args.filter((a) => !a.startsWith('--'))

function dataRoot() {
  return process.env.AURABOT_DATA_DIR || join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'plugins-data', 'aurabot')
}

/** 递归收集仓库扩展里要同步的文件（相对路径）。 */
function collect(srcDir, base = srcDir, out = []) {
  for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
    if (SKIP_NAMES.has(entry.name)) continue
    const full = join(srcDir, entry.name)
    if (entry.isDirectory()) { collect(full, base, out); continue }
    if (!entry.isFile()) continue
    if (isTest(entry.name) || !isCodeFile(entry.name)) continue
    out.push(full.slice(base.length + 1))
  }
  return out
}

/** 把目标模块目录整体备份到 modules 之外的 .sync-backup 下（返回备份路径；目标不存在则返回空）。 */
function backup(targetRoot, id) {
  if (!existsSync(targetRoot)) return ''
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').replace('T', '_').slice(0, 19)
  const dest = join(dirname(targetRoot), '.sync-backup', `${id}-${stamp}`)
  mkdirSync(dirname(dest), { recursive: true })
  copyTree(targetRoot, dest)
  return dest
}

function copyTree(src, dst) {
  mkdirSync(dst, { recursive: true })
  for (const entry of readdirSync(src, { withFileTypes: true })) {
    if (entry.name === '.aurabot-cache') continue // 加载快照，无需备份（会自动重建）
    const s = join(src, entry.name)
    const d = join(dst, entry.name)
    if (entry.isDirectory()) copyTree(s, d)
    else if (entry.isFile()) copyFileSync(s, d)
  }
}

/** 原子写：先写 .next 再 rename，避免模块热重载读到半截文件。 */
function writeAtomic(src, dst) {
  mkdirSync(dirname(dst), { recursive: true })
  const next = `${dst}.next`
  copyFileSync(src, next)
  renameSync(next, dst)
}

function syncOne(id) {
  const src = join(EXT_DIR, id)
  if (!existsSync(src)) return { id, ok: false, message: `仓库里没有扩展 ${id}` }
  const target = join(dataRoot(), 'modules', id)
  const files = collect(src)
  if (!files.length) return { id, ok: false, message: '没有可同步的代码文件' }

  if (!existsSync(target)) {
    // 没装这个扩展就不算漂移：CI / 别人的机器上没有用户模块目录，不能让检查误报。
    if (check) return { id, ok: true, skipped: true, message: '未安装，跳过' }
    return { id, ok: false, message: `用户模块目录不存在（${target}）——先在面板「模块市场/扩展」里安装一次这个扩展，再同步` }
  }

  // 判断有没有差异：全一致就不用动（避免无谓触发热重载）。
  const changed = files.filter((rel) => {
    const t = join(target, rel)
    if (!existsSync(t)) return true
    try { return readFileSync(join(src, rel), 'utf8') !== readFileSync(t, 'utf8') } catch { return true }
  })
  if (!changed.length) return { id, ok: true, message: '已是最新', changed: [] }

  // --check 只报告漂移，绝不写盘：让 npm run check 能发现「改了仓库、运行副本还是旧的」。
  if (check) return { id, ok: false, check: true, message: `运行副本落后仓库：${changed.length} 个文件有差异`, changed }
  if (dryRun) return { id, ok: true, dryRun: true, message: `将同步 ${changed.length} 个文件`, changed }

  const bak = backup(target, id)
  for (const rel of files) writeAtomic(join(src, rel), join(target, rel))
  return { id, ok: true, message: `已同步 ${changed.length} 个文件`, changed, backup: bak }
}

// 扩展清单：只处理仓库 extensions/ 下带 index.mjs 的目录
const all = readdirSync(EXT_DIR, { withFileTypes: true })
  .filter((e) => e.isDirectory() && existsSync(join(EXT_DIR, e.name, 'index.mjs')))
  .map((e) => e.name)
const targets = only.length ? only.filter((id) => all.includes(id)) : all
const missing = only.filter((id) => !all.includes(id))
for (const id of missing) console.log(`跳过 ${id}：仓库 extensions/ 里没有这个扩展`)

if (!targets.length) { console.log('没有要同步的扩展'); process.exit(0) }

let failed = 0
for (const id of targets) {
  const r = syncOne(id)
  const mark = r.ok ? (r.skipped ? '-' : r.dryRun ? '·' : '✓') : '✗'
  console.log(`${mark} ${id}: ${r.message}`)
  if (r.changed && r.changed.length) for (const f of r.changed) console.log(`    ${f}`)
  if (r.backup) console.log(`    备份 -> ${r.backup}`)
  if (!r.ok) failed++
}
if (check) console.log('\n（--check：只比较，没有写任何文件）')
if (dryRun) console.log('\n（--dry-run：没有写任何文件）')
if (failed) {
  if (check) console.log('运行副本和仓库不一致：先跑 npm run sync-ext 再继续。')
  process.exit(1)
}
