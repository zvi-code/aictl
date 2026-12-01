// The agents list as a tree: sessions with their subagents under them.
// Pure functions only, so naming, order and the parent summary are tested without a DOM.
import { fmtUsd } from '../../design/format'
import { sessionSpan } from '../../drawer/sessionSpan'

export type TreeAgent = {
  id: string
  parent_id?: string | null
  kind?: 'main' | 'subagent' | string
  title?: string
  status?: string
  started_at?: number | null
  ended_at?: number | null
  last_activity_at?: number | null
  input?: number | null
  output?: number | null
  cost_usd?: number | null
  tool_calls?: number | null
  failures?: number | null
  subagent_count?: number
  subagents_running?: number
  [key: string]: unknown
}

export type TreeEntry<T extends TreeAgent = TreeAgent> = {
  row: T
  depth: number
  /** Listed subagents under this row (0 for a subagent). */
  children: number
  expanded: boolean
  /** The last listed child of its parent: the connector ends here. */
  last: boolean
  parent?: string
  /** 1-based position among its siblings, for aria-posinset. */
  position: number
  siblings: number
}

export type Summary = {
  count: number
  running: number
  live: number
  listed: number
  input: number | null
  output: number | null
  cost: number | null
}

/** Running rows first, then waiting and idle ones, then ended ones. A row moves only when its group changes. */
export const statusGroup = (status: unknown) => {
  switch (status) {
    case 'running': case 'looping': return 0
    case 'waiting': case 'idle': return 1
    case 'ended': case 'failed': case 'stopped': return 2
    default: return 3
  }
}
export const isActive = (status: unknown) => status === 'running' || status === 'looping' || status === 'waiting'
export const isLive = (status: unknown) => isActive(status) || status === 'idle'

const byId = (a: TreeAgent, b: TreeAgent) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0
const start = (row: TreeAgent) => typeof row.started_at === 'number' ? row.started_at : undefined

/** Sessions: status group, then newest start first, then id. Never the last activity, which changes on every refresh. */
export function compareRoots(a: TreeAgent, b: TreeAgent) {
  const group = statusGroup(a.status) - statusGroup(b.status)
  if (group) return group
  const sa = start(a) ?? -Infinity, sb = start(b) ?? -Infinity
  return sa !== sb ? sb - sa : byId(a, b)
}

/** Subagents under a session: spawn order (start time, then id). Their status does not move them. */
export function compareChildren(a: TreeAgent, b: TreeAgent) {
  const sa = start(a) ?? Infinity, sb = start(b) ?? Infinity
  return sa !== sb ? sa - sb : byId(a, b)
}

/** Whether a session starts unfolded: while it or one of its subagents is live. */
export const startsExpanded = (row: TreeAgent) => row.kind === 'group' || isLive(row.status) || (row.subagents_running ?? 0) > 0

/** The rows to show, in order, with depth and fold state. A child whose parent is not listed shows as a top row. */
export function buildTree<T extends TreeAgent>(rows: readonly T[], expanded: ReadonlyMap<string, boolean>): TreeEntry<T>[] {
  const ids = new Set(rows.map(row => row.id))
  const kids = new Map<string, T[]>()
  const roots: T[] = []
  for (const row of rows) {
    const parent = typeof row.parent_id === 'string' && row.parent_id !== row.id && ids.has(row.parent_id) ? row.parent_id : undefined
    if (parent) kids.set(parent, [...kids.get(parent) ?? [], row])
    else roots.push(row)
  }
  const out: TreeEntry<T>[] = []
  const groups = new Set(rows.filter(row => row.kind === 'group').map(row => row.id))
  const visit = (list: T[], depth: number, parent?: string) => {
    // Under a grouping row the members are sessions, ordered like top rows.
    list.sort(depth && !(parent && groups.has(parent)) ? compareChildren : compareRoots)
    list.forEach((row, index) => {
      const children = kids.get(row.id) ?? []
      const open = children.length > 0 && (expanded.get(row.id) ?? startsExpanded(row))
      out.push({ row, depth, children: children.length, expanded: open, last: index === list.length - 1, parent,
        position: index + 1, siblings: list.length })
      if (open) visit([...children], depth + 1, row.id)
    })
  }
  visit(roots, 0)
  return out
}

const sum = (values: readonly (number | null | undefined)[]) => {
  const known = values.filter((value): value is number => typeof value === 'number' && Number.isFinite(value))
  return known.length ? known.reduce((a, b) => a + b, 0) : null
}

/** A session's subagents: counted by the server when it has them, else from the listed rows. */
export function summarize(parent: TreeAgent, children: readonly TreeAgent[]): Summary {
  return {
    count: parent.subagent_count ?? children.length,
    running: parent.subagents_running ?? children.filter(child => isActive(child.status)).length,
    live: children.filter(child => isLive(child.status)).length,
    listed: children.length,
    input: sum(children.map(child => child.input)),
    output: sum(children.map(child => child.output)),
    cost: sum(children.map(child => child.cost_usd)),
  }
}

export function childrenOf<T extends TreeAgent>(rows: readonly T[]) {
  const map = new Map<string, T[]>()
  for (const row of rows) {
    if (typeof row.parent_id === 'string' && row.parent_id !== row.id) map.set(row.parent_id, [...map.get(row.parent_id) ?? [], row])
  }
  return map
}

/** "3 subagents · 1 running", or nothing for a session without subagents. */
export function subagentText(summary: Summary) {
  if (!summary.count) return ''
  const parts = [`${summary.count} subagent${summary.count === 1 ? '' : 's'}`]
  if (summary.running) parts.push(`${summary.running} running`)
  if (summary.listed < summary.count) parts.push(`${summary.listed} listed`)
  return parts.join(' · ')
}

/** The Agents panel's header counts from its listed rows: sessions, and the subagents under them.
 * A subagent runs by the server's rule for kpis.subagents_running (ACTIVE_STATUSES in board_projection.py). */
export function agentsCounts(rows: readonly TreeAgent[]) {
  const all = rows.filter(row => row.kind !== 'group')
  const subs = all.filter(row => row.parent_id && row.kind !== 'main')
  // A live session with no line in the selected time is listed, but is not a session of that time.
  const liveOnly = all.filter(row => !subs.includes(row) && typeof row.no_history === 'string' && !!row.no_history).length
  // A session row counts its subagents (subagent_count, subagents_running) whether or not their rows are listed:
  // a fleet list holds session rows only and its subagents load when a row opens. The Overview's running
  // subagents come from the same stored rows (kpis.subagents_running).
  const roots = all.filter(row => !subs.includes(row))
  const counted = roots.some(row => typeof row.subagent_count === 'number')
  return { sessions: all.length - subs.length, recorded: all.length - subs.length - liveOnly, liveOnly,
    subs: counted ? roots.reduce((sum, row) => sum + (row.subagent_count ?? 0), 0) : subs.length,
    running: counted ? roots.reduce((sum, row) => sum + (row.subagents_running ?? 0), 0) : subs.filter(row => isActive(row.status)).length }
}

/** The Agents panel's header line before its notes: each count says what it counts and over which time.
 * "with activity in the selected time" is the count the Recorded agent activity panel and the role table show. */
export function agentsHeader(counts: ReturnType<typeof agentsCounts>, unlinked: number) {
  return `${counts.recorded} ${counts.recorded === 1 ? 'session' : 'sessions'} with activity in the selected time` +
    (counts.liveOnly ? ` · ${counts.liveOnly} more live now with none in it` : '') +
    ` · ${counts.subs} subagents (${counts.running} running)` +
    (unlinked ? ` · ${unlinkedText(unlinked)}, listed below the table` : '')
}

/** How both the Overview and the Agents panel name processes that are not sessions. */
export const unlinkedText = (n: number) => `${n} unlinked ${n === 1 ? 'process' : 'processes'} (not sessions)`

/** The detail under "Agents running": running subagents, idle sessions, sessions whose activity is unknown.
 * The runtime report has sessions only, so running subagents always come from the stored rows (kpis). */
export function runningDetail(runtime: { idle: number; unknown: number } | undefined,
  kpis: { idle?: number; subagents_running?: number; activity_unknown?: unknown } | undefined) {
  const idle = runtime?.idle ?? kpis?.idle
  const children = kpis?.subagents_running
  const unknown = runtime?.unknown ?? kpis?.activity_unknown
  return [children != null ? `${children} ${children === 1 ? 'subagent' : 'subagents'} running` : '', idle != null ? `${idle} idle` : '',
    typeof unknown === 'number' && unknown ? `${unknown} activity unknown` : ''].filter(Boolean).join(' · ')
}

/** A short age: "12 s", "4 min", "3 h", "2 d". */
export function ago(seconds: number) {
  const s = Math.max(0, seconds)
  if (s < 90) return `${Math.floor(s)} s`
  if (s < 90 * 60) return `${Math.floor(s / 60)} min`
  if (s < 48 * 3600) return `${Math.floor(s / 3600)} h`
  return `${Math.floor(s / 86400)} d`
}

/** Elapsed time as h:mm:ss or m:ss. */
export function elapsed(seconds: number) {
  const s = Math.max(0, Math.floor(seconds))
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60
  const pad = (n: number) => String(n).padStart(2, '0')
  return h ? `${h}:${pad(m)}:${pad(r)}` : `${m}:${pad(r)}`
}

/** A row's duration: the span its own records give, from its first to its last activity, as the agent drawer's
 * header gives it (drawer/sessionSpan.ts). It does not count up to now: an idle session's span, and an end
 * inferred from the idle window, end at the last activity. A row with no last activity (a subagent) ends at its
 * recorded end. */
export function duration(row: TreeAgent): number | undefined {
  const span = sessionSpan(row)
  if (span.seconds !== undefined) return span.seconds
  const begin = start(row)
  return begin !== undefined && typeof row.ended_at === 'number' && row.ended_at >= begin ? row.ended_at - begin : undefined
}

const sourceWords: Record<string, string> = {
  description: 'the description its tool recorded for it',
  caller: 'the description its session gave the Agent call that started it',
  'agent type': 'its agent type and short id (no description was recorded)',
  id: 'its short id (no description or agent type was recorded)',
  user: 'the name you gave the session',
  tool: 'the name the tool gave the session',
  prompt: 'the session\'s first prompt, as the tool recorded it',
  'first prompt': 'the session\'s first prompt',
  'stored title': 'the stored session title',
  'tool and project': 'its tool and project (no title or prompt was recorded)',
}

/** Hover text for a row's name: what the row is and where its name comes from. */
export function nameHint(row: TreeAgent) {
  const kind = row.parent_id ? 'Subagent started by its session' : row.placeholder ? 'Tool process without a session record'
    : 'Session (main agent)'
  const source = typeof row.name_source === 'string' ? sourceWords[row.name_source] ?? row.name_source : undefined
  const lines = [`${kind}: ${row.title ?? row.id}`]
  if (source) lines.push(`Named by ${source}.`)
  if (typeof row.prompt_line === 'string' && row.prompt_line) lines.push(`Prompt: ${row.prompt_line}`)
  lines.push(`Id: ${row.id}`)
  return lines.join('\n')
}

/** Why a row has no duration. */
export function durationMissing(row: TreeAgent) {
  if (typeof row.started_at !== 'number') return 'No start time recorded'
  return 'No last activity or end time recorded'
}

/** Why a row has no last activity time. */
export function lastMissing(row: TreeAgent) {
  return Object.hasOwn(row, 'last_activity_at') ? 'No line or call recorded in the selected time'
    : 'Not reported by this data source'
}

/** Why a usage number is missing, for its hover text. A missing value is never shown as 0. */
export function missingReason(row: TreeAgent, field: 'tokens' | 'cost' | 'tool_calls' | 'requests') {
  if (row.placeholder) return 'Only a process was seen; no session record yet'
  if (row.queryable === false) return 'Seen in the runtime report only; no recorded history for this agent'
  if (field === 'cost' && typeof row.cost_reason === 'string' && row.cost_reason) return `Cost not known: ${row.cost_reason}`
  if (field === 'cost' && (typeof row.input === 'number' || typeof row.output === 'number')) {
    return 'No list price is known for this model'
  }
  if (field === 'tool_calls') return 'This tool does not report tool calls, or none were imported yet'
  return row.parent_id ? 'No usage rows yet: the subagent\'s transcript has not been imported'
    : 'No usage rows for this session in the selected time'
}

/** What a row's cost is: "billed" (Copilot's credits for the session) or "estimate" (list price). */
export function costBasisText(row: TreeAgent): string | undefined {
  return row.cost_basis === 'billed' || row.cost_basis === 'estimate' ? row.cost_basis : undefined
}

/** The hover text of a cost's basis, with the list-price estimate behind a billed cost. */
export function costBasisHint(row: TreeAgent): string | undefined {
  if (row.cost_basis === 'estimate') return 'List price x recorded tokens, not a bill'
  if (row.cost_basis !== 'billed') return undefined
  const listed = typeof row.list_cost_usd === 'number' ? ` List-price estimate: ${fmtUsd(row.list_cost_usd)}.` : ''
  return `What Copilot billed for the session (AI credits at $0.01).${listed}`
}

const count = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? value : 0

/** A recorded session with no activity at all: no request, no tool call, no prompt, no tokens, not live. */
export function noActivity(row: Readonly<Record<string, unknown>>, hasChildren: boolean) {
  const msgs = (row.msgs ?? {}) as Readonly<Record<string, unknown>>
  return row.queryable === true && !row.parent_id && !row.placeholder && !hasChildren && row.running !== true &&
    !isLive(row.status) && count(msgs.assistant) + count(msgs.user) + count(row.tool_calls) + count(row.input) +
    count(row.output) + count(row.cache_read) + count(row.cache_write) === 0
}

/** One row's cells in column order. A run of adjacent joined columns becomes one cell that spans them. */
export function cellSpans(order: readonly string[], joined?: ReadonlySet<string>) {
  const cells: { id: string; span: number; joined: boolean }[] = []
  for (let index = 0; index < order.length; index++) {
    if (!joined?.has(order[index])) { cells.push({ id: order[index], span: 1, joined: false }); continue }
    let end = index
    while (end + 1 < order.length && joined.has(order[end + 1])) end++
    cells.push({ id: order[index], span: end - index + 1, joined: true })
    index = end
  }
  return cells
}
