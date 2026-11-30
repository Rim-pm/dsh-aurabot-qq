// 信息投放群：config.feed 归一化 + hub.feedChatId 目标解析（投放群 / 回落主人私聊）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { normalize } from '../src/core/config.js'
import { createHub } from '../src/chat/hub.js'

const OWNER = '10000001'
const GROUP = '1128591624'

function hubWith(cfg) {
  const noop = () => {}
  return createHub({
    dsh: {},
    getConfig: () => cfg,
    log: { info: noop, warn: noop, error: noop, debug: noop, child() { return this } },
    onebot: { call: async () => ({ message_id: 'm1' }) },
    outbox: null,
    stickers: {},
    tts: {},
    buildTools: () => [],
    contextProviders: [],
    onActivity: noop,
    hooks: {},
    capabilitiesOf: () => [],
    askModel: async () => '',
  })
}

test('feed 默认关、空群号；群号按白名单规则清洗', () => {
  let cfg = normalize({})
  assert.equal(cfg.feed.enabled, false)
  assert.equal(cfg.feed.groupId, '')
  cfg = normalize({ feed: { enabled: true, groupId: '群1128591624号' } })
  assert.equal(cfg.feed.enabled, true)
  assert.equal(cfg.feed.groupId, '1128591624')
  // 非法形状兜回默认
  cfg = normalize({ feed: { enabled: 'yes', groupId: { id: GROUP } } })
  assert.equal(cfg.feed.enabled, false)
  assert.equal(cfg.feed.groupId, '')
})

test('投放群开着且群号合法 → group:<群号>；否则回落主人私聊', () => {
  const on = hubWith(normalize({ ownerQQ: OWNER, feed: { enabled: true, groupId: GROUP } }))
  assert.equal(on.feedChatId(), `group:${GROUP}`)

  const off = hubWith(normalize({ ownerQQ: OWNER, feed: { enabled: false, groupId: GROUP } }))
  assert.equal(off.feedChatId(), `private:${OWNER}`)

  const noGid = hubWith(normalize({ ownerQQ: OWNER, feed: { enabled: true, groupId: '' } }))
  assert.equal(noGid.feedChatId(), `private:${OWNER}`)

  // 配了投放群但没有主人号：仍然发群（投放不需要主人私聊存在）
  const noOwner = hubWith(normalize({ ownerQQ: '', feed: { enabled: true, groupId: GROUP } }))
  assert.equal(noOwner.feedChatId(), `group:${GROUP}`)

  // 都没有时返回空串，调用方据此跳过
  const none = hubWith(normalize({ ownerQQ: '', feed: { enabled: false } }))
  assert.equal(none.feedChatId(), '')
})
