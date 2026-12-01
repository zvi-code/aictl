import { createContext, createEffect, For, Show, useContext, type Accessor } from 'solid-js'
import type { JSX } from '@solidjs/web'
import type { BoardAgentRow, DetailAgent, TopicRuntimeAgent } from '../data/contract.gen'
import { fmtBytes, fmtMs, fmtN, fmtNum, fmtUsd, stamp, stampSec } from '../design/format'
import { States } from '../panels/kinds/States'
import type { Detail, DetailResource, PanelContext, Read, Row } from '../panels/types'
import type { DrawerEntry, DrawerProps } from '../shell/drawerTypes'
import { Chart } from '../ui/Chart'
import { PanelState } from '../ui/PanelState'
import { Stat } from '../ui/Stat'
import type { Field } from '../ui/tableModel'
import { Table, actionColumnId } from '../ui/Table'
import styles from './drawer.module.css'

export const NA = 'Not available from this source'
export const clip = (value: string | null | undefined, length: number) =>
  value && value.length > length ? `${value.slice(0, length)}…` : value ?? ''
export const slotColor = (index: number) => `var(--color-chart-${index % 4 + 1})`
export const labelOf = (name: string) => name.replaceAll('_', ' ').replace(/^./, c => c.toUpperCase())
export const rowId = (...parts: readonly unknown[]) => JSON.stringify(parts)
export const text = (value: unknown) => typeof value === 'string' ? value : undefined
export const number = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? value : undefined
export const records = (value: unknown): Row[] | undefined => Array.isArray(value) ? value.filter(
  (item): item is Row => typeof item === 'object' && item !== null && !Array.isArray(item)) : undefined

export type Reference = { field: 'step_key' | 'turn_id' | 'request_id' | 'message_id' | 'tool_call_id' | 'span_id' | 'round_id' | 'trace_id'; id: string; traceId?: string }
/** `failedAt`: open Flow at the failed call or request that happened at this time (seconds), as the Failures tab lists it.
 * `callAt`: open Flow at the model call of this time (seconds), as a thinking search result names it. */
export type AgentEntry = Extract<DrawerEntry, { type: 'agent' }> & {
  flowRef?: Reference; turnId?: string; failedAt?: number; callAt?: number
  /** Open Flow at the prompt of the turn that started at this time (seconds), as the Turns tab lists it. */
  promptAt?: number
  /** Open Flow on this time only (seconds), as its time range: a turn, from its prompt to the next one. A turn deep in a
   * long session is then read from the store in its own window, not reached by reading back from the session's end. */
  window?: { since: number; until: number }
  /** A memory or instruction file change (memoryMarks.changeKey): Flow opens at its step, Changes at its row with its diff. */
  memoryKey?: string
}
export type TabProps = {
  shell: DrawerProps
  entry: AgentEntry
  detail: DetailResource<DetailAgent>
  agent: Accessor<BoardAgentRow | undefined>
  runtime: Accessor<TopicRuntimeAgent | undefined>
  session: Accessor<string | undefined>
  /** The numbers on the drawer's tabs (the counts part and each part read): a tab shows them for what it did not read. */
  counts?: Accessor<Partial<Record<string, number>>>
  /** The session's recorded status is ended, failed or stopped: a read of it is settled (see DetailOptions). */
  ended?: Accessor<boolean>
  /** A tab with a route of its own (Flow, Timeline, Transcript) says its first answer arrived: the drawer reads its
   * header and the tab counts after it, so they do not slow the read the reader looks at. */
  onAnswer?: () => void
}

/** Tell the drawer when a tab's own read first settles (answered or failed). */
export function useFirstAnswer(props: Pick<TabProps, 'onAnswer'>, read: Accessor<{ status: string } | undefined>) {
  createEffect(() => { const state = read()?.status; return !!state && state !== 'loading' }, settled => { if (settled) props.onAnswer?.() })
}

/** The session of a node-qualified drawer id, `["node","session"]` (a subagent's `["node","session/agent"]` gives its
 * session): what the session routes take, known at once from the id, before the session's row is read. */
export function sessionOfEntry(id: string): string | undefined {
  if (!id.startsWith('[')) return undefined
  try {
    const value: unknown = JSON.parse(id)
    if (!Array.isArray(value) || value.length !== 2 || typeof value[0] !== 'string' || typeof value[1] !== 'string' || !value[1]) return undefined
    const session = value[1].split('/')[0]
    return session ? JSON.stringify([value[0], session]) : undefined
  } catch { return undefined }
}

/** The node of a node-qualified record, `["node","id"]`; undefined for an id of this node's own. */
export function recordNode(id: string | undefined): string | undefined {
  if (!id?.startsWith('[')) return undefined
  try {
    const value: unknown = JSON.parse(id)
    return Array.isArray(value) && typeof value[0] === 'string' ? value[0] : undefined
  } catch { return undefined }
}

/**
 * A file named by a session's tab, as a detail that opens in every scope. Outside This node the file drawer reads the
 * file of one node, named by its record `["node","path"]`: the node of the session that names it.
 */
export function fileDetail(ctx: PanelContext, path: string, session: string | undefined, line?: number): Detail {
  const node = ctx.scope() === 'local' ? undefined : recordNode(session) ?? (ctx.scope() === 'node' ? ctx.nodeId() ?? undefined : undefined)
  return { type: 'file', path, ...(line ? { line } : {}), ...(node ? { record: JSON.stringify([node, path]) } : {}) }
}

export function path(ctx: PanelContext, route: string, values: Record<string, string | number | boolean | null | undefined> = {}) {
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(values)) if (value != null && value !== '') params.set(key, String(value))
  if (ctx.scope() !== 'local') params.set('scope', ctx.scope())
  if (ctx.scope() === 'node') params.set('node_id', ctx.nodeId() ?? '')
  return params.size ? `${route}?${params}` : route
}

export function agentPath(props: TabProps, suffix = '', values: Parameters<typeof path>[2] = {}) {
  return path(props.shell.ctx, `/api/board/agent${suffix}`, { id: props.entry.id, ...values })
}

export function sessionPath(props: TabProps, route: string, values: Parameters<typeof path>[2] = {}) {
  const session_id = props.session()
  return session_id ? path(props.shell.ctx, route, { session_id, ...values }) : undefined
}

export function openAgent(props: TabProps, id: string, tab = 'flow', extra?: Partial<AgentEntry>) {
  if (id) props.shell.open({ ...extra, type: 'agent', id, tab } as AgentEntry)
}

/**
 * The session has ended as far as its record says: what is stored of it does not change, so a tab opened again
 * shows what it showed and reads nothing (Refresh reads again). A session not read yet, running or idle is not ended.
 */
export const sessionEnded = (session: Pick<TabProps, 'agent' | 'runtime'>): boolean => {
  const status = session.runtime()?.status ?? session.agent()?.status
  return (status === 'ended' || status === 'failed' || status === 'stopped') && !session.runtime()?.running
}

/**
 * The session's first record is still being read. Until it arrives the drawer does not know the session's id, so a
 * read that needs it has not started: that is "loading", not "not available" (a reader who looked early was told the
 * session had no record).
 */
export const SessionReading = createContext<Accessor<boolean>>(() => false)
export const useSessionReading = () => useContext(SessionReading)

/** A tab's state when what it shows needs the session's id and none is known: loading while the session is read. */
export function NoSession(props: { message: string }) {
  const reading = useSessionReading()
  return <PanelState state={reading() ? 'loading' : 'unavailable'} message={reading() ? undefined : props.message} />
}

/** `what` names the read in its error: "Could not load the file versions: …". A `part` of a tab, such as a fold or
 * a section that may show nothing, keeps no line free for the mark of an answer being read again. */
export function Resource<T>(props: {
  read: DetailResource<T>; children: (data: Accessor<T>) => JSX.Element; unavailable?: string; what?: string; part?: boolean
  /** The answer shown is current while it is read again (Flow after Load all reads its newest window again with every
   * older event loaded): the "last available data" mark would not be true, so it is shown only when a read failed. */
  current?: () => boolean
}) {
  const state = () => props.read()
  const reading = useSessionReading()
  const reason = () => String(state()?.error ?? '').replace(/^Error: /, '')
  // An answer kept from an earlier visit shows at once, marked in a line kept free for the mark, while it is read again.
  const result = (): Read => {
    const value = state()
    if (value?.data != null) return value.status === 'stale' || (value.status === 'refreshing' && !props.current?.())
      ? { state: 'stale', value: value.data, message: value.status === 'stale' && value.error ? reason() : undefined }
      : { state: 'ready', value: value.data }
    if (value?.status === 'error') return { state: 'error', message: `Could not load ${props.what ?? 'this'}: ${reason()}` }
    return value || reading() ? { state: 'loading' } : { state: 'unavailable', message: props.unavailable }
  }
  return <States result={result} retry={props.read.retry} reserveStaleSpace={!props.part}>
    {props.children(() => state()!.data!)}
  </States>
}

export function Section(props: { title: string; children: JSX.Element }) {
  return <section class={styles.section}><h3>{props.title}</h3>{props.children}</section>
}

export type Measure = { label: string; value?: string | number | null; unit?: string; detail?: string }
/** A count of a tile in the compact form (fmtN, "3.01 M"), so a large count fits its tile next to the others; the exact
 * count is the hover. A small count reads exact. */
export const statValue = (value: Measure['value']) => typeof value === 'number' && Math.abs(value) >= 10000 ? fmtN(value) : value
export const statTitle = (item: Measure) => typeof item.value === 'number' && Math.abs(item.value) >= 10000
  ? `${item.label}: ${fmtNum(item.value)}${item.unit ? ` ${item.unit}` : ''}` : undefined
export function Stats(props: { items: readonly Measure[] }) {
  return <div class={styles.stats}><For each={props.items} keyed={item => item.label}>{item =>
    <Stat label={item().label} value={statValue(item().value)} unit={item().unit} detail={item().detail} title={statTitle(item())} />
  }</For></div>
}

// The drawer saved widths by position before every table had column controls.
const legacyWidths = (label: string, fields: readonly Field<never>[], action: boolean) => ({
  widths: `aictl.drawer.columns.v1:${JSON.stringify([label, fields.map(field => field.id), action])}`,
  widthIds: [...fields.map(field => field.id), ...(action ? [actionColumnId] : [])],
})

/** 'ordinal': a place in a sequence (a request's number), written exact. */
type ColumnFormat = 'number' | 'time' | 'timeSec' | 'bytes' | 'path' | 'usd' | 'ms' | 'id' | 'ordinal'
type Column = string | readonly [key: string, label: string, format?: ColumnFormat]

/** A column named for its unit shows that unit: a cost is money and a time in milliseconds is a duration, never a rounded count. */
const unitOf = (key: string): ColumnFormat | undefined => /_usd$/.test(key) ? 'usd' : /_ms$/.test(key) ? 'ms' : undefined
export function Rows<T extends object>(props: {
  label: string; rows?: readonly T[] | null; columns: readonly Column[]; identity: readonly string[];
  action?: { label: (row: T) => string; run: (row: T) => void }; empty?: string
  /** Run the action from this column's cell instead of a separate Actions column. */
  actionColumn?: string
  /** More cell actions, by column key, besides the one of `actionColumn`. */
  columnActions?: Readonly<Record<string, { label: (row: T) => string; run: (row: T) => void }>>
  /** Text shown on hover for a column's cell, by column key. */
  hints?: Readonly<Record<string, (row: T) => string | undefined>>
}) {
  const fields = (): Field<T>[] => props.columns.map(column => {
    const [key, label, explicit] = typeof column === 'string'
      ? [column, labelOf(column).replace(/ usd$/, ' (USD)').replace(/ ms$/, ''), undefined] : column
    const format = explicit ?? unitOf(key)
    return {
      id: key, label, read: row => {
        const value = (row as Row)[key]
        // A flag reads as a word in a table, not as true or false.
        return number(value) ?? text(value) ?? (typeof value === 'boolean' ? value ? 'yes' : 'no' : undefined)
      },
      ...(format === 'path' ? { clip: 'start' as const } : format ? { format: (value: unknown) => {
        const n = number(value)
        return n == null ? NA : format === 'time' ? stamp(n, true) : format === 'timeSec' ? stampSec(n) : format === 'bytes' ? fmtBytes(n)
          : format === 'id' ? String(n) : format === 'ordinal' ? fmtNum(n) : format === 'usd' ? fmtUsd(n) : format === 'ms' ? fmtMs(n) : fmtN(n)
      } } : {}),
      ...(key === props.actionColumn ? { action: props.action } : {}),
      ...(props.columnActions?.[key] ? { action: props.columnActions[key] } : {}),
      ...(props.hints?.[key] ? { hint: props.hints[key] } : {}),
    }
  })
  return <Show when={props.rows != null} fallback={<PanelState state="unavailable" />}>
    <Show when={props.rows!.length} fallback={<PanelState state="empty" message={props.empty} />}>
      <Table label={props.label} fields={fields()} rows={props.rows!} rowId={row => rowId(...props.identity.map(key => (row as Row)[key]))}
        action={props.actionColumn ? undefined : props.action} legacyKeys={legacyWidths(props.label, fields(), !props.actionColumn && !!props.action)} />
    </Show>
  </Show>
}

export function Series(props: {
  label: string; values?: readonly (number | null | undefined)[]; x?: readonly number[]; time?: boolean; unit?: string
}) {
  const values = () => props.values?.map(v => v ?? null)
  // The axis appends the unit to each tick: "200K tokens", but "40%".
  const unit = () => props.unit && props.unit !== '%' ? ` ${props.unit}` : props.unit
  return <Show when={values()?.some(v => v != null)} fallback={<PanelState state="unavailable" />}>
    <Chart label={props.label} description={props.label} unit={unit()}
      xAxis={props.time ? 'time' : 'number'} series={[{ label: props.label }]}
      points={values()!.map((value, index) => ({ x: props.x?.[index] ?? index + 1, values: [value] }))} />
  </Show>
}
