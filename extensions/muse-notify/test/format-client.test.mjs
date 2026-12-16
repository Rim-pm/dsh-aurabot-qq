import { after, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const tmpRoot = mkdtempSync(join(tmpdir(), 'muse-notify-unit-'))
process.env.AURABOT_DATA_DIR = tmpRoot
after(() => {
  rmSync(tmpRoot, { recursive: true, force: true })
})

const { parseLoopbackUrl } = await import('../lib/client.mjs')
const {
  shanghaiCycleDate,
  formatDirectReminder,
  buildPersonaPrompt,
  formatContextBlock,
  formatControlResult,
  parseRemindCommand,
} = await import('../lib/format.mjs')

describe('muse-notify parseLoopbackUrl', () => {
  it('放行 127.0.0.1 / localhost / [::1] 回环地址并归一化尾部斜杠', () => {
    assert.deepEqual(parseLoopbackUrl('http://127.0.0.1:18447/'), { ok: true, url: 'http://127.0.0.1:18447' })
    assert.deepEqual(parseLoopbackUrl('http://localhost:18447'), { ok: true, url: 'http://localhost:18447' })
    assert.deepEqual(parseLoopbackUrl('http://[::1]:18447/v1'), { ok: true, url: 'http://[::1]:18447/v1' })
  })

  it('拒绝非回环域名、内网段与非 http 协议', () => {
    assert.equal(parseLoopbackUrl('https://hook.rimhaha.cv').ok, false)
    assert.equal(parseLoopbackUrl('http://192.168.1.10:18447').ok, false)
    assert.equal(parseLoopbackUrl('ftp://127.0.0.1:18447').ok, false)
    assert.equal(parseLoopbackUrl('').ok, false)
  })
})

describe('muse-notify format 与解析', () => {
  it('按上海 04:00 日切计算逻辑周期日期', () => {
    const beforeReset = Date.parse('2026-12-16T03:30:00+08:00')
    const afterReset = Date.parse('2026-12-16T04:05:00+08:00')
    assert.equal(shanghaiCycleDate(beforeReset), '2026-12-15')
    assert.equal(shanghaiCycleDate(afterReset), '2026-12-16')
  })

  it('直发格式化能区分首次提醒与推迟到期提醒', () => {
    const first = formatDirectReminder({
      trigger: 'muse_notify',
      type: 'game_unchecked',
      title: '游戏每日还没打卡',
      body: '阴阳师、绝区零 今天还没打卡。',
      url: 'https://example.com/muse',
    })
    assert.match(first, /【Muse 提醒】/)
    assert.match(first, /阴阳师、绝区零/)
    assert.match(first, /https:\/\/example\.com\/muse/)

    const snoozed = formatDirectReminder({
      trigger: 'snooze_due',
      snoozeCount: 2,
      type: 'timed_subtask_due',
      title: '逢魔之时',
      body: '阴阳师 逢魔之时开始了。',
      data: { slot_time: '17:00', window_minutes: 15 },
    })
    assert.match(snoozed, /闹钟到了 · 第 2 次推迟/)
    assert.match(snoozed, /17:00（窗口 15 分钟）/)
  })

  it('人设提示词会包含人设与未打卡游戏事实', () => {
    const p = buildPersonaPrompt({
      trigger: 'muse_notify',
      type: 'game_unchecked',
      title: '游戏每日还没打卡',
      body: '阴阳师 今天还没打卡。',
      data: { unchecked_games: ['阴阳师'] },
    }, '你是琳。')
    assert.match(p.system, /你是琳/)
    assert.match(p.system, /不要输出 <wait>/)
    assert.match(p.text, /阴阳师/)
  })

  it('上下文块在空状态或过期后返回空串，活跃时输出结构化摘要', () => {
    const now = Date.parse('2026-12-16T22:40:00+08:00')
    assert.equal(formatContextBlock({ lastReminder: null, controls: [], nowMs: now }), '')

    const expired = formatContextBlock({
      lastReminder: {
        reminderId: 'rem_old',
        cycleDate: '2026-12-16',
        deliveredAt: '2026-12-16T10:00:00+08:00',
        expiresAt: '2026-12-16T22:00:00+08:00',
      },
      controls: [],
      nowMs: now,
      ttlHours: 6,
    })
    assert.equal(expired, '')

    const active = formatContextBlock({
      lastReminder: {
        reminderId: 'rem_1',
        type: 'game_unchecked',
        scope: 'type:game_unchecked',
        cycleDate: '2026-12-16',
        title: '游戏每日还没打卡',
        body: '阴阳师、绝区零 今天还没打卡。',
        data: { unchecked_games: ['阴阳师', '绝区零'] },
        deliveredAt: '2026-12-16T22:30:00+08:00',
        expiresAt: '2026-12-17T04:00:00+08:00',
      },
      controls: [
        { scope: 'game:阴阳师', cycleDate: '2026-12-16', status: 'muted' },
      ],
      nowMs: now,
      ttlHours: 6,
    })
    assert.match(active, /reminderId=rem_1/)
    assert.match(active, /阴阳师、绝区零/)
    assert.match(active, /game:阴阳师：今日静音/)
  })

  it('complete 控制文案明确提示不回写 Muse 空间', () => {
    const text = formatControlResult({ control: { scope: 'type:game_unchecked' } }, 'complete')
    assert.match(text, /Muse 空间里的打卡记录需自行更新/)
  })

  it('正确解析 /提醒 子命令', () => {
    assert.deepEqual(parseRemindCommand(''), { cmd: 'status' })
    assert.deepEqual(parseRemindCommand('状态'), { cmd: 'status' })
    assert.deepEqual(parseRemindCommand('推迟 30'), { cmd: 'control', action: 'snooze', delayMinutes: 30 })
    assert.deepEqual(parseRemindCommand('推迟 23:15 阴阳师'), {
      cmd: 'control',
      action: 'snooze',
      timeOfDay: '23:15',
      game: '阴阳师',
    })
    assert.deepEqual(parseRemindCommand('静音 阴阳师'), { cmd: 'control', action: 'mute_today', game: '阴阳师' })
    assert.deepEqual(parseRemindCommand('静音 all'), { cmd: 'control', action: 'mute_today', scope: 'all' })
    assert.deepEqual(parseRemindCommand('完成'), { cmd: 'control', action: 'complete' })
    assert.deepEqual(parseRemindCommand('恢复'), { cmd: 'control', action: 'resume' })
  })
})
