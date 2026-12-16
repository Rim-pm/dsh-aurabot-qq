// 宿主适配层：挂载同步上下文、私聊规则、主人工具、/提醒 命令、生命周期钩子与面板路由。

import {
  buildPersonaPrompt,
  formatContextBlock,
  formatDirectReminder,
  formatStatusText,
  parseRemindCommand,
  remindHelpText,
} from './format.mjs'

const SAMPLE_PREVIEW_REMINDER = {
  reminderId: 'rem_preview_sample',
  seq: 0,
  trigger: 'muse_notify',
  state: 'pending',
  scope: 'type:game_unchecked',
  cycleDate: '2026-12-16',
  type: 'game_unchecked',
  title: '游戏每日还没打卡',
  body: '阴阳师、绝区零 今天还没打卡。',
  priority: 'normal',
  data: {
    date: '2026-12-16',
    unchecked_games: ['阴阳师', '绝区零'],
    checked_games: ['嘟嘟脸恶作剧', '明日方舟终末地'],
  },
  url: null,
  snoozeCount: 0,
}

export function registerMuseNotifyHandlers({
  api,
  settings,
  ownerQQ,
  store,
  client,
  consumer,
}) {
  const getSettings = () => (typeof settings === 'function' ? settings() : settings) || {}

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

  // ---------- 1. 同步对话上下文（仅主人私聊，禁止 async） ----------
  api.context(({ chat }) => {
    const st = getSettings()
    if (st.enabled === false) return ''
    if (!chat || chat.kind !== 'private' || !isOwner(chat.userId)) return ''
    const state = store.getState()
    return formatContextBlock({
      lastReminder: state.lastReminder,
      controls: state.activeControls,
      ttlHours: st.contextTtlHours,
    })
  })

  // ---------- 2. 私有对话规则 ----------
  api.rule((kind) => {
    if (kind !== 'private' || getSettings().enabled === false) return []
    return [
      '你连接了主人的 Muse 打卡与定时提醒系统（详情见【Muse 提醒状态】）。当主人在私聊里要求推迟提醒（如“晚半小时再喊我”“23:15 再提醒”）、今天不提醒（如“别催了”“阴阳师今天不提醒了”）、已打完（“我已经打完了”），或者恢复提醒（“还是继续提醒吧”）时，必须调用 muse_notify_control，再根据工具返回值回答，绝不要口头假装设置成功。',
      '调用 muse_notify_control 时注意区分范围：若主人只点名了单个游戏（例如“阴阳师今天不提醒了”），只传 game 参数（如 game: "阴阳师"），不要把整条多游戏提醒一起静音；如果工具提示 action 为 complete 仅停止今日提醒且不会回写 Muse 空间，回答时顺口提醒主人一句。问今天还有什么提醒或推迟到几点时，用 muse_notify_status 查询。',
    ]
  })

  // ---------- 3. 主人私聊工具 ----------
  api.tool(({ chat, sessionId }) => {
    if (getSettings().enabled === false) return []
    if (!chat || chat.kind !== 'private' || !isOwner(chat.userId)) return []

    const assertOwnerTurn = () => {
      const check = api.core?.hub?.turnSendersAllOwner
      if (typeof check === 'function' && !check(sessionId)) {
        return { ok: false, message: '仅主人本人可操作 Muse 提醒控制。' }
      }
      return null
    }

    return [
      api.defineTool({
        name: 'muse_notify_control',
        description: '控制 Muse 游戏打卡与定时子任务提醒：推迟（snooze）、今日静音（mute_today）、标记已完成今日停止提醒（complete）或恢复提醒（resume）。当主人对提醒回复“晚点再提醒/今天别催了/打完了/某游戏不提醒了/恢复提醒”时调用。',
        properties: {
          action: {
            type: 'string',
            enum: ['snooze', 'mute_today', 'complete', 'resume'],
            description: '控制动作：snooze 推迟；mute_today 今日静音；complete 标记已完成（仅停提醒不改 Muse）；resume 恢复提醒',
          },
          game: {
            type: 'string',
            description: '仅针对单个游戏时填写精确游戏名（如 阴阳师、绝区零）；针对整条提醒或全局时留空',
          },
          scope: {
            type: 'string',
            description: '显式控制范围，如 type:game_unchecked、type:timed_subtask_due、all；普通场景留空自动继承最近提醒',
          },
          reminderId: {
            type: 'string',
            description: '可选：指定要控制的提醒 ID；留空时自动沿用最近发给主人的那条提醒',
          },
          delayMinutes: {
            type: 'integer',
            description: 'action 为 snooze 时可用：推迟分钟数（1~720）',
          },
          timeOfDay: {
            type: 'string',
            description: 'action 为 snooze 时可用：上海时间 HH:MM（如 23:15）',
          },
          remindAt: {
            type: 'string',
            description: 'action 为 snooze 时可用：带时区偏移的 ISO 8601 时间',
          },
          reason: {
            type: 'string',
            description: '可选：简短原因说明',
          },
        },
        required: ['action'],
        execute: async (params = {}) => {
          const denied = assertOwnerTurn()
          if (denied) return denied
          try {
            const r = await consumer.applyControl(params)
            if (!r.ok) return { ok: false, message: r.error || '控制失败' }
            return {
              ok: true,
              message: r.message,
              control: r.control,
              cancelledReminderIds: r.cancelledReminderIds || [],
            }
          } catch (err) {
            return { ok: false, message: `控制 Muse 提醒失败：${err?.message || err}` }
          }
        },
      }),

      api.defineTool({
        name: 'muse_notify_status',
        description: '查询 Muse 提醒服务当前状态、已推迟/静音的控制列表以及最近几条提醒记录。主人询问“今天还有啥提醒/推迟到几点/哪些游戏静音了”时调用。',
        properties: {},
        required: [],
        execute: async () => {
          const denied = assertOwnerTurn()
          if (denied) return denied
          try {
            const [health, ctrlRes, remRes] = await Promise.all([
              client.getHealth(),
              client.getControls(),
              client.listReminders({ limit: 10 }),
            ])
            const controls = Array.isArray(ctrlRes?.controls) ? ctrlRes.controls : []
            store.setControls(controls)
            const rt = consumer.getRuntimeStatus()
            return {
              ok: true,
              message: formatStatusText({
                health,
                controls,
                reminders: remRes?.reminders || [],
                sseConnected: rt.sseConnected,
              }),
            }
          } catch (err) {
            const rt = consumer.getRuntimeStatus()
            return {
              ok: false,
              message: formatStatusText({
                health: null,
                controls: rt.activeControls,
                reminders: rt.recentDelivered,
                sseConnected: rt.sseConnected,
                offlineReason: err?.message || String(err),
              }),
            }
          }
        },
      }),
    ]
  })

  // ---------- 4. 主人快捷命令 /提醒 ----------
  async function handleCommand(arg, msg) {
    if (msg?.userId && !isOwner(msg.userId)) {
      return '仅主人可使用 /提醒 控制命令。'
    }
    const parsed = parseRemindCommand(arg)
    if (parsed.cmd === 'help') return remindHelpText()
    if (parsed.cmd === 'error') return parsed.message

    if (parsed.cmd === 'status') {
      const rt = consumer.getRuntimeStatus()
      try {
        const [health, ctrlRes, remRes] = await Promise.all([
          client.getHealth(),
          client.getControls(),
          client.listReminders({ limit: 5 }),
        ])
        const controls = Array.isArray(ctrlRes?.controls) ? ctrlRes.controls : []
        store.setControls(controls)
        return formatStatusText({
          health,
          controls,
          reminders: remRes?.reminders || [],
          sseConnected: rt.sseConnected,
        })
      } catch (err) {
        return formatStatusText({
          health: null,
          controls: rt.activeControls,
          reminders: rt.recentDelivered,
          sseConnected: rt.sseConnected,
          offlineReason: err?.message || String(err),
        })
      }
    }

    if (parsed.cmd === 'control') {
      try {
        const res = await consumer.applyControl(parsed)
        return res.ok ? res.message : (res.error || '操作失败')
      } catch (err) {
        return `操作失败：${err?.message || err}`
      }
    }
    return remindHelpText()
  }

  api.command({
    name: '提醒',
    aliases: ['remind', 'muse'],
    desc: 'Muse 提醒控制：/提醒 [状态 | 推迟 <分钟|HH:MM> | 静音 [游戏名|all] | 完成 [游戏名] | 恢复 [范围]]',
    run: (arg, msg) => handleCommand(arg, msg),
  })

  // ---------- 5. 面板管理接口（默认仅本机可访问） ----------
  api.route('/status', async () => {
    const rt = consumer.getRuntimeStatus()
    try {
      const [health, ctrlRes] = await Promise.all([
        client.getHealth(),
        client.getControls(),
      ])
      const controls = Array.isArray(ctrlRes?.controls) ? ctrlRes.controls : []
      store.setControls(controls)
      return {
        ok: true,
        online: true,
        health,
        controls,
        sseConnected: rt.sseConnected,
        lastError: rt.lastError,
        lastSeq: rt.lastSeq,
        lastReminder: rt.lastReminder,
      }
    } catch (err) {
      return {
        ok: true,
        online: false,
        message: err?.message || String(err),
        health: null,
        controls: rt.activeControls,
        sseConnected: rt.sseConnected,
        lastError: rt.lastError || (err?.message || String(err)),
        lastSeq: rt.lastSeq,
        lastReminder: rt.lastReminder,
      }
    }
  })

  api.route('/reminders', async () => {
    try {
      const res = await client.listReminders({ limit: 30 })
      return { ok: true, online: true, items: res?.reminders || [] }
    } catch (err) {
      const rt = consumer.getRuntimeStatus()
      return {
        ok: true,
        online: false,
        message: err?.message || String(err),
        items: rt.recentDelivered,
      }
    }
  })

  api.route('/control', async (req) => {
    const body = await readBody(req)
    try {
      return await consumer.applyControl(body)
    } catch (err) {
      return { ok: false, message: err?.message || String(err) }
    }
  })

  api.route('/poll', async () => {
    try {
      return await consumer.pollPending()
    } catch (err) {
      return { ok: false, message: err?.message || String(err) }
    }
  })

  api.route('/preview', async () => {
    const direct = formatDirectReminder(SAMPLE_PREVIEW_REMINDER)
    let personaText = ''
    let personaError = ''
    if (typeof api.ask === 'function') {
      try {
        const persona = api.core?.personas?.current?.() || ''
        const prompt = buildPersonaPrompt(SAMPLE_PREVIEW_REMINDER, persona)
        personaText = String(await api.ask({ system: prompt.system, text: prompt.text, maxTokens: 180 }) || '').trim()
      } catch (err) {
        personaError = err?.message || String(err)
      }
    }
    return {
      ok: true,
      style: getSettings().style || 'persona',
      direct,
      persona: personaText || direct,
      personaError,
    }
  })

  // ---------- 6. 生命周期与网关恢复联动 ----------
  api.on('onebot/state', (state) => {
    if (state === 'connected') {
      consumer.pollPending().catch(() => {})
    }
  })

  api.every(15_000, () => consumer.tickPoll().catch(() => {}), 'Muse 提醒兜底轮询')
  api.later(2_000, () => consumer.start())
  api.onDispose(() => consumer.dispose())

  return {
    handleCommand,
    pollPending: consumer.pollPending,
    handleReminder: consumer.handleReminder,
    applyControl: consumer.applyControl,
    getRuntimeStatus: consumer.getRuntimeStatus,
    dispose: consumer.dispose,
  }
}
