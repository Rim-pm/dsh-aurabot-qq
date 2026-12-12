import { randomInt } from 'node:crypto'
import * as oasApp from './app-data.mjs'

/** 构造 OAS 手机控制台的 10 条路由定义，供 mobile-console 反向挂载或单测直接调用。 */
export function createOasAppRouteDefs({
  api,
  dataDir: injectedDataDir, settings, ownerQQ, fetchStatus, fetchConfigList, applyInstancePolicy, catalog,
  controlAction, muteAlert, unmuteAlert,
}) {
  const dataDir = injectedDataDir ?? (typeof api?.dataDir === 'function' ? api.dataDir() : '')
  async function readBody(req) {
    if (typeof api?.core?.http?.body === 'function') {
      try { return (await api.core.http.body(req)) || {} } catch {}
    }
    return req?.body && typeof req.body === 'object' ? req.body : {}
  }
  function query(req) {
    if (typeof api?.core?.http?.query === 'function') {
      try { return api.core.http.query(req) || {} } catch {}
    }
    if (req?.query && typeof req.query === 'object') return req.query
    try {
      const url = new URL(String(req?.url || ''), 'http://127.0.0.1')
      return Object.fromEntries(url.searchParams.entries())
    } catch {
      return {}
    }
  }
  const oasSettings = () => oasApp.appSettingsOf(settings(), ownerQQ())
  const oasRev = () => oasApp.revOf(settings())
  const oasPayload = () => ({
    alerts: oasApp.normalizeAlerts(oasApp.readOasAlerts(dataDir)),
    actions: oasApp.normalizeActions(oasApp.readOasActions(dataDir)),
  })
  // overview 与 stats 首屏并发；2 秒 TTL 避免把 /home/status 打两遍，也保证 3 秒内返回。
  let oasStatusCache = { at: 0, p: null }
  const oasStatusOnce = () => {
    if (oasStatusCache.p && Date.now() - oasStatusCache.at < 2000) return oasStatusCache.p
    const p = Promise.resolve().then(() => fetchStatus(2500)).catch(() => null)
    oasStatusCache = { at: Date.now(), p }
    return p
  }
  const checkParams = async (spec, params) => {
    const p = params && typeof params === 'object' ? params : {}
    const specParams = spec.params && typeof spec.params === 'object' ? spec.params : {}
    const instances = Array.isArray(p.instances) ? p.instances.map(String).filter(Boolean) : []
    if (specParams.instances) {
      let names
      try {
        names = await fetchConfigList()
      } catch (error) {
        return { ok: false, code: 400, message: `先确认实例名：查不到 OAS 实例列表（${error.message}）` }
      }
      if (specParams.instances === 'required' && !instances.length) {
        return { ok: false, code: 400, message: '要操作哪个实例？', instances: names }
      }
      const bad = instances.filter((name) => !names.includes(name))
      if (bad.length) return { ok: false, code: 400, message: `没有这些实例：${bad.join('、')}。现有：${names.join('、') || '（空）'}`, instances: names }
    }
    if (specParams.task && !String(p.task || '').trim()) return { ok: false, code: 400, message: '要跑哪个任务？' }
    if (specParams.script) {
      const script = String(p.script || '').trim()
      if (!script) return { ok: false, code: 400, message: '要执行哪个脚本？' }
      if (!script.endsWith('.py') || script.startsWith('/') || /^[A-Za-z]:/.test(script) || script.includes('..') || /[\s;&|`$<>"'*?]/.test(script)) {
        return { ok: false, code: 400, message: '脚本路径要相对 OAS 项目目录、以 .py 结尾，不能是绝对路径或含 ..' }
      }
    }
    return null
  }

  const confirmTokens = new Map()
  const controlRequests = new Map()
  const riskHits = new Map()
  const riskClientIp = (req) => {
    if (api?.config?.()?.security?.trustedProxy === true) {
      const xff = String(req?.headers?.['x-forwarded-for'] || '').split(',')[0]?.trim()
      if (xff) return xff
    }
    return req?.socket?.remoteAddress || req?.connection?.remoteAddress || 'local'
  }
  const allowRisk = (req, risk, now) => {
    const ip = riskClientIp(req)
    const key = `${risk}:${ip}`
    const hits = (riskHits.get(key) || []).filter((at) => now - at < 60_000)
    riskHits.set(key, hits)
    if (hits.length >= oasApp.RISK_LIMITS[risk]) {
      return { ok: false, retryAfter: Math.ceil((hits[0] + 60_000 - now) / 1000) }
    }
    hits.push(now)
    return { ok: true }
  }

  return [
    {
      path: '/overview',
      handler: async () => {
        const now = Date.now()
        const { alerts, actions } = oasPayload()
        const status = await oasStatusOnce()
        const backend = status?.backend && typeof status.backend === 'object'
          ? { running: status.backend.running !== false, version: status.backend.version ? String(status.backend.version) : undefined, startedAt: Number(status.backend.startedAt) || undefined }
          : { running: false }
        return {
          ok: true,
          moduleOff: false,
          ...(status && status.ok !== false ? {} : { reason: 'oas-offline' }),
          mode: oasApp.modeOf(settings()),
          settings: oasSettings(),
          backend,
          instances: Array.isArray(status?.instances)
            ? applyInstancePolicy(status.instances)
            : [],
          counts: oasApp.countsOf(alerts, actions, now),
          seq: oasApp.seqOfAlerts(alerts),
          rev: oasRev(),
          updatedAt: now,
        }
      },
    },
    {
      path: '/status',
      handler: async () => {
        const status = await oasStatusOnce()
        if (!status || status.ok === false) return { ok: false, reason: 'oas-offline', message: 'OAS 没连上' }
        return Array.isArray(status.instances)
          ? { ...status, instances: applyInstancePolicy(status.instances) }
          : status
      },
    },
    {
      path: '/alerts',
      handler: async (req) => {
        const q = query(req)
        return {
          ok: true,
          ...oasApp.listAlerts(oasApp.applyBlacklist(
            oasApp.readOasAlerts(dataDir),
            oasApp.readOasBlacklist(dataDir),
          ), {
            after: q.after,
            before: q.before,
            limit: q.limit,
            kind: q.kind,
            instance: q.instance,
            includeMuted: oasApp.boolOf(q.includeMuted),
          }),
        }
      },
    },
    {
      path: '/stats',
      handler: async (req) => {
        const q = query(req)
        const { alerts, actions } = oasPayload()
        const runs = oasApp.readRuns(settings().oasDir)
        const status = await oasStatusOnce()
        return oasApp.computeStats({
          alerts,
          actions,
          runs: runs.rows,
          runsUpdatedAt: runs.updatedAt,
          days: q.days,
          detail: q.detail || 'summary',
          runsLimit: q.runs,
          now: Date.now(),
          timezone: (() => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai' } catch { return 'Asia/Shanghai' } })(),
          live: status,
        })
      },
    },
    {
      path: '/settings',
      opts: { write: true, json: true, max: 20, bucket: 'oas:settings' },
      handler: async (req) => {
        const b = await readBody(req)
        const ext = settings()
        const currentRev = oasApp.revOf(ext)
        if (b.rev !== undefined && b.rev !== null && String(b.rev) && String(b.rev) !== currentRev) {
          return { ok: false, code: 409, message: '设置刚在别处改过，已按新的显示', settings: oasSettings(), rev: currentRev }
        }
        const patch = {}
        const changed = []
        if (b.mode !== undefined) {
          const mode = String(b.mode)
          if (!oasApp.MAIN_MODES.has(mode)) return { ok: false, code: 400, message: 'mode 只能是 on / paused / off' }
          if (mode !== oasApp.modeOf(ext)) { patch.mainMode = mode; changed.push('mode') }
        }
        for (const key of ['receiveEnabled', 'pushEnabled', 'chatEnabled', 'controlEnabled']) {
          if (typeof b[key] === 'boolean') {
            const nowOn = ext[key] !== false
            if (b[key] !== nowOn) { patch[key] = b[key]; changed.push(key) }
          }
        }
        if (b.routeMode !== undefined) {
          const route = String(b.routeMode)
          if (!oasApp.ROUTE_MODES.has(route)) return { ok: false, code: 400, message: 'routeMode 只能是 qq / app / both / split' }
          if (route !== oasApp.settingsOf(ext).routeMode) { patch.routeMode = route; changed.push('routeMode') }
        }
        if (changed.length) {
          if (typeof api?.saveSettings === 'function') api.saveSettings(patch)
          api?.log?.info?.(`[oas] App 改了设置：${changed.join(', ')}`)
        }
        const next = settings()
        return {
          ok: true,
          settings: oasApp.appSettingsOf(next, ownerQQ()),
          mode: oasApp.modeOf(next),
          rev: oasApp.revOf(next),
          changed,
          message: changed.length ? '已保存' : '没有改动',
        }
      },
    },
    {
      path: '/mute',
      opts: { write: true, json: true, max: 30, bucket: 'oas:mute' },
      handler: async (req) => {
        const b = await readBody(req)
        return muteAlert({ seq: b.seq, scope: b.scope })
      },
    },
    {
      path: '/unmute',
      opts: { write: true, json: true, max: 30, bucket: 'oas:mute' },
      handler: async (req) => {
        const b = await readBody(req)
        return unmuteAlert({ id: b.id })
      },
    },
    {
      path: '/control/catalog',
      handler: async () => ({ ok: true, actions: catalog() }),
    },
    {
      path: '/control',
      opts: { write: true, json: true, max: 60, bucket: 'oas:control' },
      handler: async (req) => {
        if (settings().controlEnabled === false) {
          return { ok: false, code: 400, message: '控制命令已关闭，先在面板打开' }
        }
        const b = await readBody(req)
        const action = String(b.action || '').trim()
        const spec = catalog().find((x) => x.id === action)
        if (!spec) return { ok: false, code: 400, message: '没有这个控制动作' }
        if (spec.enabled === false) return { ok: false, code: 400, message: '这个动作在面板里关掉了' }
        const risk = Object.hasOwn(oasApp.RISK_LIMITS, spec.risk) ? spec.risk : 'high'
        const now = Date.now()
        for (const [key, hit] of controlRequests) if (now - hit.at > 60_000) controlRequests.delete(key)
        for (const [key, hit] of confirmTokens) if (hit.expiresAt < now) confirmTokens.delete(key)
        const requestId = String(b.requestId || '').trim()
        if (requestId && controlRequests.has(requestId)) return controlRequests.get(requestId).result
        const params = b.params && typeof b.params === 'object' ? b.params : {}
        if (risk === 'extreme' && b.acknowledgeRisk !== true) {
          return { ok: false, code: 400, message: '这个操作要先确认风险（acknowledgeRisk）' }
        }
        const gate = allowRisk(req, risk, now)
        if (!gate.ok) return { ok: false, code: 429, message: '操作太频繁，请稍后再试', retryAfter: gate.retryAfter }
        if (risk !== 'low' && !b.confirm) {
          const bad = await checkParams(spec, params)
          if (bad) return bad
          let token
          do { token = String(randomInt(100_000, 1_000_000)) } while (confirmTokens.has(token))
          confirmTokens.set(token, { action, paramsKey: JSON.stringify(params), requestId, expiresAt: now + 30_000 })
          return { ok: true, needConfirm: true, token, expiresAt: now + 30_000, message: `要${spec.label || action}？30 秒内自动确认提交` }
        }
        if (risk !== 'low') {
          const token = confirmTokens.get(String(b.confirm))
          if (!token || token.expiresAt < now) return { ok: false, code: 400, message: '确认凭证过期了，请重新操作' }
          if (token.action !== action) return { ok: false, code: 400, message: '确认凭证和动作对不上' }
          if (token.paramsKey !== JSON.stringify(params)) return { ok: false, code: 400, message: '确认凭证和参数对不上' }
          if (requestId && token.requestId && token.requestId !== requestId) return { ok: false, code: 400, message: '确认凭证和请求对不上' }
          confirmTokens.delete(String(b.confirm))
        }
        const result = controlAction(action, params, { source: 'app', requestId })
        if (!requestId) return result
        const entry = { at: Infinity, result }
        controlRequests.set(requestId, entry)
        try {
          return await result
        } catch (error) {
          controlRequests.delete(requestId)
          throw error
        } finally {
          entry.at = now
        }
      },
    },
    {
      path: '/actions',
      handler: async (req) => {
        const q = query(req)
        return {
          ok: true,
          ...oasApp.listActions(oasApp.readOasActions(dataDir), {
            after: q.after,
            before: q.before,
            limit: q.limit,
          }),
        }
      },
    },
  ]
}

export function mountOasAppRoutes(api, deps) {
  const defs = createOasAppRouteDefs({ api, ...deps })

  const attach = () => {
    const mc = api?.use?.('mobile-console')
    if (typeof mc?.registerNamespace !== 'function') return false
    mc.registerNamespace('oas', defs, { moduleId: 'oas-notify' })
    return true
  }

  const mounted = attach()
  api?.on?.('module/start', (id) => {
    if (id === 'mobile-console') attach()
  })
  api?.onDispose?.(() => {
    try { api?.use?.('mobile-console')?.unregisterNamespace?.('oas') } catch {}
  })
  return mounted
}
