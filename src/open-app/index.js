import { createOpenAppKit } from './kit.js'
import { mountCoreOpenApp } from './core.js'
import { mountLittleNotesAdapter } from './adapters/little-notes.js'
import { createOpenAppFallback } from './fallback.js'

export function mountOpenApp({
  getBridge, getConfig, setConfig, readBody, send, route,
  kit = createOpenAppKit({ getBridge, getConfig, readBody, send, route }),
  ...deps
}) {
  mountCoreOpenApp(kit, { getConfig, setConfig, readBody, ...deps })
  mountLittleNotesAdapter(kit, { getConfig, readBody, ...deps })
  const { handleFallback } = createOpenAppFallback({ kit, getConfig, mods: deps.mods, dataDir: deps.dataDir })
  return { ...kit, handleFallback }
}
