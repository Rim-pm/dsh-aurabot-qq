// 主动交互调度层：早安随机时间窗、周末顺延、防打扰、突变天气提醒与状态汇总（零宿主耦合）。

import {
  bjNow,
  dayKey,
  minutesOf,
  hhmm,
  nowText,
  hash32,
  parseHM,
  num,
  r0,
  dayOf,
  formatPlain,
  formatWindText,
  isSevereWeather,
  SEVERE_CODES,
} from './format.mjs'

/** 创建早安与突变天气提醒调度器。 */
export function createScheduler({
  settings,
  config,
  store,
  service,
  pushToSession,
  ask,
  getPersona,
  isMuted,
  getLastOwnerChatAt,
  log,
}) {
  const state = store.state
  let alertBusy = false

  function windowOf(st, now) {
    let from = parseHM(st.morningFrom, 7 * 60)
    let to = parseHM(st.morningTo, 8 * 60 + 30)
    if (to <= from) to = Math.min(1439, from + 60)
    if (st.weekendLater && (now.getUTCDay() === 0 || now.getUTCDay() === 6)) {
      from = Math.min(1439, from + 90)
      to = Math.min(1439, to + 90)
    }
    return [from, to]
  }

  function ownerChattedToday(now) {
    const at = Number(typeof getLastOwnerChatAt === 'function' ? getLastOwnerChatAt() : 0)
    if (!at) return false
    const d = bjNow(at)
    if (dayKey(d) !== dayKey(now)) return false
    return minutesOf(d) >= 5 * 60
  }

  function mark(day) {
    state.done = day
    store.saveState()
  }

  function isRainWarned(s) {
    if (!s) return false
    const d = dayOf(s)
    const p = service.pct()
    return Boolean(s.rainNow || s.snowNow || num(d.pop) >= p || num(s.pop6) >= p)
  }

  function hasGreetedToday(now = bjNow()) {
    if (!state.greetedAt) return false
    return dayKey(bjNow(state.greetedAt)) === dayKey(now)
  }

  function greetedLine() {
    if (!state.greetedAt) return ''
    const at = bjNow(state.greetedAt)
    if (dayKey(at) !== dayKey(bjNow())) return ''
    return `【今天】你 ${hhmm(at)} 已经主动跟他说过早安了，别再说一遍，接着聊就行。`
  }

  async function greet() {
    const cfg = config()
    const owner = String(cfg.ownerQQ || '').trim()
    if (!owner) return { ok: false, warnedRain: false }
    let w = null
    try {
      w = await service.ensureWeather()
    } catch (error) {
      log?.warn?.('早安：天气没查到，先空着说', (error && error.message) || error)
    }
    const where = w ? service.displayPlace('', w.city, true) : ''
    const prompt = [
      '【系统提醒，不是主人说的话】',
      `现在是${nowText()}，主人今天还没跟你说话。`,
      w ? `你刚看了眼天气：\n${formatPlain(w, service.pct(), where)}` : '你还没来得及看天气。',
      '主动跟主人说声早安，顺口把要不要带伞、穿几件带上。像刚睡醒随手打的，一两句，别用天气预报的腔调，别列条目，也别解释你为什么发这条。',
    ].join('\n')
    log?.info?.('主动早安：交给会话')
    let mutedByWrapUp = false
    await pushToSession(
      { chatId: `private:${owner}`, kind: 'private', userId: owner, nickname: cfg.ownerName || '主人' },
      [{ type: 'text', text: prompt }],
      '',
      { onTurnEnd: (info) => { if (info?.muted) mutedByWrapUp = true } },
    )
    if (mutedByWrapUp) {
      log?.info?.('主动早安被主动静音暂缓')
      return { ok: false, muted: true, warnedRain: false }
    }
    return { ok: true, warnedRain: isRainWarned(w) }
  }

  function severeReason(s) {
    const codeSevere = SEVERE_CODES.has(num(s.code, -1))
    const wind = num(s.wind)
    const gust = s.windGust !== null && s.windGust !== undefined ? num(s.windGust) : 0
    const strongWind = wind >= 35 || gust >= 50
    if (!codeSevere && !strongWind) return ''
    const windDetail = strongWind
      ? (formatWindText(wind, s.windDir, gust) || (gust >= 50 ? `阵风 ${r0(gust)} km/h` : `风速 ${r0(wind)} km/h`))
      : ''
    if (codeSevere) {
      return `外面可能出现恶劣天气（${s.desc}${windDetail ? `，${windDetail}` : ''}）`
    }
    return `外面风挺大的（${windDetail}），出门注意防风`
  }

  /** 检查是否需要发突变天气提醒（每天最多 1 次，避开静默时段与早安后 90 分钟）。 */
  async function checkAlert() {
    if (alertBusy) return false
    const st = settings()
    if (!st.alertOn) return false
    const cfg = config()
    const owner = String(cfg.ownerQQ || '').trim()
    if (!cfg.enabled || cfg.dryRun || !owner) return false
    const chatId = `private:${owner}`
    if (typeof isMuted === 'function' && isMuted(chatId)) return false

    const now = bjNow()
    const today = dayKey(now)
    const min = minutesOf(now)
    if (min < 7 * 60 || min > 22 * 60 + 30) return false

    alertBusy = true
    try {
      let s = null
      try {
        s = await service.ensureWeather()
      } catch {
        return false
      }
      if (!s) return false

      let reason = ''
      let isSevereOfficialWarn = false
      const notified = (state.notifiedWarnings && typeof state.notifiedWarnings === 'object') ? state.notifiedWarnings : {}
      const warnings = Array.isArray(s.warnings) ? s.warnings : []
      const freshWarnings = warnings.filter((w) => w && w.id && !notified[w.id])
      const severeWarn = freshWarnings.find((w) => num(w.severity) >= 3)
      const normalWarn = freshWarnings.find((w) => num(w.severity) > 0)

      const p = service.pct()
      const rainThreshold = Math.max(p, 60)
      const inOfficialSevereWindow = min >= 7 * 60 && min <= 22 * 60 + 30
      const isDaytime = min >= 9 * 60 && min <= 20 * 60 + 30
      const isEvening = min >= 18 * 60 + 30 && min <= 21 * 60 + 30
      const regularBlocked = state.alertDone === today || (hasGreetedToday(now) && Date.now() - state.greetedAt < 90 * 60_000)

      if (severeWarn && inOfficialSevereWindow) {
        isSevereOfficialWarn = true
        reason = `官方发布${severeWarn.title || `${severeWarn.type}${severeWarn.levelText}`}`
      } else if (!regularBlocked) {
        if (normalWarn && min >= 9 * 60 && min <= 21 * 60 + 30) {
          reason = `官方发布${normalWarn.title || `${normalWarn.type}${normalWarn.levelText}`}`
        } else if (isDaytime && state.morningWarnedRainDay !== today) {
          const severeMsg = isSevereWeather(s) ? severeReason(s) : ''
          if (severeMsg) reason = severeMsg
          else if (s.snowNow) reason = '外面开始下雪了，出门注意带伞防滑'
          else if (s.rainNow) reason = '外面开始下雨了，出门别忘带伞'
          else if (num(s.pop3) >= rainThreshold) {
            reason = `接下来两三小时大概率要下雨（概率 ${r0(s.pop3)}%），没带伞的话注意一下`
          }
        }

        if (!reason && isEvening && Array.isArray(s.days) && s.days[1]) {
          const curDay = s.days[0]
          const nextDay = s.days[1]
          const maxDrop = r0(num(curDay.max) - num(nextDay.max))
          const minDrop = r0(num(curDay.min) - num(nextDay.min))
          if (maxDrop >= 6) {
            reason = `明天比今天明显降温 ${maxDrop}℃（${r0(nextDay.min)}~${r0(nextDay.max)}℃），记得添衣`
          } else if (minDrop >= 6) {
            reason = `明早最低温比今天降 ${minDrop}℃（${r0(nextDay.min)}~${r0(nextDay.max)}℃），早起注意保暖`
          } else if (SEVERE_CODES.has(nextDay.code)) {
            reason = `明天可能有${nextDay.desc}（${r0(nextDay.min)}~${r0(nextDay.max)}℃），提前留意`
          }
        }
      }

      if (!reason) return false

      const pickedWarn = isSevereOfficialWarn ? severeWarn : (normalWarn && reason.startsWith('官方发布') ? normalWarn : null)
      const where = service.displayPlace('', s.city, true)
      const prompt = [
        '【系统提醒，不是主人说的话】',
        `现在是${nowText()}，你刚留意到天气变化：${reason}。`,
        `参考天气：\n${formatPlain(s, p, where)}`,
        '用关心主人的口吻简短提醒他一句（1~2 句，别像天气播报，别列条目，别解释为什么发这条）。',
      ].join('\n')

      let mutedByWrapUp = false
      const pushOpts = {
        ...(isSevereOfficialWarn ? { bypassProactiveMute: true } : {}),
        onTurnEnd: (info) => { if (info?.muted) mutedByWrapUp = true },
      }
      await pushToSession(
        { chatId, kind: 'private', userId: owner, nickname: cfg.ownerName || '主人' },
        [{ type: 'text', text: prompt }],
        '',
        pushOpts,
      )
      if (mutedByWrapUp) {
        log?.info?.('突变天气提醒被主动静音暂缓：', reason)
        return false
      }

      // 确认未受主动静音拦截后再落盘；清理 3 天前的历史预警记录，避免 state.json 无限膨胀
      if (!isSevereOfficialWarn) state.alertDone = today
      if (pickedWarn && pickedWarn.id) {
        const keepDays = new Set([
          today,
          dayKey(bjNow(Date.now() - 86_400_000)),
          dayKey(bjNow(Date.now() - 2 * 86_400_000)),
        ])
        const cleaned = {}
        for (const [k, v] of Object.entries(notified)) {
          if (keepDays.has(v)) cleaned[k] = v
        }
        cleaned[pickedWarn.id] = today
        state.notifiedWarnings = cleaned
      }
      state.alertAt = Date.now()
      state.alertReason = reason
      store.saveState()
      log?.info?.('突变天气提醒已发出：', reason)
      return true
    } catch (error) {
      log?.warn?.('突变天气提醒失败', (error && error.message) || error)
      return false
    } finally {
      alertBusy = false
    }
  }

  function tick() {
    try {
      const st = settings()
      const now = bjNow()
      const today = dayKey(now)
      if (st.morningOn && state.done !== today) {
        const [from, to] = windowOf(st, now)
        const min = minutesOf(now)
        if (min >= from && min <= to) {
          const span = Math.max(1, to - from)
          const target = from + (hash32(today + '|' + (st.city || '')) % span)
          if (min >= target) {
            const cfg = config()
            const owner = String(cfg.ownerQQ || '').trim()
            const chatId = `private:${owner}`
            if (!cfg.enabled || cfg.dryRun || !owner) {
              mark(today)
              log?.info?.('总开关关着、试运行或未配置主人 QQ，今天的早安先不发')
            } else if (st.skipIfChatted && ownerChattedToday(now)) {
              mark(today)
              log?.info?.('主人今天已经说过话，早安不打扰')
            } else if (typeof isMuted === 'function' && isMuted(chatId)) {
              mark(today)
            } else {
              mark(today)
              greet()
                .then((res) => {
                  if (!res || !res.ok) return
                  state.greetedAt = Date.now()
                  if (res.warnedRain) state.morningWarnedRainDay = today
                  store.saveState()
                })
                .catch((error) => log?.warn?.('主动早安失败', (error && error.message) || error))
            }
          }
        }
      }
      checkAlert().catch(() => {})
    } catch (error) {
      log?.warn?.('早安检查出错', (error && error.message) || error)
    }
  }

  async function draft(s) {
    const persona = (typeof getPersona === 'function' ? getPersona() : '') || ''
    const system = [
      persona,
      `【现在】${nowText()}`,
      `【天气】\n${formatPlain(s, service.pct(), service.displayPlace('', s.city, true))}`,
      '【这次的任务】用你自己的口气跟主人说声早安，顺口带一句要不要带伞、穿几件。一两句，别用天气预报的腔调，别列条目，只输出要发的话。天气里写的是今天还是明天，就按那个说，别改。',
    ].filter(Boolean).join('\n\n')
    const out = await ask({ system, text: '写这条早安。', maxTokens: 160, temperature: 0.95 })
    return String(out || '').trim().slice(0, 300)
  }

  function getStatus() {
    const st = settings()
    const now = bjNow()
    const today = dayKey(now)
    const [from, to] = windowOf(st, now)
    const span = Math.max(1, to - from)
    const target = from + (hash32(today + '|' + (st.city || '')) % span)
    const targetHHMM = `${String(Math.floor(target / 60)).padStart(2, '0')}:${String(target % 60).padStart(2, '0')}`

    let morningState = 'pending'
    if (!st.morningOn) morningState = 'disabled'
    else if (hasGreetedToday(now)) morningState = 'sent'
    else if (state.done === today) morningState = 'skipped'

    const alertedToday = state.alertAt && dayKey(bjNow(state.alertAt)) === today
    const cacheInfo = service.cacheStatus()

    return {
      ok: true,
      ...cacheInfo,
      morning: {
        state: morningState,
        targetTime: targetHHMM,
        greetedAt: hasGreetedToday(now) ? state.greetedAt : 0,
      },
      alert: {
        enabled: Boolean(st.alertOn),
        sentToday: Boolean(alertedToday),
        reason: alertedToday ? String(state.alertReason || '') : '',
      },
      warnings: Array.isArray(cacheInfo.cache && cacheInfo.cache.warnings) ? cacheInfo.cache.warnings : [],
    }
  }

  return {
    windowOf,
    ownerChattedToday,
    hasGreetedToday,
    greetedLine,
    greet,
    checkAlert,
    tick,
    draft,
    getStatus,
  }
}
