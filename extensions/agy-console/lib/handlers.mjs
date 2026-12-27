// 宿主适配层：主人私聊同步上下文、规则、工具、/agy 命令与桌面面板管理面路由。

import { WATCH_MODES } from './constants.mjs'
import {
  agyHelpText,
  buildSettingsSummary,
  formatContextBlock,
  formatDirectEvent,
  formatStatusReply,
  matchSessions,
  parseAgyCommand,
} from './format.mjs'
import {
  attachWatchFlags,
  computeCounts,
  computePollHintSec,
  isValidConversationId,
  isWorkstationOnline,
  sanitizeText,
} from './state-machine.mjs'

export function registerAgyHandlers({
  api,
  settings,
  config,
  ownerQQ,
  store,
  notifier,
  now = () => Date.now(),
}) {
  const getSettings = () => (typeof settings === 'function' ? settings() : settings) || {}
  const getConfig = () => (typeof config === 'function' ? config() : config) || {}
  const nowFn = typeof now === 'function' ? now : () => Date.now()

  function isOwner(userId) {
    if (typeof api.isOwner === 'function') return Boolean(api.isOwner(userId))
    const owner = typeof ownerQQ === 'function' ? ownerQQ() : ''
    return Boolean(owner) && String(userId || '') === String(owner)
  }

  async function readBody(req) {
    if (typeof api.core?.http?.body === 'function') {
      try { return (await api.core.http.body(req)) || {} } catch {}
    }
    return req?.body && typeof req.body === 'object' ? req.body : {}
  }

  // ---------- 1. 同步只读上下文（仅主人私聊，严禁 async） ----------
  api.context(({ chat }) => {
    const st = getSettings()
    if (st.enabled === false) return ''
    if (!chat || chat.kind !== 'private' || !isOwner(chat.userId)) return ''
    const state = store.getState()
    const ts = nowFn()
    return formatContextBlock({
      online: isWorkstationOnline(state, st, ts),
      lastHeartbeatAt: state.lastHeartbeatAt,
      sessions: state.sessions,
      watchlist: state.watchlist,
      events: state.events,
      now: ts,
    })
  })

  // ---------- 2. 私有对话规则 ----------
  api.rule((kind) => {
    if (kind !== 'private' || getSettings().enabled === false) return []
    return [
      '你连接了主人电脑上的 Antigravity 会话状态控制台（现状见【Antigravity 工作站状态】）。当主人在私聊里问“电脑上哪些对话在跑”“有没有 chat_wait”“刚才那个任务完了没”时，用 agy_status 查看；当主人说“帮我盯着 XX 对话”“完了叫我”时调用 agy_watch；说“不用盯 XX 了”时调用 agy_unwatch。绝不要口头假装设置成功。',
      '调用 agy_watch / agy_unwatch 若返回 multiple 候选，必须把候选标题与项目名列给主人确认，不要擅自盲选。',
    ]
  })

  // ---------- 3. 主人私聊工具 ----------
  function watchByQuery(query, { mode = 'once', source = 'qq', note = '' } = {}) {
    const sessions = store.getState().sessions
    const hits = matchSessions(sessions, query)
    if (hits.length === 0) {
      return { ok: false, message: `没找到匹配「${query}」的 Antigravity 会话。` }
    }
    if (hits.length > 1) {
      return {
        ok: false,
        multiple: true,
        candidates: hits.slice(0, 6).map((s) => ({
          id: s.id,
          title: s.title,
          projectName: s.projectName,
          state: s.state,
        })),
        message: '命中多个候选会话，请向主人确认要盯守哪一个：\n'
          + hits.slice(0, 6).map((s) => `- ${s.projectName ? `[${s.projectName}] ` : ''}${s.title}（${s.id.slice(0, 8)}）`).join('\n'),
      }
    }
    const target = hits[0]
    const watch = store.upsertWatch({
      conversationId: target.id,
      title: target.title,
      projectName: target.projectName,
      mode: WATCH_MODES.has(mode) ? mode : 'once',
      source,
      note: sanitizeText(note, 120),
    })
    return {
      ok: true,
      watch,
      message: `已盯守「${target.projectName ? `[${target.projectName}] ` : ''}${target.title}」（${watch.mode === 'persistent' ? '持续模式' : '单次完工提醒'}），状态变化会第一时间来叫你。`,
    }
  }

  function unwatchByQuery(query) {
    const state = store.getState()
    const watching = state.watchlist.filter((w) => w && w.status === 'watching')
    const q = String(query || '').trim().toLowerCase()
    const hits = watching.filter((w) => (
      w.conversationId.toLowerCase() === q
      || w.conversationId.toLowerCase().startsWith(q)
      || String(w.title || '').toLowerCase().includes(q)
      || String(w.projectName || '').toLowerCase().includes(q)
    ))
    if (hits.length === 0) return { ok: false, message: `当前盯守列表里没有匹配「${query}」的会话。` }
    if (hits.length > 1) {
      return {
        ok: false,
        multiple: true,
        candidates: hits.slice(0, 6).map((w) => ({ id: w.conversationId, title: w.title, projectName: w.projectName })),
        message: '命中多个正在盯守的会话，请确认取消哪一个：\n'
          + hits.slice(0, 6).map((w) => `- ${w.projectName ? `[${w.projectName}] ` : ''}${w.title}（${w.conversationId.slice(0, 8)}）`).join('\n'),
      }
    }
    const watch = store.cancelWatch(hits[0].conversationId)
    return { ok: true, watch, message: `已取消盯守「${hits[0].title}」。` }
  }

  api.tool(({ chat, sessionId }) => {
    if (getSettings().enabled === false) return []
    if (!chat || chat.kind !== 'private' || !isOwner(chat.userId)) return []

    const assertOwnerTurn = () => {
      const check = api.core?.hub?.turnSendersAllOwner
      if (typeof check === 'function' && !check(sessionId)) {
        return { ok: false, message: '仅主人本人可操作 Antigravity 控制台。' }
      }
      return null
    }

    return [
      api.defineTool({
        name: 'agy_status',
        description: '查询主人电脑 Antigravity 工作站在线状态、各会话状态（running/chat_wait/waiting_exp/waiting_subagent/idle 等）以及正在盯守的列表。',
        properties: {
          detailed: { type: 'boolean', description: 'true 时连同近期已完成会话一并列出' },
        },
        required: [],
        execute: async (params = {}) => {
          const denied = assertOwnerTurn()
          if (denied) return denied
          const state = store.getState()
          const st = getSettings()
          const ts = nowFn()
          return {
            ok: true,
            message: formatStatusReply({
              online: isWorkstationOnline(state, st, ts),
              lastHeartbeatAt: state.lastHeartbeatAt,
              sessions: state.sessions,
              watchlist: state.watchlist,
              now: ts,
              detailed: Boolean(params.detailed),
            }),
          }
        },
      }),
      api.defineTool({
        name: 'agy_watch',
        description: '开启对某个 Antigravity 会话的盯守，完工/待拍板/疑似卡死/取消时通过 QQ 提醒主人。',
        properties: {
          query: { type: 'string', description: '会话标题关键词、项目名或会话 ID（前几位也可）' },
          mode: { type: 'string', enum: ['once', 'persistent'], description: 'once=单次完工提醒（默认）；persistent=持续盯守' },
          note: { type: 'string', description: '可选：简短备注' },
        },
        required: ['query'],
        execute: async (params = {}) => {
          const denied = assertOwnerTurn()
          if (denied) return denied
          return watchByQuery(params.query, { mode: params.mode, source: 'qq', note: params.note })
        },
      }),
      api.defineTool({
        name: 'agy_unwatch',
        description: '取消对某个 Antigravity 会话的盯守。',
        properties: {
          query: { type: 'string', description: '会话标题关键词、项目名或会话 ID' },
        },
        required: ['query'],
        execute: async (params = {}) => {
          const denied = assertOwnerTurn()
          if (denied) return denied
          return unwatchByQuery(params.query)
        },
      }),
    ]
  })

  // ---------- 4. 快捷命令 /agy ----------
  async function handleCommand(arg, msg) {
    if (msg?.userId && !isOwner(msg.userId)) return '仅主人可使用 /agy 命令。'
    if (getSettings().enabled === false) return 'Antigravity 控制台当前已关闭。'
    const parsed = parseAgyCommand(arg)
    if (parsed.cmd === 'help') return agyHelpText()
    if (parsed.cmd === 'error') return parsed.message
    if (parsed.cmd === 'status' || parsed.cmd === 'list') {
      const state = store.getState()
      const st = getSettings()
      const ts = nowFn()
      return formatStatusReply({
        online: isWorkstationOnline(state, st, ts),
        lastHeartbeatAt: state.lastHeartbeatAt,
        sessions: state.sessions,
        watchlist: state.watchlist,
        now: ts,
        detailed: parsed.cmd === 'list',
      })
    }
    if (parsed.cmd === 'watch') return watchByQuery(parsed.query, { source: 'qq' }).message
    if (parsed.cmd === 'unwatch') return unwatchByQuery(parsed.query).message
    return agyHelpText()
  }

  api.command?.({
    name: 'agy',
    aliases: ['antigravity'],
    desc: '查看或盯守电脑上的 Antigravity 会话：/agy [status | list | watch <词> | unwatch <词>]',
    run: (arg, msg) => handleCommand(arg, msg),
  })

  // ---------- 5. 桌面管理面路由（默认本机鉴权，绝不加 access: 'open'） ----------
  api.route('/status', async () => {
    const st = getSettings()
    const cfg = getConfig()
    const state = store.getState()
    const ts = nowFn()
    return {
      ok: true,
      enabled: st.enabled !== false,
      tokenConfigured: Boolean(String(st.ingestToken || '').trim()),
      workstationOnline: isWorkstationOnline(state, st, ts),
      workstationId: state.workstationId || '',
      lastHeartbeatAt: state.lastHeartbeatAt || 0,
      pollHintSec: computePollHintSec(state.watchlist, st),
      counts: computeCounts(state.sessions, state.watchlist),
      settings: buildSettingsSummary(st, cfg),
      watchingCount: store.getWatchingIds().length,
    }
  })

  api.route('/sessions', async () => {
    const state = store.getState()
    return {
      ok: true,
      items: attachWatchFlags(state.sessions, state.watchlist),
      watchlist: state.watchlist,
    }
  })

  api.route('/events', async () => {
    const state = store.getState()
    return {
      ok: true,
      items: state.events.slice(-50).reverse(),
    }
  })

  api.route('/watch', async (req) => {
    const body = await readBody(req)
    const cid = String(body?.conversationId || '').trim()
    if (!isValidConversationId(cid)) return { ok: false, message: 'conversationId 不合法' }
    if (body?.watched === false) {
      const watch = store.cancelWatch(cid)
      return { ok: true, watched: false, watch }
    }
    const session = store.getState().sessions.find((s) => s && s.id === cid)
    const watch = store.upsertWatch({
      conversationId: cid,
      title: session?.title || sanitizeText(body?.title || '', 80),
      projectName: session?.projectName || sanitizeText(body?.projectName || '', 48),
      mode: body?.mode === 'persistent' ? 'persistent' : 'once',
      source: 'app',
      note: sanitizeText(body?.note || '', 120),
    })
    return { ok: true, watched: true, watch }
  })

  api.route('/preview', async () => {
    const sample = {
      eventId: 'agy_preview_sample',
      conversationId: 'preview00',
      title: 'ChronoMark 实验汇总',
      projectName: 'ChronoMark',
      eventType: 'completed',
      durationSec: 512,
      summary: '所有指标已完成核验并落盘，等你审阅确认。',
    }
    const direct = formatDirectEvent(sample)
    const personaOut = await notifier.composeText(sample, 'persona')
    return {
      ok: true,
      direct,
      persona: personaOut.text,
      usedStyle: personaOut.style,
    }
  })

  api.route('/test-notify', async () => {
    const sample = {
      eventId: `agy_test_${nowFn()}`,
      conversationId: 'test0000',
      title: '控制台测试提醒',
      projectName: 'RimBot',
      eventType: 'manual_notify',
      durationSec: 120,
      summary: '这是一条来自 Antigravity 控制台面板的测试提醒。',
      createdAt: nowFn(),
    }
    const res = await notifier.deliverEvent(sample, { ignoreQuiet: true })
    return {
      ok: res.ok,
      delivered: res.delivered,
      deliveryStatus: res.deliveryStatus,
      style: res.style,
      message: res.deliveryStatus === 'sent'
        ? '已发出测试提醒'
        : res.deliveryStatus === 'dryrun'
          ? '试运行模式，已记入事件日志'
          : `未发出（${res.deliveryStatus}）`,
    }
  })

  return {
    handleCommand,
    watchByQuery,
    unwatchByQuery,
  }
}
