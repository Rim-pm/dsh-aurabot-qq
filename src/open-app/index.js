import { createOpenAppKit } from './kit.js'
import { mountCoreOpenApp } from './core.js'
import { mountLittleNotesAdapter } from './adapters/little-notes.js'

export function mountOpenApp({ getBridge, getConfig, setConfig, readBody, send, route, ...deps }) {
  const kit = createOpenAppKit({ getBridge, getConfig, readBody, send, route })
  mountCoreOpenApp(kit, { getConfig, setConfig, readBody, ...deps })
  mountLittleNotesAdapter(kit, { getConfig, readBody, ...deps })
  return kit
}
