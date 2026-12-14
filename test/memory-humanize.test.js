import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.AURABOT_DATA_DIR = mkdtempSync(join(tmpdir(), 'aurabot-memory-humanize-'))

const { normalize } = await import('../src/core/config.js')
const { createMemoryStore, isPersonalMemory, stripSystemRecallQuery } = await import('../src/features/memory.js')

const owner = '10000001'
const log = { info () {}, warn () {}, debug () {} }
const mk = (memory = {}) => normalize({ enabled: true, ownerQQ: owner, memory: { enabled: true, recallCount: 4, ...memory } })
const store = (cfg) => createMemoryStore({ dsh: null, getConfig: () => cfg, hub: null, log })

test('空间日记不算私人记忆；普通闲聊时真实聊天事实优先于日记，问空间日记仍可召回', () => {
  assert.equal(isPersonalMemory({ source: 'diary', text: '我在 QQ 空间写过：喝茶' }), false)
  assert.equal(isPersonalMemory({ source: 'auto', text: '主人喜欢青柠味可乐' }), true)

  const mem = store(mk({ preferPersonal: true }))
  mem.add({ text: '我在 QQ 空间写过：青柠可乐配喝茶很搭，茶壶一直热着。', source: 'diary', importance: 0.9 })
  mem.add({ text: '舞雩说她喝的是青柠味无糖可乐，觉得好喝。', about: owner, aboutName: '舞雩', source: 'auto', importance: 0.7 })

  const chatHits = mem.recall('青柠味可乐好喝吗', { about: owner, limit: 2 })
  assert.equal(chatHits[0].it.source, 'auto')

  const diaryHits = mem.recall('你空间日记里写了什么喝茶', { about: owner, limit: 2 })
  assert.equal(diaryHits.some((h) => h.it.source === 'diary'), true)
})

test('stripSystemRecallQuery 剥离系统提醒外壳，避免主动轮次因「提醒」二字误召回', async () => {
  assert.equal(stripSystemRecallQuery('【系统提醒，不是主人说的话】（她主动找你）'), '')
  assert.equal(stripSystemRecallQuery('【系统提醒】早安'), '早安')
  assert.equal(stripSystemRecallQuery('今晚记得提醒我买可乐'), '今晚记得提醒我买可乐')

  const mem = store(mk({ preferPersonal: true }))
  mem.add({ text: '舞雩请琳以后提醒她打嘟嘟脸。', about: owner, aboutName: '舞雩', source: 'auto', importance: 0.9 })

  const chat = { kind: 'private', userId: owner, chatId: `private:${owner}` }
  assert.equal(mem.shouldAutoRecall('【系统提醒，不是主人说的话】（她主动找你）'), false)
  assert.equal(mem.recallHint(chat, '【系统提醒，不是主人说的话】（她主动找你）'), '')
  assert.equal(await mem.recallHintAsync(chat, '【系统提醒，不是主人说的话】（她主动找你）'), '')
  assert.match(mem.recallHint(chat, '记得提醒我吗'), /嘟嘟脸/)
})
