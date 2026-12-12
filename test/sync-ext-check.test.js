// sync-ext --check：让「仓库改了扩展、运行副本还是旧的」在 npm run check 时被拦下。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('../', import.meta.url))
const SCRIPT = join(ROOT, 'scripts', 'sync-ext.mjs')
const REPO_INDEX = join(ROOT, 'extensions', 'douyin-save', 'index.mjs')

/** 用临时 AURABOT_DATA_DIR 跑脚本，别碰本机真实的用户模块副本。 */
function run(args, dataDir) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: ROOT,
    env: { ...process.env, AURABOT_DATA_DIR: dataDir },
    encoding: 'utf8',
  })
}

test('sync-ext --check：没装的扩展跳过，不算漂移', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sync-ext-check-'))
  try {
    const r = run(['--check', 'douyin-save'], dir)
    assert.equal(r.status, 0, r.stdout + r.stderr)
    assert.match(r.stdout, /未安装，跳过/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('sync-ext --check：运行副本落后仓库时非零退出，且不写盘', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sync-ext-check-'))
  const modDir = join(dir, 'modules', 'douyin-save')
  mkdirSync(modDir, { recursive: true })
  const old = '// 旧副本\n'
  writeFileSync(join(modDir, 'index.mjs'), old)
  try {
    const r = run(['--check', 'douyin-save'], dir)
    assert.equal(r.status, 1, r.stdout + r.stderr)
    assert.match(r.stdout, /运行副本落后仓库/)
    assert.match(r.stdout, /先跑 npm run sync-ext/)
    assert.equal(readFileSync(join(modDir, 'index.mjs'), 'utf8'), old, '--check 不能改文件')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('sync-ext：把仓库扩展写进用户模块副本，之后 --check 通过', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sync-ext-check-'))
  const modDir = join(dir, 'modules', 'douyin-save')
  mkdirSync(modDir, { recursive: true })
  writeFileSync(join(modDir, 'index.mjs'), '// 旧副本\n')
  try {
    const r = run(['douyin-save'], dir)
    assert.equal(r.status, 0, r.stdout + r.stderr)
    assert.match(r.stdout, /已同步/)
    assert.equal(readFileSync(join(modDir, 'index.mjs'), 'utf8'), readFileSync(REPO_INDEX, 'utf8'))
    assert.equal(
      readFileSync(join(modDir, 'module.json'), 'utf8'),
      readFileSync(join(ROOT, 'extensions', 'douyin-save', 'module.json'), 'utf8'),
    )
    assert.equal(
      readFileSync(join(modDir, 'LICENSE'), 'utf8'),
      readFileSync(join(ROOT, 'extensions', 'douyin-save', 'LICENSE'), 'utf8'),
    )
    assert.equal(
      readFileSync(join(modDir, 'lib', 'providers', 'index.mjs'), 'utf8'),
      readFileSync(join(ROOT, 'extensions', 'douyin-save', 'lib', 'providers', 'index.mjs'), 'utf8'),
    )
    const again = run(['--check', 'douyin-save'], dir)
    assert.equal(again.status, 0, again.stdout + again.stderr)
    assert.match(again.stdout, /已是最新/)

    writeFileSync(join(modDir, 'lib', 'providers', 'index.mjs'), '// 过期嵌套文件\n')
    const drifted = run(['--check', 'douyin-save'], dir)
    assert.equal(drifted.status, 1, '子目录文件漂移也要检出')
    assert.match(drifted.stdout, /lib[\\/]providers[\\/]index\.mjs/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
