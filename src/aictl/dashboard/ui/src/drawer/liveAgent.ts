import { createMemo, type Accessor } from 'solid-js'
import type { DetailAgent, DetailAgentFlow, DetailAgentTranscript, TopicHistoryAgent } from '../data/contract.gen'
import type { LiveClient } from '../data/live'
import type { DetailResource, DetailState, PanelContext } from '../panels/types'
import { useReadEverything } from '../offline/mode'

interface Views { detail: DetailAgent; flow: DetailAgentFlow; transcript: DetailAgentTranscript }
type View = keyof Views

let watch = ''

export function drawerEventSource(url: string) {
  const [route, search] = url.split('?', 2)
  const params = new URLSearchParams(search)
  if (!watch || params.get('history') === '0') return new EventSource(url)
  params.set('agent_watch', watch)
  return new EventSource(`${route}?${params}`)
}

export function supportsLiveAgent(client: LiveClient) {
  const topics = client.store.meta.capabilities?.topics
  return topics != null && typeof topics === 'object' && 'history.agent' in topics
}

export function agentView(tab?: string): View {
  // KQL reads the detail's scope part (the session's id, node and Kusto link), not the flow.
  return tab === 'transcript' ? 'transcript' : tab === 'flow' || tab === 'timeline' || !tab ? 'flow' : 'detail'
}

// The last streamed answer of each watched view: a tab that changes the watch reads the stream again from a new
// snapshot, and a view that was shown before shows its answer, as being read again, until the snapshot has it.
// A few views of the sessions last open; all of them go when no session is watched.
export const KEPT_VIEWS = 6
const streamed = new Map<string, unknown>()
function keepStreamed(key: string, value: unknown) {
  streamed.delete(key)
  streamed.set(key, value)
  for (const old of streamed.keys()) if (streamed.size > KEPT_VIEWS) streamed.delete(old)
}

export function selectAgentWatch(client: LiveClient, agentId?: string, tab?: string) {
  const next = agentId ? `${agentView(tab)}:${agentId}` : ''
  if (!next) streamed.clear()
  if (next === watch) return
  watch = next
  client.resync()
}

/** `settled`: the session has ended, so what is stored of it does not change: a tab opened again reads nothing. */
export function watchedDetail<V extends View>(
  ctx: PanelContext, view: V, id: Accessor<string>, endpoint: Accessor<string | undefined>, live: Accessor<boolean>,
  settled?: Accessor<boolean>,
): DetailResource<Views[V]> & { streaming: Accessor<boolean> } {
  // An offline copy, and the off-screen reader of a copy being saved, read every view by its route: the stream is not recorded.
  const everything = useReadEverything()
  const useStream = () => ctx.scope() === 'local' && live() && !everything() &&
    (supportsLiveAgent(ctx.client) || (!ctx.client.store.meta.capabilities && !ctx.client.status.error))
  const received = createMemo(() => {
    if (!useStream()) return
    for (const entity of ctx.client.store.topic('history.agent')?.values() ?? []) {
      const current = entity.data as TopicHistoryAgent
      if (current.agent_id === id() && current.view === view) return current
    }
  })
  const useRead = () => !useStream() || received()?.status === 413
  const read = ctx.detail<Views[V]>(createMemo(() => useRead() ? endpoint() : undefined), undefined, { settled })
  return Object.assign(createMemo((): DetailState<Views[V]> | undefined => {
    if (useRead()) return read()
    const data = received(), key = `${view}:${id()}`
    if (data?.value != null) {
      keepStreamed(key, data.value)
      return { status: ctx.client.status.connected ? 'ready' : 'stale', data: data.value as Views[V], error: null }
    }
    if (data != null) return { status: 'error', data: undefined, error: `HTTP ${data.status}` }
    const before = streamed.get(key) as Views[V] | undefined
    if (before != null) return { status: ctx.client.status.error ? 'stale' : 'refreshing', data: before, error: null }
    return { status: 'loading', data: undefined, error: null }
  }), { retry: () => { if (useRead()) read.retry(); else ctx.client.resync() }, streaming: () => !useRead() })
}
