import { createMemo, Show } from 'solid-js'
import { Freshness } from '../../ui/PanelState'
import { keyedRows } from '../kinds/model'
import type { VisualRowOptions } from '../kinds/Rows'
import type { PanelProps } from '../types'
import { cost, tokens } from './aFields'
import { Bars, bins, DailySummary, FieldStats, measured, StatStrip, sum } from './Summary'
import css from './overviewA.module.css'

type Summary = NonNullable<VisualRowOptions['summary']>

export const attentionOptions = (props: PanelProps): VisualRowOptions => ({
  result: () => props.ctx.read(props.def.sources[0]),
  flowColumns: ['title', 'detail', 'since_ts', 'cost_usd'],
  status: read => {
    const message = () => {
      switch (read().state) {
        case 'loading': return 'Checking attention…'
        case 'unavailable': return 'Attention data is not available from this source.'
        case 'error': return 'Could not load attention data.'
        case 'stale': return 'Attention data is stale. Current waits and loops are unknown.'
        case 'empty': return read().updatedAt ? '✓ All clear — nothing needs attention.' : 'No attention items reported.'
      }
    }
    return <div class={css.attentionStatus} data-attention={read().state}
      data-warning={read().state === 'stale' || read().state === 'error' ? '' : undefined}>
        <span role="status" hidden={!message()}>{message()}</span>
        <Show when={read().state !== 'loading'}><Freshness updatedAt={read().updatedAt} /></Show>
      <Show when={read().state === 'error'}>
        <button type="button" class={css.button} onClick={props.ctx.refresh}>Retry attention</button>
      </Show>
    </div>
  },
  summary: rows => {
    const kinds = createMemo(() => rows()?.length ? bins(rows()!.map(({ row }) => row.kind === 'wait' ? 'waiting' : row.kind),
      id => ({ waiting: 'Waiting', loop: 'Loop' })[id] ?? id,
      id => id === 'waiting' ? 'warning' : id === 'loop' ? 'danger' : 'neutral') : undefined)
    return <Show when={rows()?.length}>
      <FieldStats label="Attention summary" ctx={props.ctx} columns={[
        { path: 'count', label: 'Needs attention' }, tokens('tokens', 'Tokens'), cost('cost_usd', 'Listed cost'),
      ]} value={{ count: rows()?.length, tokens: sum(rows(), 'tokens'), cost_usd: sum(rows(), 'cost_usd') }} />
      <Bars label="Attention by kind" items={kinds()} max={rows()?.length} />
    </Show>
  },
})

/** The prompts per bucket of the board's prompts series, or undefined when the series is not a list of counts. */
export const promptCounts = (value: unknown) =>
  Array.isArray(value) && value.every(item => item === null || typeof item === 'number') ? value as (number | null)[] : undefined

export const promptSummary = (props: PanelProps): Summary => rows => <>
  <FieldStats label="Prompt summary" ctx={props.ctx} columns={[
    { path: 'total', label: 'Total prompts', datapoint: 'board.prompt.total' },
    // Each prompt's figure is the tokens of the turn it started (all its model calls), not the prompt's own size.
    tokens('tokens', "Tokens of the listed prompts' turns"),
  ]} value={{ total: measured(props.ctx.read({ field: 'prompts_total' }).value), tokens: sum(rows(), 'tokens') }} />
  {/* Every prompt of the range, from the board's prompts series: the list holds only its first page. */}
  <DailySummary label="Prompts in the selected time" rows={rows()} path="ts" range={props.ctx.board('range', true) ?? undefined}
    counts={promptCounts(props.ctx.read({ field: 'series', path: 'messages.user', wholeRange: true }).value)} />
</>

export const workflowSummary: Summary = rows => {
  const types = createMemo(() => rows() && bins(rows()!.map(({ row }) => row.type)))
  // With no file the panel's one empty line says so; a zero tile and an empty bar chart add nothing.
  return <Show when={rows()?.length}>
    <StatStrip label="Workflow summary" items={[{ label: 'Matching items', value: rows()?.length }]} />
    <Bars label="Items by type" items={types()} max={rows()?.length} />
  </Show>
}

export const loopOptions = (props: PanelProps): VisualRowOptions => ({
  result: () => props.ctx.read(props.def.sources[0]),
  // Transport keys identify records. Count a detection once per node, agent, call pattern and start.
  rows: () => keyedRows({ ...props.ctx.read(props.def.sources[0]), rowKeys: undefined },
    'rowIdentity' in props.def ? props.def.rowIdentity : undefined),
  // With no loop the panel's one empty line says so; zero tiles and an empty day chart add nothing.
  summary: rows => <Show when={rows()?.length}>
    <FieldStats label="Loop summary" ctx={props.ctx} columns={[
      { path: 'count', label: 'Loops' }, ...props.def.columns.slice(3, 6),
    ]} value={{ count: rows()?.length, repeats: sum(rows(), 'repeats'),
      tokens: sum(rows(), 'tokens'), cost_usd: sum(rows(), 'cost_usd') }} />
    <DailySummary label="Listed loops by start day" rows={rows()} path="since_ts" />
  </Show>,
})
