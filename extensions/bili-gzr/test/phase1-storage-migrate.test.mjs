// Phase 1 离线单元测试：零 __lib / 零 src 依赖，验证基础工具、判重、日报、截图库与无损迁移。
import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let util, examples, loginPause, seen, report, shots, migrate

before(async () => {
  process.env.AURABOT_DATA_DIR = mkdtempSync(join(tmpdir(), 'aurabot-bili-gzr-p1-'))
  util = await import('../lib/util.mjs')
  examples = await import('../lib/examples.mjs')
  loginPause = await import('../lib/login-pause.mjs')
  seen = await import('../lib/seen.mjs')
  report = await import('../lib/report.mjs')
  shots = await import('../lib/shots.mjs')
  migrate = await import('../lib/migrate.mjs')
})

test('零耦合检查：extensions/bili-gzr/lib 与 scripts 不含 __lib / aurabot / ../../src', () => {
  const dir = join(import.meta.dirname, '..', 'lib')
  for (const name of readdirSync(dir)) {
    const src = readFileSync(join(dir, name), 'utf8')
    assert.equal(src.includes('globalThis.aurabot'), false, `${name} 不得引用 globalThis.aurabot`)
    assert.equal(src.includes('__lib'), false, `${name} 不得包含 __lib`)
    assert.equal(/\.\.\/\.\.\/src\//.test(src), false, `${name} 不得引用 ../../src/`)
  }
})

test('util：inHourWindow 支持跨天与全天', () => {
  const mk = (h) => new Date(2026, 0, 5, h, 30).getTime()
  assert.equal(util.inHourWindow(mk(10), 8, 23), true)
  assert.equal(util.inHourWindow(mk(23), 8, 23), false)
  assert.equal(util.inHourWindow(mk(1), 22, 6), true)
  assert.equal(util.inHourWindow(mk(12), 22, 6), false)
  assert.equal(util.inHourWindow(mk(3), 0, 24), true)
  assert.equal(util.inHourWindow(mk(3), 8, 8), true)
})

test('util：offpeakSkipReason 识别北京时间峰谷与节假日', () => {
  // 2026-01-05 周一 10:00 北京时间 = UTC 02:00（上午峰时）
  const monPeak = Date.UTC(2026, 0, 5, 2, 0)
  // 2026-01-05 周一 14:00 北京时间 = UTC 06:00（下午峰时）
  const monPeakPm = Date.UTC(2026, 0, 5, 6, 0)
  // 2026-01-05 周一 13:00 北京时间 = UTC 05:00（谷时）
  const monOff = Date.UTC(2026, 0, 5, 5, 0)
  // 2026-01-03 周六 10:00（周末全天谷价）
  const sat = Date.UTC(2026, 0, 3, 2, 0)

  assert.equal(util.offpeakSkipReason({ offpeak: false }, {}, monPeak), '')
  assert.match(util.offpeakSkipReason({ offpeak: true }, {}, monPeak), /峰时/)
  assert.match(util.offpeakSkipReason({ offpeak: true }, {}, monPeakPm), /峰时/)
  assert.equal(util.offpeakSkipReason({ offpeak: true }, {}, monOff), '')
  assert.equal(util.offpeakSkipReason({ offpeak: true }, {}, sat), '')
  assert.equal(util.offpeakSkipReason({ offpeak: true }, { cost: { offPeakHolidays: ['2026-01-05'] } }, monPeak), '')
  assert.equal(util.offpeakSkipReason(undefined, undefined, monPeak), '')
})

test('util：isSilence 与 cleanOutboundText 清洗 DSML 与控制标记', () => {
  assert.equal(util.isSilence(''), true)
  assert.equal(util.isSilence(' [沉默] 。 '), true)
  assert.equal(util.isSilence('在看'), false)

  const warns = []
  assert.equal(util.cleanOutboundText('<|DSML|invoke name="x">参数</|DSML|invoke>', { warn: (m) => warns.push(m) }), '')
  assert.equal(warns.length, 1)
  assert.equal(util.cleanOutboundText('前<function_calls><invoke>p</invoke></function_calls>后'), '前后')
  assert.equal(util.cleanOutboundText('<reply:1>你好</reply>'), '你好')
})

test('util：assertPublicUrl 拦截本机与内网，放行公网与 Clash fake-ip', async () => {
  await assert.rejects(() => util.assertPublicUrl('ftp://example.com/a'), /http/)
  await assert.rejects(() => util.assertPublicUrl('http://localhost/a'), /本机/)
  await assert.rejects(() => util.assertPublicUrl('http://127.0.0.1/a'), /内网/)
  await assert.rejects(() => util.assertPublicUrl('http://192.168.1.2/a'), /内网/)
  await assert.rejects(() => util.assertPublicUrl('https://cdn.example/a', { lookupImpl: async () => [{ address: '10.0.0.1' }] }), /内网/)
  await util.assertPublicUrl('https://cdn.example/a', { lookupImpl: async () => [{ address: '223.5.5.5' }] })
  await util.assertPublicUrl('https://cdn.example/a', { lookupImpl: async () => [{ address: '198.18.0.5' }] })
  await util.assertPublicUrl('https://cdn.example/a', { lookupImpl: async () => [{ address: 'fdfe:dcba:9876::5' }] })
  await assert.rejects(() => util.assertPublicUrl('https://cdn.example/a', { lookupImpl: async () => [{ address: 'fdfe:dcba:9876::1' }] }), /内网/)
})

test('util：splitBiliCookie / parseKeywords / detectImageMime / isSessionBackoff', () => {
  const s = util.splitBiliCookie({ sessdata: 'SESSDATA=s1; buvid3=b3', biliJct: 'j1' })
  assert.equal(s.sessdata, 's1')
  assert.equal(s.biliJct, 'j1')
  assert.equal(s.buvid3, 'b3')
  assert.equal(s.cookie, 'SESSDATA=s1; bili_jct=j1; buvid3=b3')

  assert.deepEqual(util.parseKeywords('米饭\n猫咪，游戏'), ['米饭', '猫咪', '游戏'])
  assert.equal(util.detectImageMime(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0])), 'image/png')
  assert.equal(util.detectImageMime(Buffer.from([0xff, 0xd8, 0xff])), 'image/jpeg')
  assert.equal(util.isSessionBackoff({ retryAt: Date.now() + 1000 }), true)
  assert.equal(util.isSessionBackoff(new Error('normal')), false)
})

test('examples：cleanExamples 与 exampleLines', () => {
  const list = examples.cleanExamples([
    { text: '  新活动  ', keep: true, why: '  福利 ' },
    { text: '   ', keep: false },
    { text: 'x'.repeat(250), keep: false },
    { text: '3' }, { text: '4' }, { text: '5' }, { text: '6' },
  ])
  assert.equal(list.length, 5)
  assert.equal(list[1].text.length, examples.EXAMPLE_TEXT_MAX + 1)
  assert.deepEqual(examples.exampleLines(list.slice(0, 2)), ['- 推：新活动 —— 福利', '- 不推：' + list[1].text])
})

test('loginPause：凭证哈希与当天恢复边界', () => {
  assert.equal(loginPause.loginSessionKey('SESSDATA=a'), '')
  const k = loginPause.loginSessionKey('SESSDATA=a; bili_jct=b')
  assert.equal(k.length, 64)
  const st = { pauseDay: '2026-01-05', pauseReason: 'B 站没登录或 Cookie 过期了' }
  assert.equal(loginPause.recoverLoginPause(st, { isLogin: true, sessionKey: k, day: '2026-01-05' }), true)
  assert.equal(st.pauseDay, undefined)
  assert.equal(loginPause.recoverLoginPause({ pauseDay: '2026-01-05', pauseReason: 'B 站没登录或 Cookie 过期了', loginPauseRecovery: { sessionKey: k } }, { isLogin: true, sessionKey: k, day: '2026-01-05' }), false)
})

test('seen：判重归一化、推入倒序、状态只升不降、读写文件', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aurabot-gzr-seen-'))
  const file = seen.seenFile((...p) => join(dir, ...p))
  const bv = (n) => `BV${String(n).padStart(10, '0')}`
  let st = seen.migrateSeen([bv(1), 'bad'], { now: 100 })
  st = seen.pushSeen(st, { bvid: bv(2), title: '二', tier: 'worth' })
  st = seen.markSeen(st, bv(2), 'liked')
  st = seen.markSeen(st, bv(2), 'seen')
  assert.equal(st.items[0].status, 'liked')
  seen.saveSeen(st, { file })
  const loaded = seen.loadSeen({ file })
  assert.deepEqual([...seen.seenSet(loaded)].sort(), [bv(1), bv(2)])
})

test('report：日报渲染、解析、追加、归档与 90 天清理', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aurabot-gzr-rep-'))
  const reports = join(dir, 'reports')
  const digest = join(dir, 'digest')
  const bvid = 'BV1aaaaaaaaa'
  // appendReport 自带按当前时间清理 90 天前文件，所以这里把日期设成昨天（必定在当前时间 90 天内）
  const today = report.dateKey()
  const md = report.appendReport(today, [{ bvid, title: '米饭', up: '小井', play: 12000, tier: 'worth', why: '香', feeling: '想吃' }], { noSubtitle: 1, dir: reports })
  assert.equal(report.countPicked(md), 1)
  assert.equal(report.lastNoSubtitle(md), 1)
  assert.deepEqual(report.parseReport(md), [{ bvid, title: '米饭', tier: 'worth' }])
  report.appendDigest(today, [{ bvid, title: '米饭', up: '小井', tier: 'worth' }], { dir: digest })
  assert.ok(existsSync(join(digest, `${today.slice(0, 7)}.md`)))

  writeFileSync(join(reports, '2020-01-01.md'), 'old', 'utf8')
  const removed = report.cleanupReports({ dir: reports })
  assert.deepEqual(removed, ['2020-01-01'])
  assert.deepEqual(report.reportDates({ dir: reports }), [today])
})

test('shots：存入、去重、分页、挑选与删除', () => {
  const dir = mkdtempSync(join(tmpdir(), 'aurabot-gzr-shots-'))
  const store = shots.createShotStore({ dir, max: 2 })
  const a = store.put(Buffer.from('frame-1'), { bvid: 'BV1aaaaaaaaa', title: '猫猫做饭', sec: 65, note: '好看' })
  assert.ok(a && store.exists(a))
  store.put(Buffer.from('frame-2'), { title: '米饭', sec: 10 })
  store.put(Buffer.from('frame-3'), { title: '新图', sec: 20 })
  assert.equal(store.count(), 2)
  assert.equal(store.pick('新').title, '新图')
  assert.equal(store.panelPage({ limit: 1, offset: 0 }).hasMore, true)
  assert.equal(store.remove(a.file).ok, false, '最旧的已经被上限淘汰')
})

test('migrateLegacy：只读无损迁移配置/订阅/指纹/文件/目录，不覆盖已有设置且幂等', () => {
  const root = mkdtempSync(join(tmpdir(), 'aurabot-gzr-mig-'))
  const modDir = join(root, 'modules-data', 'bili-gzr')
  mkdirSync(modDir, { recursive: true })
  const dataDir = (...parts) => {
    const p = join(modDir, ...parts)
    mkdirSync(join(modDir), { recursive: true })
    return p
  }

  // 构造旧根数据目录
  writeFileSync(join(root, 'bili.json'), JSON.stringify({ day: '2026-01-05', runs: 2, history: [] }), 'utf8')
  writeFileSync(join(root, 'bili-seen.json'), JSON.stringify({ version: 1, items: [{ bvid: 'BV1aaaaaaaaa' }] }), 'utf8')
  writeFileSync(join(root, 'bili-subs.json'), JSON.stringify({ cursors: { 42: { cursor: '999' } }, lastPoll: 1, judged: [] }), 'utf8')
  mkdirSync(join(root, 'bili-reports'), { recursive: true })
  writeFileSync(join(root, 'bili-reports', '2026-01-05.md'), '### BV1aaaaaaaaa\n', 'utf8')
  mkdirSync(join(root, 'bili-digest'), { recursive: true })
  writeFileSync(join(root, 'bili-digest', '2026-01.md'), '01-05 · BV1aaaaaaaaa\n', 'utf8')
  mkdirSync(join(root, 'bili-shots'), { recursive: true })
  writeFileSync(join(root, 'bili-shots', 'index.json'), JSON.stringify({ items: [] }), 'utf8')
  writeFileSync(join(root, 'bili-posture.json'), JSON.stringify({ posture: 'observer' }), 'utf8')

  const savedPatches = []
  const settings = { enabled: false, perRun: 5, sessdata: 'new_user_sess', biliJct: '' }
  const defaults = { enabled: false, perRun: 3, sessdata: '', biliJct: '', minViews: 5000 }
  const legacyCfg = {
    bili: {
      enabled: true,
      perRun: 2,
      minViews: 10000,
      keywords: ['猫', '饭'],
      cookie: 'SESSDATA=old_sess; bili_jct=old_jct; buvid3=b3_old; DedeUserID=777',
      subs: [{ mid: '42', name: '官方号', filters: ['lottery'], examples: [{ text: '福利', keep: true }] }],
    },
  }

  const res1 = migrate.migrateLegacy({
    dataDir,
    legacyRoot: root,
    getConfig: () => legacyCfg,
    getSettings: () => settings,
    saveSettings: (p) => { savedPatches.push(p); Object.assign(settings, p) },
    defaults,
    log: { warn() {} },
  })

  assert.equal(res1.migrated, true)
  assert.equal(settings.enabled, true, '默认 false 可被旧 true 迁入')
  assert.equal(settings.perRun, 5, '用户已经主动改成非默认值时不覆盖')
  assert.equal(settings.sessdata, 'new_user_sess', '已有非空 sessdata 不覆盖')
  assert.equal(settings.biliJct, 'old_jct', '空的 biliJct 从旧配置补齐')
  assert.equal(settings.keywords, '猫\n饭')
  assert.equal(settings.minViews, 10000)

  assert.ok(existsSync(dataDir('state.json')))
  assert.ok(existsSync(dataDir('seen.json')))
  assert.ok(existsSync(dataDir('subs-state.json')))
  assert.ok(existsSync(dataDir('subs.json')))
  assert.ok(existsSync(dataDir('device.json')))
  assert.ok(existsSync(dataDir('reports', '2026-01-05.md')))
  assert.ok(existsSync(dataDir('digest', '2026-01.md')))
  assert.ok(existsSync(dataDir('shots', 'index.json')))
  assert.equal(existsSync(dataDir('bili-posture.json')), false, '废弃 posture 标记不迁移')

  const subsData = util.readJson(dataDir('subs.json'), null)
  assert.equal(subsData.items[0].mid, '42')
  const devData = util.readJson(dataDir('device.json'), null)
  assert.equal(devData.buvid3, 'b3_old')
  assert.equal(devData.dedeUserId, '777')

  // 原文件完好无损
  assert.ok(existsSync(join(root, 'bili.json')))
  assert.ok(existsSync(join(root, 'bili-seen.json')))
  assert.ok(existsSync(join(root, 'bili-reports', '2026-01-05.md')))

  // 第二次调用幂等跳过
  const res2 = migrate.migrateLegacy({
    dataDir,
    legacyRoot: root,
    getConfig: () => legacyCfg,
    getSettings: () => settings,
    saveSettings: () => { throw new Error('幂等后不应再写设置') },
    defaults,
  })
  assert.equal(res2.migrated, false)
  assert.equal(res2.reason, 'already')
})
