// 清单与规范一致性单测：校验 module.json / package.json / index.mjs 元数据同步且无个人 fork 残留文案。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import mod from '../index.mjs'

const ROOT = fileURLToPath(new URL('../', import.meta.url))

const FORK_BRAND = new RegExp(`\\bRim` + `Bot\\b`, 'i')

function walkFiles(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.aurabot-cache') continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) walkFiles(full, out)
    else if (entry.isFile() && /\.(mjs|js|json|md)$/.test(entry.name)) out.push(full)
  }
  return out
}

test('元数据一致性与无个人 fork 残留文案', () => {
  const manifest = JSON.parse(readFileSync(join(ROOT, 'module.json'), 'utf8'))
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))

  assert.equal(existsSync(join(ROOT, 'LICENSE')), true)
  assert.equal(manifest.id, mod.id)
  assert.equal(manifest.version, mod.version)
  assert.equal(pkg.version, mod.version)
  assert.equal(manifest.api, mod.api)
  assert.deepEqual(manifest.capabilities, ['network', 'filesystem', 'plugin-config', 'plugin-internals'])

  for (const file of walkFiles(ROOT)) {
    const text = readFileSync(file, 'utf8')
    assert.equal(FORK_BRAND.test(text), false, `${file} 不应包含个人 fork 品牌字样`)
  }
})
