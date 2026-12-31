// DSH 0.4：工作区不再有 path、压缩要显式 retainTail、请求失败事件改名。新旧宿主都要能用。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { workspacePath } from '../src/core/workspace-path.js'
import { tunePatchText, defaultPatchFile } from '../src/core/compaction-tune.js'

test('工作区目录：旧版读 path，0.4 读默认环境的主目录，读不到给空串', () => {
  assert.equal(workspacePath({}, { path: '/a' }), '/a')
  assert.equal(workspacePath({ environments: { mainDirectory: (id) => ({ e1: '/b' })[id] } }, { defaultEnvironmentId: 'e1' }), '/b')
  assert.equal(workspacePath({ environments: { mainDirectory: () => { throw new Error('unknown') } } }, { defaultEnvironmentId: 'x' }), '')
  assert.equal(workspacePath(undefined, undefined), '')
})

test('压缩配置：0.4 给每个 compaction-basic 补 retainTail，幂等；旧版去掉', () => {
  const src = readFileSync(defaultPatchFile(), 'utf8')
  const count = (t) => (t.match(/^\s*retainTail: true$/gm) || []).length
  const next = tunePatchText(src, {}, { retainTail: true })
  assert.ok(next.blocks > 0)
  assert.equal(count(next.text), next.blocks)
  assert.equal(tunePatchText(next.text, {}, { retainTail: true }).changed, false)
  const back = tunePatchText(next.text, {}, { retainTail: false })
  assert.equal(count(back.text), 0)
  assert.equal(back.text, tunePatchText(src, {}).text)
})
