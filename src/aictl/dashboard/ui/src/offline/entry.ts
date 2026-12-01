// The entry of the offline page (offline.html): with a saved copy in the page, every read is answered from it and
// the page opens on the address it was saved at; without one it is the live dashboard.
import { readOfflineCopy } from './bundle'
import { enterOffline } from './mode'
import { installOffline } from './shim'
import { setDefaultNodeScope } from '../data/urlState'

async function open() {
  try {
    const copy = await readOfflineCopy(document)
    if (copy) {
      installOffline(copy.answers, globalThis, copy.meta.layers)
      enterOffline(copy.meta)
      setDefaultNodeScope(copy.meta.defaultScope)
      // A file opened from disk may change only its query (Chromium); a page that may not change it at all still opens.
      try { history.replaceState(null, '', location.pathname + copy.meta.search) } catch { /* shown without the address */ }
    }
  } catch (error) {
    document.getElementById('app')!.textContent = `This offline copy could not be read: ${error instanceof Error ? error.message : String(error)}`
    return
  }
  await import('../main')
}
void open()
