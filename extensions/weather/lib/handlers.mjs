// 宿主适配层：把天气领域服务与调度器挂载到 Aurabot 上下文、规则、工具、命令、路由与定时器。

import {
  dayText,
  num,
  dayOf,
  outfit,
  umbrella,
  formatPlain,
  fallbackGreeting,
  parseCommandArgs,
} from './format.mjs'

// 只认「一整句就是打招呼」，免得「早点睡」也被当成早安
export const GREET_ONLY = /^(?:早|早安|早上好|早呀|早啊|早哇|早早|morning|good\s*morning|gm)(?:[!！。.~～呀啊哇哦\s]*)$/i
export const GREET_ANY = /(早安|早上好|早呀|早啊|早哇)/

/** 挂载所有宿主能力并返回模块导出。 */
export function registerWeatherHandlers({ api, service, scheduler }) {
  // ---------- 1. 让天气一直在她脑子里（只给主人私聊） ----------
  api.context(({ chat }) => {
    if (!chat || chat.kind !== 'private' || !api.isOwner(chat.userId)) return ''
    const parts = []
    const w = service.weatherLine()
    if (w) parts.push(w)
    parts.push(`【现在】${dayText()}`)
    const g = scheduler.greetedLine()
    if (g) parts.push(g)
    return parts.join('\n')
  })

  const morningEnabled = () => api.settings()?.morningOn !== false

  // ---------- 2. 规则：什么时候自然地带一句 ----------
  api.rule((kind) => {
    if (kind === 'private') {
      if (!service.ownerCache()) return ['主人问天气时，用 weather_now 查一下再答，别瞎猜。']
      if (!morningEnabled()) {
        return [
          '你手机上有天气（在【你手机上的天气】里）。只有在主人主动问天气，或明显聊到出门、下雨、变天降温时才顺口答一句；主人日常说「早」时不要主动播报穿衣或带伞清单；问别的城市或未来几天用 weather_now 查，别用天气预报的腔调、别列条目。',
        ]
      }
      return [
        '你手机上有天气（在【你手机上的天气】里）。主人说早、早安、早上好，或者聊到出门、下雨、穿衣服、冷热的时候，自然地带一句要不要带伞、穿几件（他特意要的）；如果问别的城市或未来几天，用 weather_now 查；像随口说的，别用天气预报的腔调、别列条目、也别每句都提。',
      ]
    }
    return ['别人问天气、或者聊到出门下雨穿衣时，先问清楚是哪个城市，再用 weather_now 查（别拿主人设的默认城市替别人查）。']
  })

  // ---------- 2.5 他说「早」的那一轮，直接提醒一句，别让小模型偷懒 ----------
  api.on('prompt', (content, info) => {
    if (!morningEnabled()) return
    const chat = info && info.chat
    if (!chat || chat.kind !== 'private' || !api.isOwner(chat.userId)) return
    if (!service.ownerCache()) return
    if (scheduler.hasGreetedToday()) return
    const text = String((info && info.queryText) || '').trim()
    if (!text || !(GREET_ONLY.test(text) || GREET_ANY.test(text))) return
    return [
      ...content,
      { type: 'text', text: '（他刚跟你道早。回一句早，顺口说一句要不要带伞、穿几件，像随口说的，别列条目。）' },
    ]
  })

  // ---------- 3. 工具：问别的城市、多日预报、或者群里有人问 ----------
  api.tool(({ chat }) => {
    if (chat.kind === 'system') return []
    const allowDistrict = chat.kind === 'private' && api.isOwner(chat.userId)
    return api.defineTool({
      name: 'weather_now',
      description: '查某个城市现在、今天或未来几天的天气（真实数据，含降雨概率、穿衣建议和降温提示）。有人问天气、未来几天/周末天气、或者聊到出门 / 下雨 / 穿衣时用；不填城市就查默认城市（群聊里必须先问清城市名）。',
      properties: {
        city: { type: 'string', description: '城市名，比如 杭州、上海、Tokyo；不知道就留空' },
        days: { type: 'integer', description: '预报天数（1~7，默认 1；问明天/后天/周末/未来几天/一周时填 2~7）' },
      },
      required: [],
      execute: async ({ city, days } = {}) => {
        const reqCity = String(city || '').trim()
        if (chat.kind !== 'private' && !reqCity) {
          return { ok: false, message: '要查哪个城市？得先说城市名' }
        }
        const nDays = Math.max(1, Math.min(7, num(days, 1)))
        try {
          const s = await service.ensureWeather(reqCity, true)
          return {
            ok: true,
            message: formatPlain(s, service.pct(), service.displayPlace(reqCity, s.city, allowDistrict), { days: nDays, allowDistrict }),
          }
        } catch (error) {
          return { ok: false, message: String((error && error.message) || error) }
        }
      },
    })
  })

  // ---------- 4. 命令 /天气 上海 3天 ----------
  api.command({
    name: '天气',
    aliases: ['weather', 'tq'],
    desc: '查天气：/天气 [城市] [天数|明天|未来]（不写城市查默认城市）',
    async run(arg, msg) {
      const { city, days } = parseCommandArgs(arg)
      const isOwnerPrivate = !msg || (msg.kind === 'private' && api.isOwner(msg.userId))
      if (!isOwnerPrivate && !city) {
        return '群里查天气请带上城市名，比如：/天气 上海'
      }
      try {
        const s = await service.ensureWeather(city, true)
        return formatPlain(s, service.pct(), service.displayPlace(city, s.city, isOwnerPrivate), { days, allowDistrict: isOwnerPrivate })
      } catch (error) {
        return `没查到：${String((error && error.message) || error)}`
      }
    },
  })

  // ---------- 5. 面板路由 ----------
  async function readParams(req) {
    let body = {}
    if (req && req.method === 'POST' && api.core?.http?.body) {
      try { body = (await api.core.http.body(req)) || {} } catch {}
    }
    const q = api.core?.http?.query ? (api.core.http.query(req) || {}) : {}
    return {
      city: String(body.city !== undefined ? body.city : (q.city || '')).trim(),
      days: Math.max(1, Math.min(7, num(body.days !== undefined ? body.days : q.days, 1))),
    }
  }

  api.route('/status', () => scheduler.getStatus())

  api.route('/query', async (req) => {
    const { city, days } = await readParams(req)
    try {
      const s = await service.ensureWeather(city, true)
      return {
        ok: true,
        weather: formatPlain(s, service.pct(), service.displayPlace(city, s.city, true), { days }),
        days: Array.isArray(s.days) ? s.days.slice(0, days) : [],
        warnings: Array.isArray(s.warnings) ? s.warnings : [],
        aqi: s.aqi || null,
        liveSource: s.liveSource || '',
        source: s.source || 'open-meteo',
        stale: Boolean(s.stale),
        updatedAt: s.at,
      }
    } catch (error) {
      return { ok: false, message: String((error && error.message) || error) }
    }
  })

  api.route('/preview', async (req) => {
    const { days } = await readParams(req)
    let s = null
    try {
      s = await service.ensureWeather('', true)
    } catch (error) {
      return { ok: false, message: String((error && error.message) || error) }
    }
    let sample = ''
    try {
      sample = await scheduler.draft(s)
    } catch {
      sample = fallbackGreeting(s, service.pct(), service.displayPlace('', s.city, true))
    }
    return {
      ok: true,
      weather: formatPlain(s, service.pct(), service.displayPlace('', s.city, true), { days }),
      days: Array.isArray(s.days) ? s.days.slice(0, days) : [],
      warnings: Array.isArray(s.warnings) ? s.warnings : [],
      aqi: s.aqi || null,
      liveSource: s.liveSource || '',
      source: s.source || 'open-meteo',
      stale: Boolean(s.stale),
      sample,
    }
  })

  // ---------- 6. 定时任务与启动预热 ----------
  api.every(60_000, () => scheduler.tick(), '早安问候与天气提醒')
  api.later(3_000, () => {
    service.ensureWeather().catch(() => {})
    scheduler.tick()
  })

  return {
    refresh: service.refresh,
    ensureWeather: service.ensureWeather,
    weatherLine: service.weatherLine,
    formatPlain,
    dayOf,
    tick: scheduler.tick,
    greet: scheduler.greet,
    draft: scheduler.draft,
    checkAlert: scheduler.checkAlert,
    getStatus: scheduler.getStatus,
    parseCommandArgs,
    umbrella,
    outfit,
    service,
    scheduler,
  }
}
