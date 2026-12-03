import { createMemo, createSignal, lazy, Show } from 'solid-js'
import type { BoardRange, BoardSeries } from '../../data/contract.gen'
import { fmtDur, fmtN, fmtNum, fmtRate, stamp } from '../../design/format'
import { Chart } from '../../ui/Chart'
import { Meter } from '../../ui/Meter'
import { PanelState } from '../../ui/PanelState'
import { Spark, sparkPoints } from '../../ui/Spark'
import { InfoFacts } from '../../ui/InfoCard'
import { VendorIcon } from '../../ui/VendorIcon'
import { V2HoverCard } from '../v2/V2Visuals'
import { exact } from '../kinds/Stats'
import rail from '../kinds/kinds.module.css'
import { at } from '../data'
import { presentation } from '../kinds/model'
import type { PanelProps, Read } from '../types'
import { messageBuckets } from './overviewMath'
import { measured, usable } from './Summary'
import styles from './AgentActivity.module.css'

type Bucket = ReturnType<typeof messageBuckets>[number]
const BucketTable = lazy(() => import('../../ui/Table').then(m => ({ default: m.Table<Bucket> })))
// The board's one time format: "Nov 4 14:20".
const date = (ts: number) => stamp(ts, true)

function Messages(props: { range?: BoardRange; messages?: BoardSeries['messages']; panel: PanelProps }) {
  const [values, setValues] = createSignal(false)
  const fields = createMemo(() => props.panel.def.columns.map(column => ({ ...presentation(props.panel.ctx, column), id: column.path })))
  const series = createMemo(() => fields().map(({ label }) => ({ label })))
  const points = createMemo(() => messageBuckets(props.range, props.messages))
  const partial = () => props.range?.bucket_starts?.[props.range.partial_bucket ?? -1]
  const description = () => {
    const s = props.range?.bucket_s
    const duration = s && s > 0 ? fmtDur(s) : 'Time'
    if (partial() == null) return `${duration} buckets`
    return `${duration} buckets · ${partial() === props.range?.bucket_starts.at(-1) ? 'Final bucket partial' : `Partial bucket at ${date(partial()!)}`}`
  }
  const available = () => points().some(p => p.values.some(v => v !== null))
  return <section class={styles.trend} aria-label="Message activity">
    <div class={styles.trendHead}>
      <h4>Message activity</h4>
      <Show when={available()}>
        <button type="button" class={styles.switch} onClick={() => setValues(!values())}>
          {values() ? 'Show message chart' : 'Show bucket values'}
        </button>
      </Show>
    </div>
    <Show when={available()} fallback={<p class={styles.note}>{props.range?.bucket_starts?.length === 0
      ? 'No time buckets in this range.' : 'Message counts by time are not available from this source.'}</p>}>
      <Show when={!values()} fallback={
        <BucketTable label="Message counts by bucket" pageSize={6} rows={points()} rowId={row => String(row.x)}
          fields={[{ id: 'bucket', label: 'Bucket start', read: row => row.x,
            format: value => `${date(Number(value))}${value === partial() ? ' (partial)' : ''}` },
            ...fields().map(({ id, label, format }, i) => ({ id, label, format,
              numeric: true, read: (row: Bucket) => row.values[i] }))]} />
      }>
        <div class={rail.messagePlot}><Chart label="Messages by role" description={description()}
          series={series()} points={points()} xAxis="time" /></div>
      </Show>
    </Show>
  </section>
}

export default function AgentActivity(props: PanelProps) {
  const messages = createMemo(() => props.ctx.read({ field: 'series', path: 'messages' }))
  const range = createMemo(() => props.ctx.read({ field: 'range' }))
  const population = createMemo(() => props.ctx.read({ field: 'scope' }))
  const kpis = createMemo(() => props.ctx.read({ field: 'kpis' }))
  // These are all fields of the same selected board result. A missing field must not hide its siblings.
  const history = createMemo(() => {
    const reads = [messages(), range(), population(), kpis()]
    return reads.find(read => read.state === 'stale') ?? reads.find(usable) ?? reads.find(read => read.state === 'error') ?? reads[0]
  })
  const metric = (read: Read, key: string) => measured(at(read.value, key))
  const selectedModel = () => props.ctx.filters().model !== 'all' && props.ctx.filters().model
  const selectedTool = () => props.ctx.tools()?.length === 1 ? props.ctx.tools()![0] : undefined
  const window = () => range().value as BoardRange | undefined
  const period = () => {
    const v = window()
    if (v && Number.isFinite(v.since) && Number.isFinite(v.until) && v.until >= v.since) return `${date(v.since)} – ${date(v.until)}`
  }
  const calls = () => metric(kpis(), 'tool_calls')
  const rate = () => metric(kpis(), 'fail_rate')
  const failed = () => metric(kpis(), 'failures')
  const trend = createMemo(() => {
    const values = at(kpis().value, 'spark.failures')
    return Array.isArray(values) ? values.map(v => measured(v) ?? null) : []
  })
  const counts = createMemo(() => trend().filter((v): v is number => v !== null))
  return <Show when={usable(history())} fallback={
    <PanelState state={history().state as 'loading' | 'error' | 'unavailable'} message={history().message}
      onRetry={history().state === 'error' ? props.ctx.refresh : undefined} inline />
  }>
    <div class={styles.activity}>
      <div class={styles.context}>
        <span><strong>{fmtNum(metric(population(), 'shown_agents'))}</strong> agents
          {' · '}<strong>{fmtNum(metric(population(), 'shown_sessions'))}</strong> sessions with activity in the selected time
          <Show when={selectedModel()}>{model => <> · <VendorIcon model={model()} />{model()}</>}</Show>
          <Show when={selectedTool()}>{tool => <> · <VendorIcon tool={tool()} />{props.ctx.board('tool_labels')?.[tool()] ?? tool()}</>}</Show></span>
          <span>
          <Show when={period()}>{label => <span class={styles.period}>{label()}</span>}</Show></span>
        <Show when={history().state === 'stale'}>
          <PanelState state="stale" inline message="Recorded history is stale." updatedAt={history().updatedAt} />
        </Show>
      </div>
      <div class={rail.activityGrid} style={{ 'grid-template-columns': 'repeat(auto-fit, minmax(min(100%, 20rem), 1fr))' }}>
        <Messages range={window()} messages={messages().value as BoardSeries['messages'] | undefined} panel={props} />
        <section class={rail.outcomes} aria-label="Tool call outcomes">
          <h4>Failed tool calls</h4>
          <V2HoverCard title="Failed tool calls" tone={failed() ? 'warning' : 'tool'}
            detail={<InfoFacts rows={[{ label: 'Failed calls', value: failed() == null ? 'Not reported' : exact(failed()!) },
              { label: 'Total calls', value: calls() == null ? 'Not reported' : exact(calls()!) }]} />}>
            <strong class={rail.outcomeNumber}>{fmtN(failed())}</strong>
            <span class={rail.muted}> {calls() == null ? '· total not reported' : `of ${fmtN(calls())} calls`}</span>
          </V2HoverCard>
          <Meter label="Failure rate" value={rate()} max={1} tone={rate() ? 'warning' : 'neutral'}
            display={fmtRate(rate())} />
          <Show when={counts().length}><V2HoverCard class={rail.failureTrend} title="Failed calls over time" tone="warning"
            detail={<InfoFacts rows={sparkPoints(trend(), window(), exact).map((point, i) => ({
              label: `Interval ${i + 1}`, value: point,
            }))} />}>
            <small>Failures over time · peak {fmtN(Math.max(...counts()))} per interval</small>
            <Spark values={trend()} />
          </V2HoverCard></Show>
        </section>
      </div>
    </div>
  </Show>
}
