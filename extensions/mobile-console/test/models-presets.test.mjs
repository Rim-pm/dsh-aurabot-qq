// 模型槽位与整套方案单测：覆盖 17 槽位读写、脱敏检查、预算覆写态、按会话例外、方案事务切换与撤销。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

async function makeEnv(t, overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'mc-models-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const extDir = join(dir, 'modules-data', 'mobile-console')
  mkdirSync(extDir, { recursive: true })

  const mod = (await import('../index.mjs')).default

  let cfg = {
    enabled: true,
    ownerQQ: '10000001',
    bridge: { http: true, token: 'tok' },
    model: {
      provider: 'openai',
      model: 'gpt-5',
      reasoningEffort: 'low',
      vision: 'auto',
      visionModel: { provider: 'google', model: 'gemini-flash' },
      visionReasoningEffort: 'low',
    },
    chatModels: {
      privateDefault: { provider: '', model: '', reasoningEffort: '' },
      groupDefault: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'low' },
      privates: { 10000001: { provider: 'openai', model: 'gpt-5', reasoningEffort: 'high' } },
      groups: {},
    },
    chatEfforts: {
      'private:10000001': { '["openai","gpt-5"]': 'max' },
    },
    budget: {
      enabled: Boolean(overrides.budgetDegrade),
      monthlyUSD: 10,
      window: 'calendar',
      warnPct: 80,
      hardPct: 95,
      fallbackModel: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'low' },
      pauseBackgroundAtHard: true,
      blockChatAtHard: false,
      notifyOwner: true,
    },
    stickers: { enabled: true, captionModel: { provider: '', model: '' } },
    personaLook: { visionModel: { provider: '', model: '' } },
    imageGen: {
      enabled: true,
      provider: 'openai',
      model: 'gpt-image-1',
      apiKey: 'SECRET_IMAGE_KEY',
      baseUrl: 'https://secret.image.example',
      fallbackEnabled: false,
      fallbacks: [{ id: 'fb1', provider: 'codex', model: 'gpt-image-2', apiKey: 'SECRET_FB_KEY' }],
      codex: { model: 'gpt-image-2' },
      minimax: { apiKey: 'SECRET_MM_IMG', model: 'MiniMax-H3-Image' },
    },
    video: {
      provider: 'local',
      minimax: { apiKey: 'SECRET_MM_VID', model: 'MiniMax-H3' },
    },
    voice: {
      engine: 'edge',
      minimax: { apiKey: 'SECRET_MM_VOX', model: 'speech-2.8-turbo' },
      breeze: { key: 'SECRET_BREEZE', password: 'SECRET_BREEZE_PWD', model: 'breeze-tts-2' },
      asrApi: { apiKey: 'SECRET_ASR_KEY', baseUrl: 'https://secret.asr.example', model: 'whisper-1', prefer: 'qq' },
    },
    memory: {
      enabled: true,
      rerank: { enabled: false, baseUrl: 'https://secret.rerank.example', apiKey: 'SECRET_RERANK_KEY', model: 'BAAI/bge-reranker-v2-m3' },
      vector: (() => {
        const v = { enabled: true, provider: 'siliconflow', baseUrl: 'https://secret.vec.example', apiKey: 'SECRET_VEC_KEY', model: 'BAAI/bge-m3', headers: 'X-Secret: abc' }
        Object.defineProperty(v, 'mode', { value: 'local', enumerable: false, writable: true, configurable: true })
        Object.defineProperty(v, 'modeExplicit', { value: true, enumerable: false, writable: true, configurable: true })
        return v
      })(),
    },
    ext: {
      purpose: { scoringModel: { provider: '', model: '', reasoningEffort: '' } },
      'video-understand': {
        visualDshModel: 'google/gemini-flash',
        visualBaseUrl: 'https://secret.vu.example',
        visualApiKey: 'SECRET_VU_KEY',
        visualModel: 'glm-4v-plus-0111',
        asrApiKey: 'SECRET_VU_ASR',
        asrModel: 'whisper-1',
        nativeApiKey: 'SECRET_VU_NATIVE',
        nativeModel: 'glm-4v-plus-0111',
      },
      'bili-gzr': {
        browseModel: { provider: 'deepseek', model: 'deepseek-chat' },
        aiFilterModel: { provider: '', model: '' },
      },
    },
  }

  const availableModels = [
    { provider: 'openai', model: 'gpt-5', name: 'GPT-5', vision: true, reasoning: { efforts: ['low', 'high', 'max'], default: 'low' } },
    { provider: 'deepseek', model: 'deepseek-chat', name: 'DeepSeek Chat', vision: false, reasoning: null },
    { provider: 'google', model: 'gemini-flash', name: 'Gemini Flash', vision: true, reasoning: { efforts: ['low', 'high'], default: 'low' } },
  ]

  const fakeUsageLib = {
    usageReport: () => ({
      ranges: { month: { runs: 10, officialUSD: overrides.budgetDegrade ? 9 : 1, officialMissing: 0 } },
    }),
  }

  const askCalls = []
  let askShouldFail = false
  const routes = new Map()
  const modsActive = new Set(['stickers', 'purpose', 'video-understand', 'bili-gzr', 'imagegen', 'video', 'voice', 'memory'])
  const api = {
    id: 'mobile-console',
    version: '1.0.0',
    apiVersion: 1,
    dataDir: (...p) => {
      mkdirSync(extDir, { recursive: true })
      return join(extDir, ...p)
    },
    config: () => cfg,
    setConfig: (patch) => {
      cfg = typeof patch === 'function' ? patch(cfg) : { ...cfg, ...patch }
      return cfg
    },
    settings: () => ({ token: '' }),
    log: { info() {}, warn() {}, error() {}, debug() {} },
    has: (id) => modsActive.has(id),
    use: () => null,
    on: () => () => {},
    onDispose: () => () => {},
    route: (path, handler, options) => { routes.set(path, { handler, options }); return () => routes.delete(path) },
    core: {
      bridge: { authorized: (req) => req?.headers?.authorization === 'Bearer tok' },
      listModels: async () => availableModels,
      defaultModel: () => ({ provider: 'deepseek', model: 'deepseek-chat' }),
      ask: async (opts) => {
        askCalls.push(opts)
        if (askShouldFail) throw new Error('上游超时')
        return '好'
      },
      http: {
        body: async (req) => req.body || {},
        query: (req) => {
          const u = new URL(req.url || '/', 'http://127.0.0.1')
          return Object.fromEntries(u.searchParams.entries())
        },
        send: (res, status, body, type) => { res.statusCode = status; res.type = type; res.body = body },
      },
    },
  }

  mod.setup(api, {
    startedAt: 1000,
    dataRoot: dir,
    modulesDataRoot: join(dir, 'modules-data'),
    usageLib: fakeUsageLib,
  })

  const call = (path, { method = 'GET', body, url, ip = '198.51.100.10' } = {}) => routes.get(path).handler({
    method,
    url: url || path,
    headers: { authorization: 'Bearer tok', ...(method === 'POST' ? { 'content-type': 'application/json' } : {}) },
    socket: { remoteAddress: ip },
    body,
  }, { setHeader() {}, end() {} })

  return { call, getCfg: () => cfg, askCalls, setAskFail: (v) => { askShouldFail = v } }
}

test('GET /models/overview：全仓 17 槽位完整、零凭据泄露、预算降级时标注 overriddenByBudget', async (t) => {
  const { call } = await makeEnv(t, { budgetDegrade: true })
  const ov = await call('/models/overview')
  assert.equal(ov.ok, true)
  assert.match(ov.rev, /^sha1:[0-9a-f]{16}$/)
  assert.equal(ov.slots.length, 17)
  assert.equal(ov.availableModels.length, 3)

  const serialized = JSON.stringify(ov)
  assert.doesNotMatch(serialized, /SECRET_|secret\./)
  assert.doesNotMatch(serialized, /"apiKey"|"baseUrl"|"headers"|"password"/)

  const globalSlot = ov.slots.find((s) => s.id === 'chat.global')
  assert.equal(globalSlot.configured.model, 'gpt-5')
  assert.equal(globalSlot.overriddenByBudget, true)
  assert.equal(globalSlot.effective.model, 'deepseek-chat')

  const vuSlot = ov.slots.find((s) => s.id === 'videoUnderstand.visualDsh')
  assert.deepEqual(vuSlot.configured, { provider: 'google', model: 'gemini-flash' })

  assert.equal(ov.overrides.privates.length, 1)
  assert.equal(ov.overrides.privates[0].label, '主人私聊')
  assert.equal(ov.overrides.privates[0].effort, 'max')
})

test('POST /models/slot 与 /models/overrides：覆盖全部槽位、副作用确认、保留 vector.mode 与 409/400 校验', async (t) => {
  const { call, getCfg } = await makeEnv(t)
  const ov0 = await call('/models/overview')

  // 1) 乐观锁 409
  const stale = await call('/models/slot', {
    method: 'POST',
    body: { slotId: 'chat.global', value: { provider: 'deepseek', model: 'deepseek-chat' }, rev: 'sha1:deadbeefdeadbeef' },
  })
  assert.equal(stale.code, 409)

  // 2) 不存在的模型拒绝
  const badModel = await call('/models/slot', {
    method: 'POST',
    body: { slotId: 'chat.global', value: { provider: 'bad', model: 'none' }, rev: ov0.rev },
  })
  assert.equal(badModel.code, 400)

  // 3) 清空 chat.vision
  const clearVis = await call('/models/slot', {
    method: 'POST',
    body: { slotId: 'chat.vision', value: { provider: '', model: '' }, rev: ov0.rev },
  })
  assert.equal(clearVis.ok, true)
  assert.deepEqual(getCfg().model.visionModel, { provider: '', model: '' })

  // 4) 更新 videoUnderstand.visualDsh 与 biliGzr.aiFilter、purpose.scoring
  const vu = await call('/models/slot', {
    method: 'POST',
    body: { slotId: 'videoUnderstand.visualDsh', value: { provider: 'openai', model: 'gpt-5' }, rev: clearVis.rev },
  })
  assert.equal(vu.ok, true)
  assert.equal(getCfg().ext['video-understand'].visualDshModel, 'openai/gpt-5')

  const bili = await call('/models/slot', {
    method: 'POST',
    body: { slotId: 'biliGzr.aiFilter', value: { provider: 'google', model: 'gemini-flash' }, rev: vu.rev },
  })
  assert.equal(bili.ok, true)
  assert.equal(getCfg().ext['bili-gzr'].aiFilterModel.model, 'gemini-flash')

  const pur = await call('/models/slot', {
    method: 'POST',
    body: { slotId: 'purpose.scoring', value: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'low' }, rev: bili.rev },
  })
  assert.equal(pur.ok, true)
  assert.equal(getCfg().ext.purpose.scoringModel.model, 'deepseek-chat')

  // 5) 外部多模态槽位更新：不动密钥
  const img = await call('/models/slot', {
    method: 'POST',
    body: { slotId: 'imageGen.model', value: { provider: 'minimax', minimaxModel: 'MiniMax-H3-Image', fallbackEnabled: true }, rev: pur.rev },
  })
  assert.equal(img.ok, true)
  assert.equal(getCfg().imageGen.provider, 'minimax')
  assert.equal(getCfg().imageGen.apiKey, 'SECRET_IMAGE_KEY')

  const vid = await call('/models/slot', {
    method: 'POST',
    body: { slotId: 'video.model', value: { provider: 'minimax', minimaxModel: 'MiniMax-H3-Highspeed' }, rev: img.rev },
  })
  assert.equal(vid.ok, true)
  assert.equal(getCfg().video.provider, 'minimax')

  const vox = await call('/models/slot', {
    method: 'POST',
    body: { slotId: 'voice.model', value: { engine: 'minimax', asrPrefer: 'cloud', asrModel: 'FunAudioLLM/SenseVoiceSmall' }, rev: vid.rev },
  })
  assert.equal(vox.ok, true)
  assert.equal(getCfg().voice.engine, 'minimax')
  assert.equal(getCfg().voice.minimax.apiKey, 'SECRET_MM_VOX')

  // 6) memory.vector.model 必须二次确认且保留 mode
  const vecNeed = await call('/models/slot', {
    method: 'POST',
    body: { slotId: 'memory.vector.model', value: { model: 'Qwen/Qwen3-Embedding-0.6B' }, rev: vox.rev },
  })
  assert.equal(vecNeed.ok, false)
  assert.equal(vecNeed.needAcknowledge, true)
  assert.equal(vecNeed.sideEffect, 'rebuild-index')

  const vecOk = await call('/models/slot', {
    method: 'POST',
    body: { slotId: 'memory.vector.model', value: { model: 'Qwen/Qwen3-Embedding-0.6B' }, rev: vox.rev, acknowledgeSideEffect: true },
  })
  assert.equal(vecOk.ok, true)
  assert.equal(getCfg().memory.vector.model, 'Qwen/Qwen3-Embedding-0.6B')
  assert.equal(getCfg().memory.vector.mode, 'local')

  // 7) 按会话例外增改删
  const ovAdd = await call('/models/overrides', {
    method: 'POST',
    body: { action: 'set', kind: 'group', id: '777888', provider: 'google', model: 'gemini-flash', effort: 'high', rev: vecOk.rev },
  })
  assert.equal(ovAdd.ok, true)
  assert.equal(ovAdd.overrides.groups.length, 1)
  assert.equal(ovAdd.overrides.groups[0].effort, 'high')

  const ovDel = await call('/models/overrides', {
    method: 'POST',
    body: { action: 'remove', kind: 'group', id: '777888', rev: ovAdd.rev },
  })
  assert.equal(ovDel.ok, true)
  assert.equal(ovDel.overrides.groups.length, 0)
})

test('整套方案：save、dryRun 预览、事务性校验、apply、微调识别、restore 撤销与 delete', async (t) => {
  const { call, getCfg } = await makeEnv(t)

  // 从当前配置保存「主力满血」
  const s1 = await call('/models/presets/save', {
    method: 'POST',
    body: { id: 'full-power', name: '主力满血', note: 'GPT-5 + Gemini 识图', fromCurrent: true },
  })
  assert.equal(s1.ok, true)
  assert.equal(s1.active.id, 'full-power')
  assert.equal(s1.active.matchState, 'exact')

  // 保存稀疏「日常省钱」方案（只管全局聊天和群聊默认，不碰识图模型）
  const s2 = await call('/models/presets/save', {
    method: 'POST',
    body: {
      id: 'daily-eco',
      name: '日常省钱',
      slots: {
        'chat.global': { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'low', vision: 'off' },
        'chat.groupDefault': { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'low' },
      },
    },
  })
  assert.equal(s2.ok, true)

  // dryRun 预览差异
  const preview = await call('/models/presets/apply', {
    method: 'POST',
    body: { id: 'daily-eco', dryRun: true, rev: s2.rev },
  })
  assert.equal(preview.ok, true)
  assert.equal(preview.dryRun, true)
  assert.equal(preview.changedCount, 1)
  assert.equal(preview.diffs[0].slotId, 'chat.global')
  assert.equal(getCfg().model.model, 'gpt-5')

  // 正式切换，校验稀疏语义保留了 chat.vision
  const applied = await call('/models/presets/apply', {
    method: 'POST',
    body: { id: 'daily-eco', rev: s2.rev },
  })
  assert.equal(applied.ok, true)
  assert.equal(applied.active.id, 'daily-eco')
  assert.equal(applied.active.matchState, 'exact')
  assert.equal(getCfg().model.model, 'deepseek-chat')
  assert.equal(getCfg().model.visionModel.model, 'gemini-flash')

  // 单改一个槽位 → active.matchState 变为 modified
  const tweaked = await call('/models/slot', {
    method: 'POST',
    body: { slotId: 'chat.global', value: { provider: 'google', model: 'gemini-flash', reasoningEffort: 'low' }, rev: applied.rev },
  })
  assert.equal(tweaked.ok, true)
  assert.equal(tweaked.active.id, 'daily-eco')
  assert.equal(tweaked.active.matchState, 'modified')
  assert.equal(tweaked.active.diffSlots.length, 1)

  // 按 previousSnapshot 撤销
  const restored = await call('/models/presets/restore', {
    method: 'POST',
    body: { snapshot: applied.previousSnapshot, rev: tweaked.rev },
  })
  assert.equal(restored.ok, true)
  assert.equal(getCfg().model.model, 'gpt-5')
  assert.equal(restored.active.id, 'full-power')
  assert.equal(restored.active.matchState, 'exact')

  // 包含失效模型的方案禁止保存
  const badPreset = await call('/models/presets/save', {
    method: 'POST',
    body: { id: 'broken', name: '坏方案', slots: { 'chat.global': { provider: 'nope', model: 'missing' } } },
  })
  assert.equal(badPreset.code, 400)

  // 删除方案
  const del = await call('/models/presets/delete', {
    method: 'POST',
    body: { id: 'daily-eco' },
  })
  assert.equal(del.ok, true)
  assert.equal(del.presets.length, 1)
})

test('POST /models/ping：测速成功与异常兜底', async (t) => {
  const { call, askCalls, setAskFail } = await makeEnv(t)

  const ok = await call('/models/ping', {
    method: 'POST',
    body: { provider: 'openai', model: 'gpt-5' },
  })
  assert.equal(ok.ok, true)
  assert.equal(typeof ok.ms, 'number')
  assert.equal(askCalls[0].allowDuringBudgetPause, true)
  assert.equal(askCalls[0].module, 'model-ping')

  setAskFail(true)
  const fail = await call('/models/ping', {
    method: 'POST',
    body: { provider: 'openai', model: 'gpt-5' },
  })
  assert.equal(fail.ok, false)
  assert.match(fail.message, /上游超时/)
})
