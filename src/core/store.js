// 数据目录、JSON 读写（UTF-8 无 BOM、先写临时文件再改名）。

import { readFileSync, writeFileSync, mkdirSync, renameSync, existsSync, mkdtempSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, dirname } from 'node:path'

export function dshHome() {
  return process.env.DSH_HOME || join(homedir(), '.dsh')
}

// 测试治理：node --test 里，测试把 AURABOT_DATA_DIR 指到临时目录、结束时再还原——还原后
// 环境变量消失，dataDir() 会解析到真实的 ~/.dsh/plugins-data/aurabot。此时若还有没收尾的
// 异步任务（启动迁移、收尾状态落盘、人格种子……）在跑，就会写进用户真实数据。
// 这里记下本进程最初的默认目录（= 用户真实数据，测试文件还没来得及改环境变量）；
// 测试过程中数据目录一旦指到别处过、之后又落回这个最初目录，就改指一个丢弃目录：
// 写入落空，读取读不到，既不污染真实数据，也不会因为路径不存在而把没包 try/catch 的调用炸掉。
// 从头到尾都指在真实目录的纯函数测试不受影响；用 DSH_HOME 另指一处隔离目录的也不受影响
//（那个目录不等于最初目录，不会被当成「落回真实数据」）。
const defaultDir = () => join(dshHome(), 'plugins-data', 'aurabot')
// 本进程启动时的默认目录：测试文件还没来得及改环境变量，所以它就是用户真实的数据目录。
const initialDefaultDir = defaultDir()
let leftInitialDir = false
let testSandbox = null
const testSandboxDir = () => {
  if (!testSandbox) {
    try {
      testSandbox = mkdtempSync(join(tmpdir(), 'aurabot-test-discarded-'))
      process.once('exit', () => { try { rmSync(testSandbox, { recursive: true, force: true }) } catch {} })
    } catch { testSandbox = join(tmpdir(), 'aurabot-test-discarded') }
  }
  return testSandbox
}

/** 插件所有数据都放这儿：~/.dsh/plugins-data/aurabot/ */
export function dataDir(...parts) {
  const base = process.env.AURABOT_DATA_DIR || defaultDir()
  if (process.env.NODE_TEST_CONTEXT) {
    if (base !== initialDefaultDir) leftInitialDir = true
    else if (leftInitialDir) return join(testSandboxDir(), ...parts)
  }
  return join(base, ...parts)
}

export function ensureDir(p) {
  mkdirSync(p, { recursive: true })
  return p
}

// 重试间隔：只有出错才会有这一次等待，正常路径零开销
const sleepSync = (ms) => {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) } catch {}
}

/**
 * 读 JSON。瞬时的读失败会重试两次再回落 fallback：
 * Windows 上杀毒 / 备份 / 同步盘会在文件被短暂占用时抛 EBUSY / EPERM，断电或进程被杀
 * 会留下 0 字节或写了一半的文件 —— 这几种几十毫秒内就自愈，但「一次失败就回落默认值」
 * 会被上层 normalize 成一份全新配置，再被启动期的写盘固化，用户只是重启了一次，
 * 配置却永久变默认。文件不存在（ENOENT）是正常情况，直接回落，不重试。
 */
export function readJson(file, fallback) {
  for (let i = 0; i < 3; i++) {
    try {
      let text = readFileSync(file, 'utf8')
      if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
      if (!text.trim()) throw Object.assign(new Error(`文件是空的：${file}`), { code: 'EMPTYFILE' })
      return JSON.parse(text)
    } catch (error) {
      if (error.code === 'ENOENT') break
      if (i < 2) sleepSync(40)
    }
  }
  return typeof fallback === 'function' ? fallback() : fallback
}

export function writeJson(file, value) {
  ensureDir(dirname(file))
  const tmp = `${file}.tmp-${process.pid}`
  writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8')
  renameSync(tmp, file)
}

export { existsSync }
