import { test } from 'node:test'
import assert from 'node:assert/strict'
import { hostEnv, resolveMirror, selectedMirrors, updatePlan } from '../src/core/update.js'
import { normalize, mergeFromPanel } from '../src/core/config.js'

test('空配置启用并行镜像，兼容 V1 单镜像和 V2 线路多选', () => {
  assert.ok(selectedMirrors().length > 1)
  assert.equal(resolveMirror('gh-proxy'), 'https://gh-proxy.com/')
  assert.equal(resolveMirror('ghproxy'), 'https://gh-proxy.com/')
  assert.equal(resolveMirror('ghfast.top'), 'https://ghfast.top/')
  assert.equal(resolveMirror('https://mirror.example.com/gh/'), 'https://mirror.example.com/gh/')
  assert.deepEqual(selectedMirrors({ mirror: 'ghfast' }).map((p) => p.id), ['ghfast'])
  const cfg = mergeFromPanel(normalize({}), { update: { proxies: ['edgeone', 'hk'] } })
  assert.deepEqual(selectedMirrors(cfg.update).map((p) => p.id), ['edgeone', 'hk'])
})

test('拒绝直连、非 HTTPS、带凭据和包含 shell 字符的自定义镜像', () => {
  for (const mirror of ['https://github.com', 'https://raw.githubusercontent.com', 'https://registry.npmjs.org', 'http://mirror.test/', 'https://u:p@host', 'https://bad.test/?a=&cmd', 'not a url']) {
    assert.equal(resolveMirror(mirror), '')
    assert.deepEqual(selectedMirrors({ mirror }), [])
  }
})

test('不同宿主的命令和实际参数都只使用 GitHub Release 镜像安装包', () => {
  const mirror = selectedMirrors({ mirror: 'ghfast' })[0]
  const latest = '2.0.0'
  const url = 'https://ghfast.top/https://github.com/aureth-labs/dsh-aurabot/releases/download/v2.0.0/aurabot-2.0.0.tgz'
  const win = updatePlan({ latest, mirror, env: hostEnv({ platform: 'win32', cli: 'C:\\tools\\dsh.cmd', profile: 'desktop' }) })
  assert.equal(win.command, '& "C:\\tools\\dsh.cmd" plugin --profile desktop add ' + url + ' --ignore-scripts')
  const lin = updatePlan({ latest, mirror, env: hostEnv({ platform: 'linux', cli: '/usr/bin/dsh', profile: 'work' }) })
  assert.equal(lin.command, '"/usr/bin/dsh" plugin --profile work add ' + url + ' --ignore-scripts')
  assert.deepEqual(lin.args, ['plugin', '--profile', 'work', 'add', url, '--ignore-scripts'])
  assert.equal(lin.directCommand, undefined)
  assert.throws(() => updatePlan({ latest: '2.0.0&bad', mirror }))
})
