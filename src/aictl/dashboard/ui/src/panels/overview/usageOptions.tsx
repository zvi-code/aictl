import { createMemo, createSignal, Show, untrack } from 'solid-js'
import { keyedRows } from '../kinds/model'
import type { VisualRowOptions } from '../kinds/Rows'
import type { PanelProps } from '../types'
import { Choice, Measures } from './aControls'
import { overviewA } from './a'
import Series from '../kinds/Series'
import s from './Overview.module.css'
import { cost, count, field, tokens } from './aFields'
import { fmtN } from '../../design/format'
import { knownSum, leftOutText, rankedSeries } from './overviewMath'
import { splitEntries, usageSplit } from './usageSplit'
import { at } from '../data'
import { promptSummary } from './RowSummaries'
import { copilotBilledText } from './copilotCost'
import css from './overviewA.module.css'

// The model first: a split by tool sets one front end of the same assistant against another.
export function costOptions(props: PanelProps) {
  const ctx = untrack(() => props.ctx)
  const grouped = usageSplit(ctx, { source: untrack(() => props.def.sources[0]), measure: 'cost',
    datapoint: 'board.series.cost', label: 'Split cost by' })
  const [dimension, setDimension] = createSignal<'model' | 'tool' | 'project'>('model')
  const original = createMemo(() => ctx.read({ field: 'series', path: 'cost', wholeRange: true }))
  const legacy = () => ctx.read(props.def.sources[0]).state === 'unavailable' && original().value != null
  const ranked = createMemo(() => rankedSeries(at(original().value, `by_${dimension()}`) as Record<string, unknown> | undefined, true))
  const credits = () => ctx.board('credits')
  const unpriced = () => ctx.board('unpriced')
  return { read: () => legacy() ? { ...original(), value: Object.fromEntries(ranked().map((r, i) => [i, r.values])) } : grouped.read(),
    columns: () => legacy() ? ranked().map((r, i) => cost(String(i), r.label)) : grouped.columns(),
    controls: <Show when={legacy()} fallback={grouped.controls}><Choice label="Split cost by" value={dimension} change={setDimension}
      items={[['model', 'Model'], ['tool', 'Tool'], ['project', 'Project']]} /></Show>,
    colours: () => legacy() ? undefined : grouped.colours(), breakdown: (bucket: number, column: number | null) => legacy() ? undefined : grouped.breakdown(bucket, column),
    summary: <><Measures ctx={ctx} items={[
      { field: cost('cost_usd', 'List price'), value: ctx.board('kpis')?.cost_usd, detail: 'Not a bill' },
      { field: field('tokens', 'Unpriced tokens', 'board.unpriced'), value: unpriced()?.tokens,
        detail: leftOutText(unpriced()?.models ?? [], fmtN)?.replace(/^excludes /, '') },
      { field: count('amount', 'Copilot credits', 'board.credits'), value: credits()?.amount,
        detail: copilotBilledText(credits()) ?? (credits()?.approximate ? 'Whole days' : undefined) },
    ]} /></>,
  }
}

const ratio = (value: number | null | undefined, denominator: number | null | undefined) =>
  value != null && denominator != null && denominator > 0 ? value / denominator : undefined
/** The model requests of the range: the sum of the model split, the measure the groups of the chart draw. */
export function requestTotal(split: unknown): number | undefined {
  const entries = splitEntries(at(split, 'model.requests'))
  const values = (entries ?? []).flatMap(entry => entry.values.filter((value): value is number => typeof value === 'number'))
  return values.length ? values.reduce((sum, value) => sum + value, 0) : undefined
}

/** The groups draw model requests: a prompt or a tool call is not made by a model, so a group has no
 * messages of those kinds. The ratios under the chart are of the same model requests; the messages by role
 * (user, assistant, tool) stay the last choice. */
export function messagesOptions(props: PanelProps) {
  const ctx = untrack(() => props.ctx)
  const kpis = () => ctx.board('kpis')
  const turns = () => knownSum(ctx.board('series')?.messages?.user ?? [])
  const requests = () => requestTotal(ctx.read(props.def.sources[1]).value)
  const grouped = usageSplit(ctx, { source: untrack(() => props.def.sources[1]), measure: 'requests',
    datapoint: 'board.series.messages', label: 'Split model requests by',
    fallback: { id: 'role', name: 'Messages by role', read: () => ctx.read(props.def.sources[0]), columns: () => props.def.columns } })
  return { ...withOriginal(props, grouped, 'Messages by role'), summary: <Measures ctx={ctx} items={[
    { field: count('per_agent', 'Model requests per agent'), value: ratio(requests(), ctx.board('scope')?.shown_agents) },
    { field: count('per_turn', 'Tool calls per turn', 'board.kpi.tool_calls'), value: ratio(kpis()?.tool_calls, turns()) },
    { field: tokens('per_request', 'Tokens per model request'), value: ratio(kpis()?.tokens, requests()) },
  ]} /> }
}

/** Tokens per group, or by kind (cache read, input, cache write, output) as the last choice. */
export function tokenOptions(props: PanelProps) {
  const grouped = usageSplit(untrack(() => props.ctx), { source: untrack(() => props.def.sources[1]), measure: 'tokens', datapoint: 'board.kpi.tokens',
    label: 'Split tokens by',
    fallback: { id: 'kind', name: 'Kind', read: () => props.ctx.read(props.def.sources[0]), columns: () => props.def.columns } })
  return withOriginal(props, grouped, 'Token kinds')
}

/** Older offline/recorded boards predate grouped series. Show what they actually recorded. */
function withOriginal(props: PanelProps, grouped: ReturnType<typeof usageSplit<string>>, label: string) {
  const original = () => props.ctx.read(props.def.sources[0])
  const legacy = () => props.ctx.read(props.def.sources[1]).state === 'unavailable' && original().value != null
  return { read: () => legacy() ? original() : grouped.read(), columns: () => legacy() ? props.def.columns : grouped.columns(),
    controls: <Show when={legacy()} fallback={grouped.controls}><span class={s.note}>{label}</span></Show>,
    colours: () => legacy() ? undefined : grouped.colours(),
    breakdown: (bucket: number, column: number | null) => legacy() ? undefined : grouped.breakdown(bucket, column) }
}

const measures = [['tokens', 'Tokens'], ['cost', 'Cost'], ['messages', 'Requests']] as const
const setups = { tokens: tokenOptions, cost: costOptions, messages: messagesOptions }
export function Rhythm(props: PanelProps) {
  const [measure, setMeasure] = createSignal<typeof measures[number][0]>('tokens')
  return <div class={s.rhythm}>
    <Choice label="Usage measure" items={measures} value={measure} change={setMeasure} />
    <Show keyed when={measure()}>{id =>
      <Series ctx={props.ctx} def={overviewA.find(d => d.id === id)!} params={{ compact: true }} setup={setups[id]} />
    }</Show>
  </div>
}

export function promptOptions(props: PanelProps) {
  const result = createMemo(() => props.ctx.read(props.def.sources[0]))
  const captured = () => props.ctx.board('capture_mode') === 'metadata'
  const rows = createMemo(() => keyedRows(result(), ['id', 'session_id', 'agent_id']).map(entry => ({
    ...entry, row: { ...entry.row, text: entry.row.text || (captured() ? 'Text not stored in metadata mode' : undefined),
      project: typeof entry.row.project === 'string' && /^[a-z]:[\\/]*$/i.test(entry.row.project)
        ? `${entry.row.project.slice(0, 2)}\\` : entry.row.project },
  })))
  return { result, rows, summary: promptSummary(props) } satisfies VisualRowOptions
}

export const skillOptions = (props: PanelProps) => ({
  result: () => props.ctx.read(props.def.sources[0]),
  description: <p class={css.note}>Turn tokens can overlap when several skills ran in the same turn. Do not add them together.</p>,
})
