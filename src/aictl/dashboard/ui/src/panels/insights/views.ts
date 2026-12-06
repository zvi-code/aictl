import { createEffect, createMemo, createSignal } from 'solid-js'
import { fetchV2, V2ReadError, v2Url, type V2QueryParams } from '../../data/v2'
import type { PanelContext } from '../types'
import type { CardId } from './insightsModel'

/** The analyses of the Insights screen: each is a view of its own, opened from the list at the left
    (`screen=insights&view=<id>`). The title is written once here; the list and the view's heading read it. */
export const lenses = ['pulse', 'frontier', 'cache', 'friction', 'orchestration', 'delivery', 'process'] as const
export type LensId = typeof lenses[number]
export type InsightView = { id: CardId | LensId; title: string; group: string; subtitle?: string }
export const isLens = (id: InsightView['id']): id is LensId => lenses.some(lens => id === lens)
const studio = 'Analyses'
export const INSIGHT_VIEWS: readonly InsightView[] = [
  { id: 'pulse', title: 'Activity & Patterns', group: studio },
  { id: 'frontier', title: 'Models & Reasoning Effort', group: studio },
  { id: 'cache', title: 'Cache, Context & Compaction', group: studio },
  { id: 'friction', title: 'Tools, Hooks & Permissions', group: studio },
  { id: 'orchestration', title: 'Agents, Workflows & Lineage', group: studio },
  { id: 'delivery', title: 'Projects & Delivery', group: studio },
  { id: 'process', title: 'Process, Plans & Todos', group: studio },
  { id: 'pause', title: 'Cost after idle gaps', group: 'Cost and context' },
  { id: 'carry', title: 'Context carry', group: 'Cost and context' },
  { id: 'context', title: 'Context weight', group: 'Cost and context' },
  { id: 'fixed', title: 'Fixed context overhead', group: 'Cost and context' },
  { id: 'subagents', title: 'Spend in subagents', group: 'Cost and context' },
  { id: 'time', title: 'Where the time goes', group: 'Time' },
  { id: 'durations', title: 'Where session time goes', group: 'Time' },
  { id: 'autonomy', title: 'Work per instruction', group: 'Time' },
  { id: 'failures', title: 'After a failure', group: 'Tool calls' },
  { id: 'rereads', title: 'Repeated file reads', group: 'Tool calls' },
  { id: 'skills', title: 'Skills', group: 'Tool calls' },
  { id: 'mcp', title: 'MCP servers', group: 'Tool calls' },
  { id: 'kql', title: 'Kusto queries', group: 'Tool calls' },
  { id: 'flows', title: 'Flows', group: 'Sessions and changes' },
  { id: 'problems', title: 'Problem sessions', group: 'Sessions and changes' },
  { id: 'changes', title: 'What the agents changed', group: 'Sessions and changes' },
  { id: 'verified', title: 'Verified before commit', group: 'Sessions and changes' },
  { id: 'orientation', title: 'Orientation cost by repository', group: 'Sessions and changes' },
  { id: 'repos', title: 'Work by repository', group: 'Repositories and models' },
  { id: 'models', title: 'Model report on your own work', group: 'Repositories and models' },
  { id: 'v2', title: 'Patterns & routing', group: 'Repositories and models',
    subtitle: 'Compare machines, trace repeating signals to sessions, and follow model routing and repository changes.' },
]

/** The view an address names; the first one when it names none or one that does not exist. */
export const insightView = (id: string | null | undefined): InsightView =>
  INSIGHT_VIEWS.find(view => view.id === (id === 'v2' ? 'pulse' : id)) ?? INSIGHT_VIEWS[0]

/** The views in list order, under their group names. */
export function insightGroups(): { group: string; views: InsightView[] }[] {
  const groups: { group: string; views: InsightView[] }[] = []
  for (const view of INSIGHT_VIEWS) {
    if (view.id === 'v2') continue // Historical bookmark; Pulse is its landing lens.
    const last = groups.at(-1)
    if (last?.group === view.group) last.views.push(view)
    else groups.push({ group: view.group, views: [view] })
  }
  return groups
}

/** `nodeId()` names an explicitly chosen machine only. Resolve “This node” before any fleet-capable read. */
export function createTelemetryScope(context: () => PanelContext) {
  const known = createMemo(() => {
    const ctx = context()
    if (ctx.scope() === 'node') return ctx.nodeId()
    const board = ctx.scope() === 'local' ? ctx.board('node_scope') : undefined
    return board?.kind === 'local' ? board.node_id : undefined
  })
  const lookup = createMemo(() => context().scope() === 'local' && !known()
    ? context().detail<{ local_node?: { node_id?: string } }>(() => '/api/board/nodes?view=nodes&scope=fleet', undefined, { settled: true })
    : undefined)
  const node = () => known() || lookup()?.()?.data?.local_node?.node_id || undefined
  const failed = () => context().scope() === 'node' || ['error', 'stale', 'ready'].includes(lookup()?.()?.status || '')
  return { node, ready: () => context().scope() === 'fleet' || !!node(),
    banner: () => ({ state: failed() ? 'error' as const : 'loading' as const,
      message: failed() ? 'Cannot identify this machine. Choose a named node or All nodes.' : 'Identifying this machine…',
      onRetry: lookup()?.retry }) }
}

/** Each view settles independently; never reuse an answer from a previous scope. */
export function createTelemetryRead<T>(route: string, params: () => V2QueryParams | undefined,
  revision: () => number = () => 0) {
  const url = createMemo(() => {
    const query = params()
    return query && v2Url(route, query)
  })
  type State = { status: 'loading' | 'ready' | 'offline' | 'error'; rows: T[]; message?: string }
  const [read, setRead] = createSignal<State>({ status: 'loading', rows: [] })
  const [attempt, retry] = createSignal(0)
  createEffect(() => [url(), revision(), attempt()] as const, ([path]) => {
    setRead({ status: 'loading', rows: [] })
    if (!path) return
    const controller = new AbortController()
    void fetchV2<T>(path, undefined, controller.signal).then(result => {
      if (!Array.isArray(result.rows)) throw new Error('Invalid telemetry response: missing rows.')
      if (!controller.signal.aborted) setRead({ status: 'ready', rows: result.rows })
    }).catch((err: unknown) => {
      if (!controller.signal.aborted) setRead({
        status: err instanceof V2ReadError && err.offline ? 'offline' : 'error', rows: [],
        message: err instanceof Error ? err.message : String(err),
      })
    })
    return () => controller.abort()
  })
  return {
    rows: () => read().rows,
    ready: () => read().status === 'ready',
    banner: (name: string) => {
      const { status, message } = read()
      return { state: status === 'ready' ? 'empty' as const : status, message: message ? `${name}: ${message}` : name,
        onRetry: status === 'error' ? () => retry(n => n + 1) : undefined }
    },
  }
}

export const patternGroups: Record<string, readonly [label: string, group: string, tab: string]> = {
  thinking_drop: ['Thinking drops', 'Thinking Drops', 'thinking'],
  websocket_fallback: ['WS fallbacks', 'WS Fallbacks', 'flow'],
  tool_failure_streak: ['Tool streaks', 'Tool Streaks', 'errors'],
  cache_break: ['Cache breaks', 'Cache Breaks', 'v2'],
  cache_read_drop: ['Cache read drops', 'Cache Breaks', 'v2'],
  permission_denial_burst: ['Permission denials', 'Permissions & Sandbox', 'v2'],
  sandbox_bypass_requested: ['Sandbox bypass requests', 'Permissions & Sandbox', 'v2'],
  assisted_approval: ['Assisted approvals', 'Permissions & Sandbox', 'v2'],
  hook_hotspot: ['Hook hotspots', 'Hook Hotspots', 'v2'],
  fusion_degraded: ['Degraded fusion', 'Fusion', 'v2'],
  compaction_churn: ['Compaction churn', 'Compaction', 'v2'],
}
export const patternInfo = (family: string) => patternGroups[family] ?? [family.replaceAll('_', ' '), family, 'v2']
