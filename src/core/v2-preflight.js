// 升级到 V2 之前先按 V2 启动时的规则检查数据目录。
// V2 起不来时 V1 已经卸载，用户既没有面板也没法回退，所以这些情况必须在切换前拦住，
// 保持 V1 继续运行，并告诉用户原因和处理办法。
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'

const FOLDERS = ['logs', 'data', 'config', 'mappings']
const KNOWN_CONFIG_KEYS = ['ext', 'modules', 'owners', 'inboundAccess', 'persona', 'ownerQQ', 'chat', 'workspaceDir']
const LEGACY_V2 = /^(?:modules(?:-data)?|module-homes|personas?|persona-data|sessions\.json|chatlog|audit|bots|dev-build\.(?:pid|lock)|(?:identity|memory|usage|database)\.sqlite(?:-wal|-shm)?|quotes\.db(?:-wal|-shm)?)$/

export function v2Paths(env = process.env, version = '') {
  const host = resolve(env.DSH_HOME || join(homedir(), '.dsh'))
  const base = resolve(env.AURABOT_DATA_DIR || join(host, 'plugins-data', 'aurabot'))
  const phase = /^2\.\d+\.\d+-([a-z]+)\.\d+$/.exec(version)?.[1]
  const folder = !version || phase === 'beta' ? 'v2' : phase === 'canvas' ? 'canvas'
    : phase === 'dive' || phase?.startsWith('e') ? phase : 'harbor'
  const parent = ['v2', 'canvas', 'dive', 'harbor'].includes(basename(base).toLowerCase()) ? dirname(base) : base
  const root = join(parent, folder)
  return { host, base, root }
}

function linkedAncestor(path) {
  for (let at = path; ; at = dirname(at)) {
    if (lstatSync(at, { throwIfNoEntry: false })?.isSymbolicLink()) return at
    if (dirname(at) === at) return ''
  }
}

function inside(root, path) {
  const child = relative(root, path)
  return !child || (!isAbsolute(child) && child.split(/[\\/]/)[0] !== '..')
}

// 同步检查即可：只看几个目录项，不读数据内容。返回空字符串表示可以升级。
export function v2StorageProblem(env = process.env, { openDatabase, version } = {}) {
  const { host, base, root } = v2Paths(env, version)
  for (const path of [homedir(), host, tmpdir(), process.cwd()]) {
    if (inside(root, resolve(path))) return '数据目录 ' + root + ' 包含了系统或 DSH 自己的目录，V2 不会在这里启动。请改用单独的文件夹。'
  }
  let existing = root
  while (!existsSync(existing) && dirname(existing) !== existing) existing = dirname(existing)
  const link = linkedAncestor(existing)
  if (link) {
    let real = ''
    try { real = realpathSync.native(base) } catch {}
    return '数据目录经过软链接（' + link + '），当前 V2 不支持。' +
      (real ? '可以把环境变量 AURABOT_DATA_DIR 设为真实路径 ' + real + ' 后重启 DSH 再升级，' : '') +
      '或把链接换成真实文件夹。V1 会继续运行。'
  }
  const rootInfo = lstatSync(root, { throwIfNoEntry: false })
  if (rootInfo) {
    if (!rootInfo.isDirectory()) return 'v2 数据目录 ' + root + ' 不是文件夹，请移走后再升级。'
    if (!existsSync(join(root, 'config', '.layout-v2'))) {
      const entries = readdirSync(root).filter((name) => !FOLDERS.includes(name) && name !== '.backup')
      let previous = false
      try { previous = readFileSync(join(dirname(root), 'config', '.layout-v2'), 'utf8').trim() === '2' } catch {}
      if (basename(root) === 'v2' && previous && readdirSync(root).length) return '发现未初始化的 v2 目录 ' + root + '，里面已有文件。请先备份并移走它再升级。'
      if (entries.length && existsSync(join(root, 'config.json'))) {
        let config = null
        try { config = JSON.parse(readFileSync(join(root, 'config.json'), 'utf8').replace(/^﻿/, '')) } catch {}
        if (!config || (entries.some((name) => name !== 'config.json') && !KNOWN_CONFIG_KEYS.some((key) => Object.hasOwn(config, key)))) {
          return 'v2 数据目录 ' + root + ' 里的 config.json 不是 AuraBot 的配置。请先备份并移走它再升级。'
        }
      }
      if (entries.length && !['config.json', 'config/import.json', 'config/global.json'].some((file) => existsSync(join(root, file))) &&
          entries.some((name) => !LEGACY_V2.test(name))) {
        const strays = entries.filter((name) => !LEGACY_V2.test(name)).slice(0, 3).join('、')
        return 'v2 数据目录 ' + root + ' 里有不是 AuraBot 创建的文件（' + strays + '）。请先移到别处再升级。'
      }
    }
  }
  const lock = join(dirname(root), '.v2-runtime.sqlite')
  if (existsSync(lock) && openDatabase) {
    let db
    try {
      db = openDatabase(lock)
      db.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE')
      db.exec('ROLLBACK')
    } catch (error) {
      if (error?.errcode === 5 || error?.errcode === 6 || /locked|busy/i.test(error?.message || '')) {
        return '另一个 DSH 正在运行 AuraBot V2 并使用这份数据。请先关掉它再升级。'
      }
    } finally {
      try { db?.close() } catch {}
    }
  }
  return ''
}

export async function preflightV2(env = process.env, version = '') {
  let openDatabase
  try {
    const { DatabaseSync } = await import('node:sqlite')
    openDatabase = (file) => new DatabaseSync(file)
  } catch {}
  const problem = v2StorageProblem(env, { openDatabase, version })
  return problem ? { ok: false, preflight: true, message: '暂不升级：' + problem } : { ok: true }
}
