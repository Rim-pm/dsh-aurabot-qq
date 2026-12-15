// 全仓模型槽位注册表、单选调节、按会话例外与整套方案（Preset）原子切换接口。

import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const EFFORTS = new Set(['', 'low', 'high', 'max'])
const VISIONS = new Set(['auto', 'on', 'off'])
const IMAGEGEN_PROVIDERS = new Set(['openai', 'custom', 'minimax', 'codex'])
const VIDEO_PROVIDERS = new Set(['local', 'minimax', 'custom'])
const MINIMAX_VIDEO_MODELS = new Set(['MiniMax-H3', 'MiniMax-H3-Highspeed', 'MiniMax-H3-Lite', 'MiniMax-H3-Max'])
const VOICE_ENGINES = new Set(['auto', 'edge', 'windows', 'cosyvoice', 'gptsovits', 'volcano', 'breeze', 'minimax', 'http'])
const ASR_PREFERS = new Set(['qq', 'cloud'])
const PRESET_ID_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/
const CHAT_ID_NUM_RE = /^\d{4,20}$/
const MAX_PRESETS = 30

const isObj = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v))
const str = (v, max = 200) => (typeof v === 'string' ? v.trim().slice(0, max) : '')

function normSelection(raw, { withEffort = false, defaultEffort = '' } = {}) {
  const o = isObj(raw) ? raw : {}
  const provider = str(o.provider, 120)
  const model = str(o.model, 200)
  const effortRaw = str(o.reasoningEffort, 20)
  const reasoningEffort = EFFORTS.has(effortRaw) ? effortRaw : defaultEffort
  if (!provider || !model) {
    return withEffort
      ? { provider: '', model: '', reasoningEffort: defaultEffort }
      : { provider: '', model: '' }
  }
  return withEffort
    ? { provider, model, reasoningEffort: reasoningEffort || defaultEffort }
    : { provider, model }
}

function parseCombinedModel(raw, available = []) {
  const text = str(raw, 320)
  if (!text) return { provider: '', model: '' }
  if (Array.isArray(available) && available.length) {
    const exact = available.find((m) => `${m.provider}/${m.model}` === text)
    if (exact) return { provider: exact.provider, model: exact.model }
  }
  const idx = text.indexOf('/')
  if (idx <= 0 || idx === text.length - 1) return { provider: '', model: '' }
  return { provider: text.slice(0, idx).trim(), model: text.slice(idx + 1).trim() }
}

function normChatOverrides(raw) {
  const cm = isObj(raw?.chatModels) ? raw.chatModels : {}
  const normMap = (m) => {
    if (!isObj(m)) return {}
    const out = {}
    for (const [k, v] of Object.entries(m)) {
      const id = String(k).replace(/\D/g, '')
      const sel = normSelection(v, { withEffort: true, defaultEffort: '' })
      if (id && sel.provider && sel.model) out[id] = sel
    }
    return out
  }
  const efforts = {}
  if (isObj(raw?.chatEfforts)) {
    for (const [chatId, models] of Object.entries(raw.chatEfforts)) {
      if (!/^(private|group):\d+$/.test(chatId) || !isObj(models)) continue
      const entries = Object.entries(models).filter(([k, v]) => k.startsWith('["') && typeof v === 'string' && EFFORTS.has(v) && v)
      if (entries.length) efforts[chatId] = Object.fromEntries(entries)
    }
  }
  return { privates: normMap(cm.privates), groups: normMap(cm.groups), efforts }
}

function cloneExt(cur, id) {
  const ext = isObj(cur?.ext) ? cur.ext : {}
  const curMod = isObj(ext[id]) ? ext[id] : {}
  return { ext, curMod }
}

function updateVectorPreservingMode(cur, nextModel) {
  const mem = isObj(cur?.memory) ? cur.memory : {}
  const vec = isObj(mem.vector) ? mem.vector : {}
  const nextVec = { ...vec, model: nextModel }
  // 显式保留 vector.mode，避免不可枚举属性丢失把本地向量误判回在线服务。
  if (vec.modeExplicit === true && vec.mode) nextVec.mode = vec.mode
  return { ...cur, memory: { ...mem, vector: nextVec } }
}

function readJsonSafe(file, fallback) {
  try {
    if (!existsSync(file)) return fallback
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

function writeJsonAtomic(file, data) {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8')
  renameSync(tmp, file)
}

function hasDshModel(available, provider, model) {
  if (!provider && !model) return true
  if (!provider || !model) return false
  if (!Array.isArray(available) || available.length === 0) return true
  return available.some((m) => m.provider === provider && m.model === model)
}

/** 声明式全仓模型槽位定义。 */
function createSlotDefs(api) {
  const dshSlot = ({
    id, group, groupLabel, label, description,
    installed = () => true, supportsEffort = false, supportsVision = false,
    defaultEffort = '', read, write,
  }) => ({
    id,
    group,
    groupLabel,
    label,
    description,
    kind: 'dsh',
    installed,
    allowEmpty: true,
    supportsEffort,
    supportsVision,
    sideEffect: null,
    read,
    normalizeForCompare: (v) => {
      const sel = normSelection(v, { withEffort: supportsEffort, defaultEffort })
      if (!supportsVision) return sel
      const vis = VISIONS.has(v?.vision) ? v.vision : 'auto'
      return { ...sel, vision: vis }
    },
    validate: (v, { available, current }) => {
      if (!isObj(v)) return { ok: false, message: '槽位值必须是对象' }
      const provider = str(v.provider, 120)
      const model = str(v.model, 200)
      if ((provider && !model) || (!provider && model)) {
        return { ok: false, message: 'provider 与 model 必须同时填写或同时清空' }
      }
      if (provider && model && !hasDshModel(available, provider, model)) {
        return { ok: false, message: `模型不可用：${provider}/${model}` }
      }
      let reasoningEffort = defaultEffort
      if (supportsEffort) {
        const eff = v.reasoningEffort === undefined
          ? (current?.reasoningEffort ?? defaultEffort)
          : str(v.reasoningEffort, 20)
        if (!EFFORTS.has(eff)) return { ok: false, message: '思考强度仅支持留空、low、high 或 max' }
        reasoningEffort = eff || defaultEffort
      }
      const out = supportsEffort ? { provider, model, reasoningEffort } : { provider, model }
      if (supportsVision) {
        const vis = v.vision === undefined ? (current?.vision || 'auto') : v.vision
        if (!VISIONS.has(vis)) return { ok: false, message: 'vision 仅支持 auto、on 或 off' }
        out.vision = vis
      }
      return { ok: true, value: out }
    },
    write,
  })

  return [
    dshSlot({
      id: 'chat.global',
      group: 'chat',
      groupLabel: '核心聊天',
      label: '全局聊天模型',
      description: '私聊与群聊未单独指定时的默认对话模型',
      supportsEffort: true,
      supportsVision: true,
      defaultEffort: 'low',
      read: (cfg) => {
        const sel = normSelection(cfg?.model, { withEffort: true, defaultEffort: 'low' })
        const vision = VISIONS.has(cfg?.model?.vision) ? cfg.model.vision : 'auto'
        return { ...sel, vision }
      },
      write: (cur, val) => ({
        ...cur,
        model: {
          ...(cur.model || {}),
          provider: val.provider,
          model: val.model,
          reasoningEffort: val.reasoningEffort || 'low',
          vision: val.vision || 'auto',
        },
      }),
    }),
    dshSlot({
      id: 'chat.vision',
      group: 'chat',
      groupLabel: '核心聊天',
      label: '独立识图模型',
      description: '留空则跟随聊天模型；填写后图片先交由该模型描述',
      supportsEffort: true,
      defaultEffort: 'low',
      read: (cfg) => {
        const sel = normSelection(cfg?.model?.visionModel, { withEffort: false })
        const eff = str(cfg?.model?.visionReasoningEffort, 20)
        return {
          ...sel,
          reasoningEffort: EFFORTS.has(eff) && eff ? eff : 'low',
        }
      },
      write: (cur, val) => ({
        ...cur,
        model: {
          ...(cur.model || {}),
          visionModel: val.provider && val.model
            ? { provider: val.provider, model: val.model }
            : { provider: '', model: '' },
          visionReasoningEffort: val.reasoningEffort || 'low',
        },
      }),
    }),
    dshSlot({
      id: 'chat.privateDefault',
      group: 'chat',
      groupLabel: '核心聊天',
      label: '私聊默认模型',
      description: '所有私聊优先使用的模型（未设单人例外时生效）',
      supportsEffort: true,
      defaultEffort: '',
      read: (cfg) => normSelection(cfg?.chatModels?.privateDefault, { withEffort: true, defaultEffort: '' }),
      write: (cur, val) => ({
        ...cur,
        chatModels: {
          ...(cur.chatModels || {}),
          privateDefault: val,
        },
      }),
    }),
    dshSlot({
      id: 'chat.groupDefault',
      group: 'chat',
      groupLabel: '核心聊天',
      label: '群聊默认模型',
      description: '所有群聊优先使用的模型（未设单群例外时生效）',
      supportsEffort: true,
      defaultEffort: '',
      read: (cfg) => normSelection(cfg?.chatModels?.groupDefault, { withEffort: true, defaultEffort: '' }),
      write: (cur, val) => ({
        ...cur,
        chatModels: {
          ...(cur.chatModels || {}),
          groupDefault: val,
        },
      }),
    }),
    dshSlot({
      id: 'budget.fallback',
      group: 'budget',
      groupLabel: '预算护栏',
      label: '预算预警兜底模型',
      description: '触发月预算预警或硬熔断时自动切换的省钱模型',
      supportsEffort: true,
      defaultEffort: 'low',
      read: (cfg) => normSelection(cfg?.budget?.fallbackModel, { withEffort: true, defaultEffort: 'low' }),
      write: (cur, val) => ({
        ...cur,
        budget: {
          ...(cur.budget || {}),
          fallbackModel: {
            provider: val.provider,
            model: val.model,
            reasoningEffort: val.reasoningEffort || 'low',
          },
        },
      }),
    }),
    dshSlot({
      id: 'stickers.caption',
      group: 'modules',
      groupLabel: '功能模块',
      label: '表情包起名模型',
      description: '收表情时生成备注与标签的视觉模型（留空跟随聊天模型）',
      installed: (cfg) => Boolean(api.has?.('stickers') || cfg?.stickers),
      read: (cfg) => normSelection(cfg?.stickers?.captionModel),
      write: (cur, val) => ({
        ...cur,
        stickers: { ...(cur.stickers || {}), captionModel: val },
      }),
    }),
    dshSlot({
      id: 'personaLook.vision',
      group: 'modules',
      groupLabel: '功能模块',
      label: '人设外貌识图模型',
      description: '解析参考图外貌描述所用模型（留空跟随聊天模型）',
      read: (cfg) => normSelection(cfg?.personaLook?.visionModel),
      write: (cur, val) => ({
        ...cur,
        personaLook: { ...(cur.personaLook || {}), visionModel: val },
      }),
    }),
    dshSlot({
      id: 'purpose.scoring',
      group: 'modules',
      groupLabel: '功能模块',
      label: '目的引擎打分模型',
      description: '目的引擎对候选素材打分使用的模型',
      installed: (cfg) => Boolean(api.has?.('purpose') || cfg?.ext?.purpose),
      supportsEffort: true,
      defaultEffort: '',
      read: (cfg) => normSelection(cfg?.ext?.purpose?.scoringModel, { withEffort: true, defaultEffort: '' }),
      write: (cur, val) => {
        const { ext, curMod } = cloneExt(cur, 'purpose')
        return {
          ...cur,
          ext: { ...ext, purpose: { ...curMod, scoringModel: val } },
        }
      },
    }),
    dshSlot({
      id: 'videoUnderstand.visualDsh',
      group: 'modules',
      groupLabel: '功能模块',
      label: '视频理解（DSH 通道）',
      description: '视频抽帧理解的 DSH 模型覆盖（留空跟随默认模型）',
      installed: (cfg) => Boolean(api.has?.('video-understand') || cfg?.ext?.['video-understand']),
      read: (cfg, available) => parseCombinedModel(cfg?.ext?.['video-understand']?.visualDshModel, available),
      write: (cur, val) => {
        const { ext, curMod } = cloneExt(cur, 'video-understand')
        return {
          ...cur,
          ext: {
            ...ext,
            'video-understand': {
              ...curMod,
              visualDshModel: val.provider && val.model ? `${val.provider}/${val.model}` : '',
            },
          },
        }
      },
    }),
    dshSlot({
      id: 'biliGzr.browse',
      group: 'extensions',
      groupLabel: '扩展模块',
      label: 'B 站观察者 · 刷站模型',
      description: 'B 站观察者独立浏览会话使用的模型（留空跟随默认）',
      installed: (cfg) => Boolean(api.has?.('bili-gzr') || cfg?.ext?.['bili-gzr']),
      read: (cfg) => normSelection(cfg?.ext?.['bili-gzr']?.browseModel),
      write: (cur, val) => {
        const { ext, curMod } = cloneExt(cur, 'bili-gzr')
        return {
          ...cur,
          ext: { ...ext, 'bili-gzr': { ...curMod, browseModel: val } },
        }
      },
    }),
    dshSlot({
      id: 'biliGzr.aiFilter',
      group: 'extensions',
      groupLabel: '扩展模块',
      label: 'B 站观察者 · AI 筛选模型',
      description: 'B 站观察者筛选内容质量使用的模型（留空跟随默认）',
      installed: (cfg) => Boolean(api.has?.('bili-gzr') || cfg?.ext?.['bili-gzr']),
      read: (cfg) => normSelection(cfg?.ext?.['bili-gzr']?.aiFilterModel),
      write: (cur, val) => {
        const { ext, curMod } = cloneExt(cur, 'bili-gzr')
        return {
          ...cur,
          ext: { ...ext, 'bili-gzr': { ...curMod, aiFilterModel: val } },
        }
      },
    }),
    // ---- B 类：非 DSH 独立服务与多模态模型（严格脱敏，仅读写引擎与模型名） ----
    {
      id: 'imageGen.model',
      group: 'media',
      groupLabel: '多模态服务',
      label: '生图引擎与模型',
      description: '切换生图通道及模型名（不含密钥与服务地址）',
      kind: 'external',
      installed: (cfg) => Boolean(api.has?.('imagegen') || cfg?.imageGen),
      allowEmpty: true,
      supportsEffort: false,
      supportsVision: false,
      sideEffect: null,
      read: (cfg) => {
        const g = isObj(cfg?.imageGen) ? cfg.imageGen : {}
        const fallbacks = (Array.isArray(g.fallbacks) ? g.fallbacks : [])
          .map((f) => ({
            id: str(f?.id, 100),
            provider: f?.provider === 'codex' ? 'codex' : 'openai',
            model: str(f?.model, 200),
          }))
          .filter((f) => f.id)
        return {
          enabled: Boolean(g.enabled),
          provider: IMAGEGEN_PROVIDERS.has(g.provider) ? g.provider : 'openai',
          model: str(g.model, 200),
          codexModel: str(g.codex?.model, 200) || 'gpt-image-2',
          minimaxModel: str(g.minimax?.model, 200) || 'MiniMax-H3-Image',
          fallbackEnabled: Boolean(g.fallbackEnabled),
          fallbacks,
        }
      },
      normalizeForCompare: (v) => ({
        provider: IMAGEGEN_PROVIDERS.has(v?.provider) ? v.provider : 'openai',
        model: str(v?.model, 200),
        codexModel: str(v?.codexModel, 200) || 'gpt-image-2',
        minimaxModel: str(v?.minimaxModel, 200) || 'MiniMax-H3-Image',
        fallbackEnabled: Boolean(v?.fallbackEnabled),
      }),
      validate: (v, { current }) => {
        if (!isObj(v)) return { ok: false, message: '生图模型配置必须是对象' }
        const provider = v.provider === undefined ? current.provider : str(v.provider, 40)
        if (!IMAGEGEN_PROVIDERS.has(provider)) {
          return { ok: false, message: 'imageGen.provider 仅支持 openai、custom、minimax 或 codex' }
        }
        const model = v.model === undefined ? current.model : str(v.model, 200)
        const codexModel = v.codexModel === undefined ? current.codexModel : (str(v.codexModel, 200) || 'gpt-image-2')
        const minimaxModel = v.minimaxModel === undefined ? current.minimaxModel : (str(v.minimaxModel, 200) || 'MiniMax-H3-Image')
        if (v.fallbackEnabled !== undefined && typeof v.fallbackEnabled !== 'boolean') {
          return { ok: false, message: 'fallbackEnabled 必须是布尔值' }
        }
        const fallbackEnabled = v.fallbackEnabled === undefined ? current.fallbackEnabled : v.fallbackEnabled
        return { ok: true, value: { provider, model, codexModel, minimaxModel, fallbackEnabled } }
      },
      write: (cur, val) => {
        const g = isObj(cur.imageGen) ? cur.imageGen : {}
        return {
          ...cur,
          imageGen: {
            ...g,
            provider: val.provider,
            model: val.model,
            fallbackEnabled: val.fallbackEnabled,
            codex: { ...(g.codex || {}), model: val.codexModel },
            minimax: { ...(g.minimax || {}), model: val.minimaxModel },
          },
        }
      },
    },
    {
      id: 'video.model',
      group: 'media',
      groupLabel: '多模态服务',
      label: '生视频引擎与模型',
      description: '切换本地 / MiniMax / 自定义生视频引擎与模型',
      kind: 'external',
      installed: (cfg) => Boolean(api.has?.('video') || cfg?.video),
      allowEmpty: false,
      supportsEffort: false,
      supportsVision: false,
      sideEffect: null,
      read: (cfg) => {
        const v = isObj(cfg?.video) ? cfg.video : {}
        return {
          provider: VIDEO_PROVIDERS.has(v.provider) ? v.provider : 'local',
          minimaxModel: MINIMAX_VIDEO_MODELS.has(v.minimax?.model) ? v.minimax.model : 'MiniMax-H3',
        }
      },
      normalizeForCompare: (v) => ({
        provider: VIDEO_PROVIDERS.has(v?.provider) ? v.provider : 'local',
        minimaxModel: MINIMAX_VIDEO_MODELS.has(v?.minimaxModel) ? v.minimaxModel : 'MiniMax-H3',
      }),
      validate: (v, { current }) => {
        if (!isObj(v)) return { ok: false, message: '生视频模型配置必须是对象' }
        const provider = v.provider === undefined ? current.provider : str(v.provider, 40)
        if (!VIDEO_PROVIDERS.has(provider)) {
          return { ok: false, message: 'video.provider 仅支持 local、minimax 或 custom' }
        }
        const minimaxModel = v.minimaxModel === undefined ? current.minimaxModel : str(v.minimaxModel, 80)
        if (!MINIMAX_VIDEO_MODELS.has(minimaxModel)) {
          return { ok: false, message: `MiniMax 视频模型仅支持：${[...MINIMAX_VIDEO_MODELS].join('、')}` }
        }
        return { ok: true, value: { provider, minimaxModel } }
      },
      write: (cur, val) => {
        const v = isObj(cur.video) ? cur.video : {}
        return {
          ...cur,
          video: {
            ...v,
            provider: val.provider,
            minimax: { ...(v.minimax || {}), model: val.minimaxModel },
          },
        }
      },
    },
    {
      id: 'voice.model',
      group: 'media',
      groupLabel: '多模态服务',
      label: '语音合成与识别模型',
      description: '切换 TTS 引擎、云端合成模型与云端 ASR 识别模型',
      kind: 'external',
      installed: (cfg) => Boolean(api.has?.('voice') || cfg?.voice),
      allowEmpty: false,
      supportsEffort: false,
      supportsVision: false,
      sideEffect: null,
      read: (cfg) => {
        const v = isObj(cfg?.voice) ? cfg.voice : {}
        return {
          engine: VOICE_ENGINES.has(v.engine) ? v.engine : 'auto',
          minimaxModel: str(v.minimax?.model, 120) || 'speech-2.8-turbo',
          breezeModel: str(v.breeze?.model, 120) || 'breeze-tts-2',
          asrModel: str(v.asrApi?.model, 200),
          asrPrefer: ASR_PREFERS.has(v.asrApi?.prefer) ? v.asrApi.prefer : 'qq',
        }
      },
      normalizeForCompare: (v) => ({
        engine: VOICE_ENGINES.has(v?.engine) ? v.engine : 'auto',
        minimaxModel: str(v?.minimaxModel, 120) || 'speech-2.8-turbo',
        breezeModel: str(v?.breezeModel, 120) || 'breeze-tts-2',
        asrModel: str(v?.asrModel, 200),
        asrPrefer: ASR_PREFERS.has(v?.asrPrefer) ? v.asrPrefer : 'qq',
      }),
      validate: (v, { current }) => {
        if (!isObj(v)) return { ok: false, message: '语音模型配置必须是对象' }
        const engine = v.engine === undefined ? current.engine : str(v.engine, 40)
        if (!VOICE_ENGINES.has(engine)) return { ok: false, message: `不支持的语音引擎：${engine}` }
        const asrPrefer = v.asrPrefer === undefined ? current.asrPrefer : str(v.asrPrefer, 20)
        if (!ASR_PREFERS.has(asrPrefer)) return { ok: false, message: 'asrPrefer 仅支持 qq 或 cloud' }
        const minimaxModel = v.minimaxModel === undefined ? current.minimaxModel : (str(v.minimaxModel, 120) || 'speech-2.8-turbo')
        const breezeModel = v.breezeModel === undefined ? current.breezeModel : (str(v.breezeModel, 120) || 'breeze-tts-2')
        const asrModel = v.asrModel === undefined ? current.asrModel : str(v.asrModel, 200)
        return { ok: true, value: { engine, minimaxModel, breezeModel, asrModel, asrPrefer } }
      },
      write: (cur, val) => {
        const v = isObj(cur.voice) ? cur.voice : {}
        return {
          ...cur,
          voice: {
            ...v,
            engine: val.engine,
            minimax: { ...(v.minimax || {}), model: val.minimaxModel },
            breeze: { ...(v.breeze || {}), model: val.breezeModel },
            asrApi: { ...(v.asrApi || {}), model: val.asrModel, prefer: val.asrPrefer },
          },
        }
      },
    },
    {
      id: 'memory.rerank.model',
      group: 'retrieval',
      groupLabel: '记忆检索',
      label: '记忆精排模型',
      description: '记忆召回候选二次打分（Rerank）开关与模型名',
      kind: 'external',
      installed: (cfg) => Boolean(api.has?.('memory') || cfg?.memory),
      allowEmpty: false,
      supportsEffort: false,
      supportsVision: false,
      sideEffect: null,
      read: (cfg) => {
        const r = isObj(cfg?.memory?.rerank) ? cfg.memory.rerank : {}
        return {
          enabled: Boolean(r.enabled),
          model: str(r.model, 200) || 'BAAI/bge-reranker-v2-m3',
        }
      },
      normalizeForCompare: (v) => ({
        enabled: Boolean(v?.enabled),
        model: str(v?.model, 200) || 'BAAI/bge-reranker-v2-m3',
      }),
      validate: (v, { current }) => {
        if (!isObj(v)) return { ok: false, message: '精排模型配置必须是对象' }
        if (v.enabled !== undefined && typeof v.enabled !== 'boolean') {
          return { ok: false, message: 'enabled 必须是布尔值' }
        }
        const enabled = v.enabled === undefined ? current.enabled : v.enabled
        const model = v.model === undefined ? current.model : (str(v.model, 200) || 'BAAI/bge-reranker-v2-m3')
        return { ok: true, value: { enabled, model } }
      },
      write: (cur, val) => {
        const mem = isObj(cur.memory) ? cur.memory : {}
        return {
          ...cur,
          memory: {
            ...mem,
            rerank: { ...(mem.rerank || {}), enabled: val.enabled, model: val.model },
          },
        }
      },
    },
    {
      id: 'memory.vector.model',
      group: 'retrieval',
      groupLabel: '记忆检索',
      label: '记忆向量模型',
      description: '修改向量模型会清空并重建全部记忆向量索引',
      kind: 'external',
      installed: (cfg) => Boolean(api.has?.('memory') || cfg?.memory),
      allowEmpty: true,
      supportsEffort: false,
      supportsVision: false,
      sideEffect: 'rebuild-index',
      read: (cfg) => {
        const vec = isObj(cfg?.memory?.vector) ? cfg.memory.vector : {}
        return {
          enabled: Boolean(vec.enabled),
          mode: vec.mode || (vec.baseUrl ? 'remote' : 'local'),
          provider: str(vec.provider, 40) || 'siliconflow',
          model: str(vec.model, 200),
        }
      },
      normalizeForCompare: (v) => ({ model: str(v?.model, 200) }),
      validate: (v, { current, acknowledgeSideEffect }) => {
        if (!isObj(v)) return { ok: false, message: '向量模型配置必须是对象' }
        const model = v.model === undefined ? current.model : str(v.model, 200)
        if (model !== current.model && acknowledgeSideEffect !== true) {
          return {
            ok: false,
            code: 400,
            needAcknowledge: true,
            sideEffect: 'rebuild-index',
            message: '切换向量模型会清空并重建全量记忆向量索引，请二次确认后提交',
          }
        }
        return { ok: true, value: { model } }
      },
      write: (cur, val) => updateVectorPreservingMode(cur, val.model),
    },
    {
      id: 'videoUnderstand.channelB',
      group: 'modules',
      groupLabel: '功能模块',
      label: '视频理解（第三方通道）',
      description: '视频理解外部 OpenAI 兼容通道的视觉、ASR 与原生模型名',
      kind: 'external',
      installed: (cfg) => Boolean(api.has?.('video-understand') || cfg?.ext?.['video-understand']),
      allowEmpty: true,
      supportsEffort: false,
      supportsVision: false,
      sideEffect: null,
      read: (cfg) => {
        const vu = isObj(cfg?.ext?.['video-understand']) ? cfg.ext['video-understand'] : {}
        return {
          visualModel: str(vu.visualModel, 200),
          asrModel: str(vu.asrModel, 200),
          nativeModel: str(vu.nativeModel, 200),
        }
      },
      normalizeForCompare: (v) => ({
        visualModel: str(v?.visualModel, 200),
        asrModel: str(v?.asrModel, 200),
        nativeModel: str(v?.nativeModel, 200),
      }),
      validate: (v, { current }) => {
        if (!isObj(v)) return { ok: false, message: '视频理解通道 B 模型配置必须是对象' }
        return {
          ok: true,
          value: {
            visualModel: v.visualModel === undefined ? current.visualModel : str(v.visualModel, 200),
            asrModel: v.asrModel === undefined ? current.asrModel : str(v.asrModel, 200),
            nativeModel: v.nativeModel === undefined ? current.nativeModel : str(v.nativeModel, 200),
          },
        }
      },
      write: (cur, val) => {
        const { ext, curMod } = cloneExt(cur, 'video-understand')
        return {
          ...cur,
          ext: {
            ...ext,
            'video-understand': {
              ...curMod,
              visualModel: val.visualModel,
              asrModel: val.asrModel,
              nativeModel: val.nativeModel,
            },
          },
        }
      },
    },
  ]
}

export function mountModelRoutes(kit, api, { usageCtrl, dataRoot, now = Date.now } = {}) {
  const { open, openWrite, readBody, query } = kit
  const cfgOf = () => api.config?.() || {}
  const slots = createSlotDefs(api)
  const slotMap = new Map(slots.map((s) => [s.id, s]))
  const presetsFile = () => {
    if (typeof api.dataDir === 'function') return api.dataDir('model-presets.json')
    return join(dataRoot || process.cwd(), 'modules-data', 'mobile-console', 'model-presets.json')
  }

  const loadStore = () => {
    const raw = readJsonSafe(presetsFile(), {})
    const list = Array.isArray(raw?.presets) ? raw.presets : []
    return {
      version: 1,
      activeId: typeof raw?.activeId === 'string' ? raw.activeId : '',
      presets: list.filter((p) => isObj(p) && typeof p.id === 'string' && isObj(p.slots)),
    }
  }

  const saveStore = (store) => {
    writeJsonAtomic(presetsFile(), {
      version: 1,
      activeId: String(store.activeId || ''),
      presets: store.presets,
    })
  }

  const listAvailableModels = async ({ refresh = false } = {}) => {
    if (refresh) {
      try {
        const llmLib = api.lib?.('core/llm.js')
        llmLib?.clearReasoningCache?.()
        llmLib?.clearVisionCache?.()
      } catch {}
    }
    if (typeof api?.core?.listModels !== 'function') return []
    try {
      const list = await api.core.listModels()
      return Array.isArray(list) ? list : []
    } catch {
      return []
    }
  }

  const readDshDefault = () => {
    if (typeof api?.core?.defaultModel !== 'function') return null
    try {
      const d = api.core.defaultModel()
      return d && d.provider && d.model ? { provider: String(d.provider), model: String(d.model) } : null
    } catch {
      return null
    }
  }

  const readBudgetState = () => {
    if (usageCtrl && typeof usageCtrl.getBudgetState === 'function') return usageCtrl.getBudgetState()
    return { enabled: false, level: 'off', degradeModel: false, fallbackModel: null }
  }

  const computeRev = (cfg = cfgOf(), available = []) => {
    const state = {
      slots: Object.fromEntries(slots.map((s) => [s.id, s.normalizeForCompare(s.read(cfg, available))])),
      overrides: normChatOverrides(cfg),
    }
    return 'sha1:' + createHash('sha1').update(JSON.stringify(state)).digest('hex').slice(0, 16)
  }

  const buildOverridesView = (cfg) => {
    const ov = normChatOverrides(cfg)
    const ownerQQ = String(cfg?.ownerQQ || '')
    const effortOf = (chatId, sel) => {
      if (!sel.provider || !sel.model) return ''
      return ov.efforts[chatId]?.[JSON.stringify([sel.provider, sel.model])] || ''
    }
    return {
      privates: Object.entries(ov.privates).map(([id, sel]) => ({
        id,
        label: ownerQQ && id === ownerQQ ? '主人私聊' : `私聊 ${id.slice(-4)}`,
        ...sel,
        effort: effortOf(`private:${id}`, sel),
      })),
      groups: Object.entries(ov.groups).map(([id, sel]) => ({
        id,
        label: `群 ${id.slice(-4)}`,
        ...sel,
        effort: effortOf(`group:${id}`, sel),
      })),
      efforts: ov.efforts,
    }
  }

  const buildSlotsView = (cfg, available, budget, dshDefault) => {
    const globalCfg = slotMap.get('chat.global').read(cfg, available)
    const baseGlobal = globalCfg.provider && globalCfg.model
      ? { provider: globalCfg.provider, model: globalCfg.model, reasoningEffort: globalCfg.reasoningEffort || 'low' }
      : (dshDefault ? { provider: dshDefault.provider, model: dshDefault.model, reasoningEffort: globalCfg.reasoningEffort || 'low' } : null)
    const fb = budget?.fallbackModel
    const budgetActive = Boolean(
      budget?.degradeModel
      && fb?.provider
      && fb?.model
      && (!available.length || hasDshModel(available, fb.provider, fb.model)),
    )
    const effectiveGlobal = budgetActive
      ? { provider: fb.provider, model: fb.model, reasoningEffort: fb.reasoningEffort || 'low' }
      : baseGlobal

    return slots.map((def) => {
      const configured = def.read(cfg, available)
      const item = {
        id: def.id,
        group: def.group,
        groupLabel: def.groupLabel,
        label: def.label,
        description: def.description,
        kind: def.kind,
        installed: Boolean(def.installed(cfg)),
        allowEmpty: def.allowEmpty,
        supportsEffort: def.supportsEffort,
        supportsVision: def.supportsVision,
        sideEffect: def.sideEffect,
        configured,
      }
      if (def.id === 'chat.global') {
        item.effective = effectiveGlobal
        item.overriddenByBudget = budgetActive
      } else if (def.id === 'chat.vision') {
        item.effective = configured.provider && configured.model ? configured : effectiveGlobal
        item.overriddenByBudget = !configured.provider && budgetActive
      } else if (def.id === 'chat.privateDefault' || def.id === 'chat.groupDefault') {
        const own = configured.provider && configured.model
          ? { ...configured, reasoningEffort: configured.reasoningEffort || globalCfg.reasoningEffort || 'low' }
          : effectiveGlobal
        item.effective = budgetActive ? effectiveGlobal : own
        item.overriddenByBudget = budgetActive
      }
      return item
    })
  }

  const diffPresetAgainst = (preset, cfg, available) => {
    const diffs = []
    for (const [slotId, targetRaw] of Object.entries(preset.slots || {})) {
      const def = slotMap.get(slotId)
      if (!def) continue
      const before = def.normalizeForCompare(def.read(cfg, available))
      const after = def.normalizeForCompare(targetRaw)
      if (JSON.stringify(before) !== JSON.stringify(after)) {
        diffs.push({ slotId, label: def.label, before, after })
      }
    }
    if (preset.includeOverrides && isObj(preset.overrides)) {
      const curOv = normChatOverrides(cfg)
      const targetOv = normChatOverrides({ chatModels: preset.overrides, chatEfforts: preset.overrides.efforts })
      if (JSON.stringify(curOv) !== JSON.stringify(targetOv)) {
        diffs.push({ slotId: 'chat.overrides', label: '按聊天例外模型', before: curOv, after: targetOv })
      }
    }
    return diffs
  }

  const evaluatePresets = (store, cfg, available) => {
    const presets = store.presets.map((p) => {
      const diffs = diffPresetAgainst(p, cfg, available)
      return {
        ...p,
        slotCount: Object.keys(p.slots || {}).length,
        matched: diffs.length === 0,
        diffCount: diffs.length,
        diffs,
      }
    })
    const byId = new Map(presets.map((p) => [p.id, p]))
    const cur = byId.get(store.activeId)
    let active
    if (cur && cur.matched) {
      active = { id: cur.id, name: cur.name, matchState: 'exact', diffSlots: [] }
    } else if (cur && !cur.matched) {
      active = { id: cur.id, name: cur.name, matchState: 'modified', diffSlots: cur.diffs }
    } else {
      const hit = presets.find((p) => p.matched)
      active = hit
        ? { id: hit.id, name: hit.name, matchState: 'exact', diffSlots: [] }
        : { id: '', name: '', matchState: 'custom', diffSlots: [] }
    }
    return { presets, active }
  }

  const buildOverviewPayload = async ({ refresh = false } = {}) => {
    const cfg = cfgOf()
    const available = await listAvailableModels({ refresh })
    const dshDefault = readDshDefault()
    const budget = readBudgetState()
    const store = loadStore()
    const { presets, active } = evaluatePresets(store, cfg, available)
    return {
      ok: true,
      rev: computeRev(cfg, available),
      dshDefault,
      budget: {
        enabled: Boolean(budget.enabled),
        level: budget.level || 'off',
        degradeModel: Boolean(budget.degradeModel),
        fallbackModel: budget.fallbackModel || null,
      },
      availableModels: available,
      slots: buildSlotsView(cfg, available, budget, dshDefault),
      overrides: buildOverridesView(cfg),
      presets,
      active,
    }
  }

  const validateSlotUpdates = (entries, cfg, available, acknowledgeSideEffect) => {
    const updates = []
    for (const [slotId, rawVal] of entries) {
      const def = slotMap.get(slotId)
      if (!def) return { ok: false, code: 400, message: `未知模型槽位：${slotId}` }
      const current = def.normalizeForCompare(def.read(cfg, available))
      const check = def.validate(rawVal, { available, current, acknowledgeSideEffect })
      if (!check.ok) {
        return {
          ok: false,
          code: check.code || 400,
          ...(check.needAcknowledge ? { needAcknowledge: true, sideEffect: check.sideEffect } : {}),
          message: check.message,
          slotId,
        }
      }
      updates.push({ def, value: check.value, current })
    }
    return { ok: true, updates }
  }

  open('/models/overview', async (req) => {
    const q = query(req)
    return buildOverviewPayload({ refresh: q.refresh === '1' || q.refresh === 'true' })
  })

  openWrite('/models/slot', async (req) => {
    const b = await readBody(req)
    if (!isObj(b)) return { ok: false, code: 400, message: '请求体必须是 JSON 对象' }
    const slotId = str(b.slotId, 80)
    const def = slotMap.get(slotId)
    if (!def) return { ok: false, code: 400, message: `未知模型槽位：${slotId || '（空）'}` }
    const available = await listAvailableModels()
    const cfg = cfgOf()
    const curRev = computeRev(cfg, available)
    if (b.rev !== undefined && b.rev !== null && String(b.rev) !== '' && String(b.rev) !== curRev) {
      return { ok: false, code: 409, message: '模型配置已被修改，请刷新后再试', rev: curRev }
    }
    const check = validateSlotUpdates([[slotId, b.value]], cfg, available, b.acknowledgeSideEffect === true)
    if (!check.ok) return check
    if (typeof api.setConfig !== 'function') return { ok: false, code: 500, message: '当前宿主不支持修改配置' }

    const [{ value }] = check.updates
    const updatedCfg = api.setConfig((cur) => def.write(isObj(cur) ? cur : {}, value)) || cfgOf()
    api.log?.info?.(`手机端调整模型槽位 ${slotId} → ${JSON.stringify(value)}`)

    const budget = readBudgetState()
    const dshDefault = readDshDefault()
    const store = loadStore()
    const { active } = evaluatePresets(store, updatedCfg, available)
    const updatedSlot = buildSlotsView(updatedCfg, available, budget, dshDefault).find((s) => s.id === slotId)
    return {
      ok: true,
      slot: updatedSlot,
      rev: computeRev(updatedCfg, available),
      active,
      budget: {
        enabled: Boolean(budget.enabled),
        level: budget.level || 'off',
        degradeModel: Boolean(budget.degradeModel),
        fallbackModel: budget.fallbackModel || null,
      },
      message: `已更新「${def.label}」`,
    }
  }, { max: 20, bucket: 'models:slot' })

  openWrite('/models/overrides', async (req) => {
    const b = await readBody(req)
    if (!isObj(b)) return { ok: false, code: 400, message: '请求体必须是 JSON 对象' }
    const action = str(b.action, 20)
    const kind = str(b.kind, 20)
    const id = str(b.id, 30)
    if (!['set', 'remove', 'setEffort'].includes(action)) {
      return { ok: false, code: 400, message: 'action 仅支持 set、remove 或 setEffort' }
    }
    if (kind !== 'private' && kind !== 'group') {
      return { ok: false, code: 400, message: 'kind 仅支持 private 或 group' }
    }
    if (!CHAT_ID_NUM_RE.test(id)) {
      return { ok: false, code: 400, message: '聊天 ID 必须是 4~20 位数字' }
    }
    const available = await listAvailableModels()
    const cfg = cfgOf()
    const curRev = computeRev(cfg, available)
    if (b.rev !== undefined && b.rev !== null && String(b.rev) !== '' && String(b.rev) !== curRev) {
      return { ok: false, code: 409, message: '模型配置已被修改，请刷新后再试', rev: curRev }
    }

    const field = kind === 'private' ? 'privates' : 'groups'
    const chatKey = `${kind}:${id}`
    let sel = null
    let effortVal = undefined

    if (action === 'set') {
      const provider = str(b.provider, 120)
      const model = str(b.model, 200)
      const effort = b.reasoningEffort === undefined ? '' : str(b.reasoningEffort, 20)
      if (!provider || !model) return { ok: false, code: 400, message: 'provider 与 model 不能为空' }
      if (!hasDshModel(available, provider, model)) return { ok: false, code: 400, message: `模型不可用：${provider}/${model}` }
      if (!EFFORTS.has(effort)) return { ok: false, code: 400, message: '思考强度仅支持留空、low、high 或 max' }
      sel = { provider, model, reasoningEffort: effort }
      if (b.effort !== undefined) {
        const ef = str(b.effort, 20)
        if (!EFFORTS.has(ef)) return { ok: false, code: 400, message: 'effort 仅支持留空、low、high 或 max' }
        effortVal = ef
      }
    } else if (action === 'setEffort') {
      const ef = b.effort === undefined ? '' : str(b.effort, 20)
      if (!EFFORTS.has(ef)) return { ok: false, code: 400, message: 'effort 仅支持留空、low、high 或 max' }
      effortVal = ef
      const provider = str(b.provider, 120)
      const model = str(b.model, 200)
      const existing = cfg?.chatModels?.[field]?.[id]
      const target = provider && model
        ? { provider, model }
        : (existing?.provider && existing?.model
          ? existing
          : normSelection(cfg?.model, { withEffort: false }))
      if (!target?.provider || !target?.model) {
        return { ok: false, code: 400, message: '请先指定要设置思考强度的模型' }
      }
      sel = target
    }

    if (typeof api.setConfig !== 'function') return { ok: false, code: 500, message: '当前宿主不支持修改配置' }

    const updatedCfg = api.setConfig((cur) => {
      const base = isObj(cur) ? cur : {}
      const cm = isObj(base.chatModels) ? base.chatModels : {}
      const nextMap = { ...(isObj(cm[field]) ? cm[field] : {}) }
      let nextEfforts = isObj(base.chatEfforts) ? { ...base.chatEfforts } : {}

      if (action === 'remove') {
        delete nextMap[id]
      } else if (action === 'set') {
        nextMap[id] = sel
      }

      if (effortVal !== undefined) {
        const mKey = JSON.stringify([sel.provider, sel.model])
        const row = { ...(isObj(nextEfforts[chatKey]) ? nextEfforts[chatKey] : {}) }
        if (effortVal) row[mKey] = effortVal
        else delete row[mKey]
        if (Object.keys(row).length) nextEfforts[chatKey] = row
        else delete nextEfforts[chatKey]
      }

      return {
        ...base,
        chatModels: { ...cm, [field]: nextMap },
        chatEfforts: nextEfforts,
      }
    }) || cfgOf()

    api.log?.info?.(`手机端更新会话模型例外：action=${action} chat=${chatKey}`)
    const store = loadStore()
    const { active } = evaluatePresets(store, updatedCfg, available)
    return {
      ok: true,
      overrides: buildOverridesView(updatedCfg),
      rev: computeRev(updatedCfg, available),
      active,
    }
  }, { max: 20, bucket: 'models:overrides' })

  openWrite('/models/presets/save', async (req) => {
    const b = await readBody(req)
    if (!isObj(b)) return { ok: false, code: 400, message: '请求体必须是 JSON 对象' }
    const name = str(b.name, 40)
    if (!name) return { ok: false, code: 400, message: '方案名称不能为空' }
    const note = str(b.note, 120)
    let id = str(b.id, 40)
    if (id && !PRESET_ID_RE.test(id)) {
      return { ok: false, code: 400, message: '方案 id 仅支持小写字母、数字、- 与 _（首位为字母或数字）' }
    }
    if (!id) id = `preset-${randomBytes(4).toString('hex')}`

    const cfg = cfgOf()
    const available = await listAvailableModels()
    const includeOverrides = b.includeOverrides === true
    const rawSlots = {}

    if (b.fromCurrent === true) {
      const pickIds = Array.isArray(b.slotIds) && b.slotIds.length
        ? b.slotIds.map((x) => str(x, 80)).filter(Boolean)
        : slots.filter((s) => s.kind === 'dsh' && s.installed(cfg)).map((s) => s.id)
      for (const sid of pickIds) {
        const def = slotMap.get(sid)
        if (!def) return { ok: false, code: 400, message: `未知模型槽位：${sid}` }
        rawSlots[sid] = def.normalizeForCompare(def.read(cfg, available))
      }
    } else if (isObj(b.slots)) {
      const check = validateSlotUpdates(Object.entries(b.slots), cfg, available, true)
      if (!check.ok) return check
      for (const u of check.updates) rawSlots[u.def.id] = u.def.normalizeForCompare(u.value)
    }

    if (!Object.keys(rawSlots).length && !includeOverrides) {
      return { ok: false, code: 400, message: '方案至少要包含一个模型槽位' }
    }

    let overrides = undefined
    if (includeOverrides) {
      overrides = b.fromCurrent === true
        ? normChatOverrides(cfg)
        : normChatOverrides({ chatModels: b.overrides || {}, chatEfforts: b.overrides?.efforts || {} })
    }

    const store = loadStore()
    const idx = store.presets.findIndex((p) => p.id === id)
    if (idx < 0 && store.presets.length >= MAX_PRESETS) {
      return { ok: false, code: 400, message: `最多保存 ${MAX_PRESETS} 套方案` }
    }

    const t = now()
    const preset = {
      id,
      name,
      note,
      slots: rawSlots,
      includeOverrides,
      ...(includeOverrides ? { overrides } : {}),
      createdAt: idx >= 0 ? (store.presets[idx].createdAt || t) : t,
      updatedAt: t,
    }
    if (idx >= 0) store.presets[idx] = preset
    else store.presets.push(preset)
    if (b.fromCurrent === true && diffPresetAgainst(preset, cfg, available).length === 0) {
      store.activeId = preset.id
    }
    saveStore(store)

    const { presets, active } = evaluatePresets(store, cfg, available)
    api.log?.info?.(`手机端保存模型方案：${preset.name}（${preset.id}）`)
    return {
      ok: true,
      preset: presets.find((p) => p.id === preset.id) || preset,
      presets,
      active,
      rev: computeRev(cfg, available),
    }
  }, { max: 15, bucket: 'models:presets' })

  openWrite('/models/presets/apply', async (req) => {
    const b = await readBody(req)
    if (!isObj(b)) return { ok: false, code: 400, message: '请求体必须是 JSON 对象' }
    const id = str(b.id, 40)
    if (!id) return { ok: false, code: 400, message: '请指定方案 id' }
    const store = loadStore()
    const preset = store.presets.find((p) => p.id === id)
    if (!preset) return { ok: false, code: 404, message: '没有找到这套模型方案' }

    const cfg = cfgOf()
    const available = await listAvailableModels()
    const curRev = computeRev(cfg, available)
    if (b.rev !== undefined && b.rev !== null && String(b.rev) !== '' && String(b.rev) !== curRev) {
      return { ok: false, code: 409, message: '模型配置已被修改，请刷新后再试', rev: curRev }
    }

    // 事务性校验：整套方案内全部 DSH 槽位（及可选例外）必须全部可用才允许写入。
    const invalidSlots = []
    const validatedEntries = []
    for (const [slotId, targetVal] of Object.entries(preset.slots || {})) {
      const def = slotMap.get(slotId)
      if (!def) {
        invalidSlots.push({ slotId, message: '未知槽位' })
        continue
      }
      const current = def.normalizeForCompare(def.read(cfg, available))
      const check = def.validate(targetVal, {
        available,
        current,
        acknowledgeSideEffect: b.dryRun === true || b.acknowledgeSideEffect === true,
      })
      if (!check.ok) {
        if (check.needAcknowledge) return { ...check, slotId }
        invalidSlots.push({ slotId, label: def.label, message: check.message })
      } else {
        validatedEntries.push({ def, value: check.value })
      }
    }

    if (preset.includeOverrides && isObj(preset.overrides)) {
      const ov = normChatOverrides({ chatModels: preset.overrides, chatEfforts: preset.overrides.efforts })
      for (const [kind, map] of [['private', ov.privates], ['group', ov.groups]]) {
        for (const [cid, sel] of Object.entries(map)) {
          if (!hasDshModel(available, sel.provider, sel.model)) {
            invalidSlots.push({ slotId: `chat.overrides.${kind}:${cid}`, label: `${kind === 'private' ? '私聊' : '群'} ${cid}`, message: `模型不可用：${sel.provider}/${sel.model}` })
          }
        }
      }
    }

    if (invalidSlots.length) {
      return {
        ok: false,
        code: 400,
        invalidSlots,
        message: `方案中有 ${invalidSlots.length} 项模型当前不可用：${invalidSlots[0].message}`,
      }
    }

    const diffs = diffPresetAgainst(preset, cfg, available)
    if (b.dryRun === true) {
      return { ok: true, dryRun: true, preset, diffs, changedCount: diffs.length, rev: curRev }
    }

    if (typeof api.setConfig !== 'function') return { ok: false, code: 500, message: '当前宿主不支持修改配置' }

    const previousSnapshot = {
      activeId: store.activeId || '',
      slots: Object.fromEntries(
        validatedEntries.map(({ def }) => [def.id, def.normalizeForCompare(def.read(cfg, available))]),
      ),
      includeOverrides: Boolean(preset.includeOverrides),
      ...(preset.includeOverrides ? { overrides: normChatOverrides(cfg) } : {}),
    }

    const updatedCfg = api.setConfig((cur) => {
      let next = isObj(cur) ? cur : {}
      for (const { def, value } of validatedEntries) {
        next = def.write(next, value)
      }
      if (preset.includeOverrides && isObj(preset.overrides)) {
        const ov = normChatOverrides({ chatModels: preset.overrides, chatEfforts: preset.overrides.efforts })
        next = {
          ...next,
          chatModels: { ...(next.chatModels || {}), privates: ov.privates, groups: ov.groups },
          chatEfforts: ov.efforts,
        }
      }
      return next
    }) || cfgOf()

    store.activeId = preset.id
    saveStore(store)

    const budget = readBudgetState()
    const { active } = evaluatePresets(store, updatedCfg, available)
    api.log?.info?.(`手机端切换模型方案 → ${preset.name}（${preset.id}，变更 ${diffs.length} 项）`)
    return {
      ok: true,
      applied: preset.id,
      changedCount: diffs.length,
      diffs,
      previousSnapshot,
      rev: computeRev(updatedCfg, available),
      active,
      budget: {
        enabled: Boolean(budget.enabled),
        level: budget.level || 'off',
        degradeModel: Boolean(budget.degradeModel),
        fallbackModel: budget.fallbackModel || null,
      },
      message: `已切换到方案「${preset.name}」`,
    }
  }, { max: 15, bucket: 'models:presets' })

  openWrite('/models/presets/restore', async (req) => {
    const b = await readBody(req)
    if (!isObj(b) || !isObj(b.snapshot) || !isObj(b.snapshot.slots)) {
      return { ok: false, code: 400, message: '缺少有效的 snapshot' }
    }
    const cfg = cfgOf()
    const available = await listAvailableModels()
    const curRev = computeRev(cfg, available)
    if (b.rev !== undefined && b.rev !== null && String(b.rev) !== '' && String(b.rev) !== curRev) {
      return { ok: false, code: 409, message: '模型配置已被修改，请刷新后再试', rev: curRev }
    }

    const check = validateSlotUpdates(Object.entries(b.snapshot.slots), cfg, available, b.acknowledgeSideEffect === true)
    if (!check.ok) return check
    if (typeof api.setConfig !== 'function') return { ok: false, code: 500, message: '当前宿主不支持修改配置' }

    const snap = b.snapshot
    const updatedCfg = api.setConfig((cur) => {
      let next = isObj(cur) ? cur : {}
      for (const { def, value } of check.updates) {
        next = def.write(next, value)
      }
      if (snap.includeOverrides && isObj(snap.overrides)) {
        const ov = normChatOverrides({ chatModels: snap.overrides, chatEfforts: snap.overrides.efforts })
        next = {
          ...next,
          chatModels: { ...(next.chatModels || {}), privates: ov.privates, groups: ov.groups },
          chatEfforts: ov.efforts,
        }
      }
      return next
    }) || cfgOf()

    const store = loadStore()
    store.activeId = typeof snap.activeId === 'string' ? snap.activeId : ''
    saveStore(store)

    const budget = readBudgetState()
    const { active } = evaluatePresets(store, updatedCfg, available)
    api.log?.info?.(`手机端撤销模型方案切换，恢复 ${check.updates.length} 个槽位`)
    return {
      ok: true,
      restoredCount: check.updates.length,
      rev: computeRev(updatedCfg, available),
      active,
      budget: {
        enabled: Boolean(budget.enabled),
        level: budget.level || 'off',
        degradeModel: Boolean(budget.degradeModel),
        fallbackModel: budget.fallbackModel || null,
      },
      message: '已撤销上次方案切换',
    }
  }, { max: 15, bucket: 'models:presets' })

  openWrite('/models/presets/delete', async (req) => {
    const b = await readBody(req)
    if (!isObj(b)) return { ok: false, code: 400, message: '请求体必须是 JSON 对象' }
    const id = str(b.id, 40)
    if (!id) return { ok: false, code: 400, message: '请指定方案 id' }
    const store = loadStore()
    const before = store.presets.length
    store.presets = store.presets.filter((p) => p.id !== id)
    if (store.presets.length === before) return { ok: false, code: 404, message: '没有找到这套模型方案' }
    if (store.activeId === id) store.activeId = ''
    saveStore(store)

    const cfg = cfgOf()
    const available = await listAvailableModels()
    const { presets, active } = evaluatePresets(store, cfg, available)
    api.log?.info?.(`手机端删除模型方案：${id}`)
    return { ok: true, deleted: id, presets, active }
  }, { max: 15, bucket: 'models:presets' })

  openWrite('/models/ping', async (req) => {
    const b = await readBody(req)
    if (!isObj(b)) return { ok: false, code: 400, message: '请求体必须是 JSON 对象' }
    const provider = str(b.provider, 120)
    const model = str(b.model, 200)
    if (!provider || !model) return { ok: false, code: 400, message: 'provider 与 model 不能为空' }
    const available = await listAvailableModels()
    if (available.length && !hasDshModel(available, provider, model)) {
      return { ok: false, code: 400, message: `模型不可用：${provider}/${model}` }
    }
    if (typeof api?.core?.ask !== 'function') {
      return { ok: false, code: 500, message: '当前宿主不支持模型测速' }
    }
    const t0 = now()
    try {
      await api.core.ask({
        model: { provider, model },
        module: 'model-ping',
        allowDuringBudgetPause: true,
        system: '只回一个「好」字。',
        text: '测试延迟',
        maxTokens: 16,
        deadline: Date.now() + 15000,
      })
      return { ok: true, provider, model, ms: Math.max(0, now() - t0) }
    } catch (error) {
      return { ok: false, provider, model, message: error?.message || '测速失败' }
    }
  }, { max: 6, bucket: 'models:ping' })

  return {
    presetsCount: () => loadStore().presets.length,
    getRev: () => computeRev(cfgOf()),
  }
}

/** 列出当前配置中引用 provider === 'magpie' 的模型槽位与会话例外，供 Magpie 开关做保护标注。 */
export function listMagpieReferencedSlots(cfg = {}, api = {}) {
  const defs = createSlotDefs(api)
  const out = []
  for (const def of defs) {
    if (def.kind !== 'dsh') continue
    let val
    try {
      val = def.read(cfg, [])
    } catch {
      continue
    }
    if (val?.provider === 'magpie' && val?.model) {
      out.push({
        slotId: def.id,
        label: def.label,
        modelId: str(val.model, 240),
        critical: def.id === 'chat.global' || def.id === 'budget.fallback',
      })
    }
  }
  const ov = normChatOverrides(cfg)
  const ownerQQ = String(cfg?.ownerQQ || '')
  for (const [id, sel] of Object.entries(ov.privates || {})) {
    if (sel?.provider === 'magpie' && sel?.model) {
      out.push({
        slotId: 'chat.privateOverride',
        label: ownerQQ && id === ownerQQ ? '主人私聊例外' : `私聊 ${id.slice(-4)} 例外`,
        modelId: str(sel.model, 240),
        critical: false,
      })
    }
  }
  for (const [id, sel] of Object.entries(ov.groups || {})) {
    if (sel?.provider === 'magpie' && sel?.model) {
      out.push({
        slotId: 'chat.groupOverride',
        label: `群 ${id.slice(-4)} 例外`,
        modelId: str(sel.model, 240),
        critical: false,
      })
    }
  }
  return out
}
