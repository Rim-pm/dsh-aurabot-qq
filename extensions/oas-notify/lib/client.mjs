import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { clean, loadJson } from './utils.mjs'

export function createOasClient({ settings, readPolicyMap, policyFile, fetchImpl }) {
  // 每次读盘，面板/手改文件都能立刻生效；文件不存在/解析失败 = 空策略 = 不限制。
  function policyMap() {
    if (typeof readPolicyMap === 'function') return readPolicyMap()
    if (!policyFile) return {}
    const p = loadJson(policyFile, { instances: {} })
    return p && typeof p.instances === 'object' && p.instances ? p.instances : {}
  }
  // 只加 actions/hidden 字段，不改任何旧字段；没配的实例原样返回。
  // 返回新对象/新数组，宿主对 status 做了缓存，原地改会串到别的路由。
  function applyInstancePolicy(instances) {
    if (!Array.isArray(instances)) return instances
    const map = policyMap()
    return instances.map((it) => {
      if (!it || typeof it !== 'object') return it
      if (!Object.hasOwn(map, it.name)) return it
      const entry = map[it.name]
      if (!entry || typeof entry !== 'object') return it
      const out = { ...it }
      // 空数组 = 一条都不给（只读），故意跟「没配」区分开。
      if (Array.isArray(entry.actions)) out.actions = entry.actions.map((x) => clean(x, 40)).filter(Boolean)
      if (entry.hidden === true) out.hidden = true
      return out
    })
  }

  function readDeploy(file) {
    try {
      const text = readFileSync(file, 'utf8')
      const host = /^\s*WebuiHost\s*:\s*['"]?([^'"\s#]+)/m.exec(text)?.[1]
      const port = /^\s*WebuiPort\s*:\s*['"]?(\d+)/m.exec(text)?.[1]
      return { host: host || '127.0.0.1', port: port ? Number(port) : 22288 }
    } catch (error) {
      return null
    }
  }

  function baseUrl() {
    const direct = clean(settings().baseUrl, 300)
    if (direct) return direct.replace(/\/+$/, '')
    const dir = clean(settings().oasDir, 500)
    if (dir) {
      const y = readDeploy(join(dir, 'config', 'deploy.yaml'))
      if (y) return `http://${y.host}:${y.port}`
    }
    return 'http://127.0.0.1:22288'
  }

  async function fetchJson(path, timeoutMs = 5000) {
    const doFetch = fetchImpl || globalThis.fetch
    let res
    try {
      res = await doFetch(baseUrl() + path, {
        signal: AbortSignal.timeout(timeoutMs),
        headers: { 'user-agent': 'aurabot-oas-notify/0.2' },
      })
    } catch (error) {
      const cause = error.cause?.code || error.cause?.message
      throw new Error(cause ? `${error.message}（${cause}）` : error.message)
    }
    if (!res.ok) throw new Error(`OAS ${path} HTTP ${res.status}`)
    return res.json()
  }

  const fetchStatus = (timeoutMs = 5000) => fetchJson('/home/status', timeoutMs)

  async function fetchConfigList() {
    const j = await fetchJson('/config_list')
    const list = Array.isArray(j) ? j : (Array.isArray(j?.list) ? j.list : [])
    return list.map((x) => (typeof x === 'string' ? clean(x, 80) : clean(x?.name || x?.config_name || '', 80))).filter(Boolean)
  }

  function allowedInstance(name) {
    const raw = String(settings().instances || '').trim()
    if (!raw) return true
    const list = raw.split(/[\n,，;；]+/).map((x) => x.trim()).filter(Boolean)
    return !list.length || list.includes(name)
  }

  return { policyMap, applyInstancePolicy, fetchStatus, fetchConfigList, allowedInstance }
}
