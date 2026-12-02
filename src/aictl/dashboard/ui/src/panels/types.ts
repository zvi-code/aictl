import type { SeriesColour } from '../ui/seriesColours'
import type { Accessor, Component } from 'solid-js'
import type { BoardFields, LiveTopicData } from '../data/contract.gen'
import type { Aggregate } from '../data/datapoints.gen'
import type { LiveClient } from '../data/live'
import type { boardNodeScope, TimeWindow, UrlPatch } from '../data/urlState'
import type { Filters } from '../data/filters'
import type { JSX } from '@solidjs/web'

export type NodeScope = ReturnType<typeof boardNodeScope>
export type BoardSource = { field: keyof BoardFields; path?: string; wholeRange?: boolean }
export type Source = BoardSource | { topic: keyof LiveTopicData; entity?: string; path?: string } |
  { route: '/api/board/context' | '/api/board/sessions' | '/api/board/nodes' | '/api/board/mcp' | '/api/board/convergence' | '/api/v2/overview' | '/api/v2/mv-health' | '/api/v2/schema-drift'; path?: string }
/** `hint` names a row field whose text is the cell's tooltip, such as why a status holds. */
/** `format: 'path'` shows a file path by its last parts, with the full path on hover. */
export type FieldRef = { path: string; label?: string; datapoint?: string; format?: 'timestamp' | 'path'; scale?: number; hint?: string }
export type Row = Readonly<Record<string, unknown>>
export type Read = {
  state: 'loading' | 'empty' | 'error' | 'unavailable' | 'stale' | 'ready'
  value?: unknown
  updatedAt?: number
  rowKeys?: readonly string[]
  message?: string
  /** The agents list of a node or fleet board: the cursor of its next page of session rows, null after the last. */
  next?: string | null
}
export type DetailState<T> = {
  data: T | undefined; status: 'loading' | 'ready' | 'refreshing' | 'error' | 'stale'; error: unknown
}
/** `movingWindow`: the path's `since` and `until` follow the clock in steps. While a newer window is read the first
 * time, the newest answer of an earlier window of the same request and length is shown, as being read again.
 * `settled`: the answer cannot change while the page's selection and refresh count hold (a period fixed when the
 * page loaded, a session that has ended). An answer kept from an earlier visit is then shown as it is, with no
 * read behind it; Refresh reads it again. Without it a kept answer is shown at once and read again once. */
export type DetailOptions = { movingWindow?: boolean; settled?: boolean | (() => boolean) }
export type DetailResource<T> =Accessor<DetailState<T> | undefined> & { retry: () => void }
export type Command = { title: string; lead: string; command: string; action: string; args?: Row; done: string; applyLabel?: string }
/** A drawer of one thing; a tool's `group` keeps it to the calls with one detail (kind '*' for any: design/format.ts callDetail). */
export type Detail = { type: 'file' | 'tool' | 'skill' | 'mcp' | 'prompt' | 'error' | 'hidden'; path?: string; name?: string; key?: string; session_id?: string; ts?: number; record?: string; line?: number; group?: ToolGroup }
export type ToolGroup = { kind: string; detail: string }
export type PanelAction =
  | { kind: 'agent'; field: string; tab?: string; tabs?: { field: string; values: Record<string, string> }; label?: string; excludeStopped?: boolean; when?: (row: Row) => boolean }
  | { kind: 'filter'; field: string; filter: 'model' | 'project' | 'status'; label: string }
  | { kind: 'detail'; field: string; type: 'file' | 'prompt' | 'skill'; localOnly?: boolean; timestamp?: string }

export type KeyedRow = { id: string; row: Row; parent?: string; folded?: boolean }
export type RowOptions = {
  result: Accessor<Read>
  rows?: Accessor<readonly KeyedRow[]>
  controls?: JSX.Element
  description?: JSX.Element
  empty?: Accessor<string | undefined>
  retry?: () => void
}
/** One series of a chart in one bucket, split by another dimension (a model's tokens by project), largest first. */
export type Breakdown = { title: string; rows: readonly { label: string; value: number }[] }
export type ChartOptions = {
  x: Source; description: string; time?: boolean; stack?: boolean; select?: boolean; namedControls?: boolean
  /** One row per series on a shared scale, for series whose values lie close together (a rate near 100 %). */
  lanes?: boolean
  setup?: (props: PanelProps) => {
    columns?: Accessor<readonly FieldRef[]>
    /** The colour of each column, so a named thing keeps its colour in every chart; by position when absent. */
    colours?: Accessor<readonly SeriesColour[] | undefined>
    /** What the tooltip adds for a bucket and the column under the pointer (null: the whole bucket). */
    breakdown?: (bucket: number, column: number | null) => Breakdown | undefined
    read?: Accessor<Read>
    axis?: Accessor<Read>
    controls?: JSX.Element
    summary?: JSX.Element
    table?: () => JSX.Element
    retry?: () => void
  }
}

export type PanelDef = {
  id: string
  title: string
  sources: readonly Source[]
  columns: readonly FieldRef[]
  actions: readonly PanelAction[]
  defaultSize: 'small' | 'medium' | 'large'
  requiredCapabilities: readonly string[]
  empty?: string
  load?: PanelLoader
} & (
  | { kind: 'table' | 'list'; rowIdentity?: readonly string[]; setup?: (props: PanelProps) => RowOptions }
  | { kind: 'stat' }
  | { kind: 'chart'; chart: ChartOptions }
  | { kind: 'custom'; load: PanelLoader }
)

type PanelLoader = () => Promise<{ default: Component<PanelProps> }>

export interface PanelContext {
  client: LiveClient
  scope: Accessor<NodeScope>
  nodeId: Accessor<string | null>
  filters: Accessor<Filters>
  tools: Accessor<string[] | null>
  paused: Accessor<boolean>
  startedAt: number
  revision: Accessor<number>
  board<K extends keyof BoardFields>(field: K, wholeRange?: boolean): BoardFields[K] | undefined
  read(source: Source): Read
  /** Read the board fields of these sources while the calling panel is on screen. A node or fleet board is
   * read in sections: only a section some panel on screen needs is asked for. */
  need(sources: readonly Source[]): void
  detail<T>(path: Accessor<string | undefined>, format?: 'text', options?: DetailOptions): DetailResource<T>
  /** The path of the agents section's page after *after* (the cursor a page gave), or undefined on this node's
   * own board, whose list comes whole from the live stream. */
  agentsPage?(after: string): string | undefined
  /** The reads of the board sections that hold *fields* on this page (an offline copy saves them for the drawer's names). */
  boardSections?(fields: readonly string[]): string[]
  /** A catalog datapoint from the build (datapoints.gen.ts): its unit, range aggregation and `description`, what it
   * is and counts. */
  metadata(key: string): { label?: string; unit?: string; aggregate?: Aggregate; format?: string; description?: string } | undefined
  navigate(patch: UrlPatch): void
  jump(section: string): void
  select(window: TimeWindow | null): void
  /** `extra` carries what the drawer opens at, such as a flow reference. */
  openAgent(id: string, tab?: string, extra?: Record<string, unknown>): void
  openDetail(detail: Detail): void
  stopped(id: string): boolean
  stopAgent(agent: { id: string; title: string; parent_id?: string | null; role?: string | null; pids?: readonly number[] }): void
  runCommand(command: Command): void
  copy(text: string): void
  refresh(): void
  /** A page opened at a session's drawer (`?agent=`) holds the board's section reads until the drawer's first answers
   * arrive, so the 6+ section reads do not compete with them; the drawer (or closing it) releases them. */
  releaseBoard?(): void
}

export type PanelProps = { def: PanelDef; ctx: PanelContext; params: Readonly<Record<string, unknown>> }
