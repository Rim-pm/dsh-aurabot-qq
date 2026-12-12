// 天气数据源编排：优先 Open-Meteo，网络故障时自动回退 wttr.in；城市不存在直接上抛。

import { CityNotFoundError } from './http.mjs'
import { fetchOpenMeteo } from './open-meteo.mjs'
import { fetchWttr } from './wttr.mjs'

export { CityNotFoundError }

/** 创建天气解析器。 */
export function createWeatherResolver({ store, fetchImpl = null, log, fetchOpts = {} } = {}) {
  const baseOpts = fetchImpl ? { ...fetchOpts, fetchImpl } : fetchOpts

  async function resolve(name) {
    const geo = store ? store.geo : {}
    const saveGeo = store && typeof store.saveGeo === 'function' ? () => store.saveGeo() : null
    try {
      return await fetchOpenMeteo(name, geo, saveGeo, baseOpts)
    } catch (err) {
      if (err instanceof CityNotFoundError) throw err
      try {
        const data = await fetchWttr(name, baseOpts)
        log?.info?.('主天气源不可用，已切换备用源：', `${name} (${data.source})`)
        return data
      } catch {
        throw err
      }
    }
  }

  return { resolve }
}
