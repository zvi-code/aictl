import { createLiveClient } from './data/live'
import { boardLiveRequest, parseFilters, readScreen } from './data/filters'
import { boardNodeScope, loadToolFilter, redirectOf } from './data/urlState'
import { FLEET_FALLBACK_NOTICE, resolveDefaultScope } from './data/defaultScope'
import { createBuildWatch, pollBuild, takeUpdatedNotice } from './data/buildWatch'
import { reloadMissingChunk } from './drawer/chunkRecovery'
import { drawerEventSource } from './drawer/liveAgent'
import { offlineCopy } from './offline/mode'
import './assets/fonts/fonts.css'

window.addEventListener('vite:preloadError', event => {
  if (reloadMissingChunk((event as Event & { payload: unknown }).payload, Date.now(), sessionStorage, () => location.reload())) {
    event.preventDefault()
  }
})
// An offline copy reads the windows the page read when it was saved.
const startedAt = offlineCopy()?.startedAt ?? Date.now() / 1000
async function start() {
  const offline = !!offlineCopy()
  const updated = offline ? undefined : takeUpdatedNotice()
  // After `aictl update`, a new dashboard build reloads this page at the same address. An offline copy has no server.
  const builds = createBuildWatch()
  if (!offline) pollBuild(builds)
  const fellBack = offline ? false : await resolveDefaultScope(location.search)
  const search = redirectOf(location.search) ?? location.search
  const client = createLiveClient({ ...boardLiveRequest(parseFilters(search), loadToolFilter(search), readScreen(search), startedAt),
    eventSource: drawerEventSource, onBuild: builds.see })
  if (boardNodeScope(search) === 'local') client.start()
  const { mount } = await import('./shell/Shell')
  const notice = [updated, fellBack ? FLEET_FALLBACK_NOTICE : undefined].filter(Boolean).join(' ')
  mount(document.getElementById('app')!, client, startedAt, notice || undefined)
}
void start()
