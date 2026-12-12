// HTTP 请求封装：超时、5xx/429 轻量重试、错误分类，支持依赖注入 fetchImpl。

export const FETCH_TIMEOUT_MS = 6000

export class CityNotFoundError extends Error {
  constructor(message) {
    super(message)
    this.name = 'CityNotFoundError'
    this.code = 'CITY_NOT_FOUND'
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function isTransientStatus(status) {
  return status === 429 || (status >= 500 && status <= 599)
}

export async function getJson(url, { retries = 1, retryDelayMs = 350, timeoutMs = FETCH_TIMEOUT_MS, fetchImpl = null } = {}) {
  let lastErr = null
  for (let i = 0; i <= retries; i++) {
    try {
      // 每次调用时再读取 globalThis.fetch，兼容测试动态替换全局 fetch
      const fn = fetchImpl || globalThis.fetch
      const res = await fn(url, {
        headers: { 'user-agent': 'aurabot-weather/1.1' },
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (!res.ok) {
        const err = new Error(`天气接口 HTTP ${res.status}`)
        err.status = res.status
        if (i < retries && isTransientStatus(res.status)) {
          lastErr = err
          if (retryDelayMs > 0) await sleep(retryDelayMs)
          continue
        }
        throw err
      }
      return await res.json()
    } catch (error) {
      if (error && error.status && !isTransientStatus(error.status)) throw error
      lastErr = error
      if (i < retries && retryDelayMs > 0) await sleep(retryDelayMs)
    }
  }
  throw lastErr
}
