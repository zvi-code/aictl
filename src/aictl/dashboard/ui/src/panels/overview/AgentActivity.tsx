import { createMemo, createSignal, For, lazy, Show, untrack } from 'solid-js'
import type { BoardRange, BoardSeries } from '../../data/contract.gen'
import { fmtDur, fmtN, fmtNum, fmtRate, stamp } from '../../design/format'
import { Chart } from '../../ui/Chart'
import { Meter } from '../../ui/Meter'
import { PanelState } from '../../ui/PanelState'
import { Spark, sparkPoints } from '../../ui/Spark'
import { InfoFacts } from '../../ui/InfoCard'
import { V2HoverCard } from '../v2/V2Visuals'
import { exact } from '../kinds/Stats'
import rail from '../kinds/kinds.module.css'
import { at } from '../data'
import { keyedRows, presentation, rowAction } from '../kinds/model'
import type { PanelProps, Read } from '../types'
import { messageBuckets } from './overviewMath'
import { measured, topRows, usable } from './Summary'
import styles from './AgentActivity.module.css'

type Bucket = ReturnType<typeof messageBuckets>[number]
const BucketTable = lazy(() => import('../../ui/Table').then(m => ({ default: m.Table<Bucket> })))
// The board's one time format: "Nov 4 14:20".
const date = (ts: number) => stamp(ts, true)
const modelLimit = 4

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
  const [messages, range, models, population, kpis] = untrack(() => props.def.sources.map(source => createMemo(() => props.ctx.read(source))))
  // These are all fields of the same selected board result. A missing field must not hide its siblings.
  const history = createMemo(() => {
    const reads = [messages(), range(), models(), population(), kpis()]
    return reads.find(read => read.state === 'stale') ?? reads.find(usable) ?? reads.find(read => read.state === 'error') ?? reads[0]
  })
  const ranked = createMemo(() => {
    const read = models()
    if (!Array.isArray(read.value)) return
    return topRows(keyedRows(read, ['model']), 'tokens', ({ row }) => typeof row.model === 'string' ? row.model : '')
  })
  const metric = (read: Read, key: string) => measured(at(read.value, key))
  const modelTotal = createMemo(() => ranked()?.reduce((n, item) => n + item.value, 0) ?? 0)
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
          {' · '}<strong>{fmtNum(metric(population(), 'shown_sessions'))}</strong> sessions with activity in the selected time</span>
          <span>
          <Show when={period()}>{label => <span class={styles.period}>{label()}</span>}</Show></span>
        <Show when={history().state === 'stale'}>
          <PanelState state="stale" inline message="Recorded history is stale." updatedAt={history().updatedAt} />
        </Show>
      </div>
      <div class={rail.activityGrid}>
        <Messages range={window()} messages={messages().value as BoardSeries['messages'] | undefined} panel={props} />
        <section class={styles.ranking} aria-label="Tokens by model">
          <h4>Tokens by model</h4>
          <Show when={ranked()?.length} fallback={<p class={styles.note}>{ranked()?.length === 0
            ? 'No model usage reported.' : 'Model token counts are not available from this source.'}</p>}>
            <p class={styles.note}>Top {Math.min(modelLimit, ranked()!.length)} of {ranked()!.length} · Share of reported model tokens</p>
            <ol class={rail.modelBars}><For each={ranked()?.slice(0, modelLimit)} keyed={item => item.id}>{item => {
              const model = () => item().label
              const selected = () => props.ctx.filters().model === model()
              const action = () => rowAction(props.def, props.ctx, { model: model() })
              const name = () => `${selected() ? 'Clear filter for' : 'Filter by'} model ${model()}`
              const portion = () => modelTotal() ? ` · ${fmtRate(item().value / modelTotal())}` : ''
              return <li><V2HoverCard tone="model" title={model() || 'Unreported model'} tabIndex={action() ? -1 : 0}
                detail={<InfoFacts rows={[{ label: 'Tokens', value: exact(item().value) },
                  { label: 'All reported model tokens', value: exact(modelTotal()) }]} />}>
                <Meter label={model() || 'Unreported model'} value={item().value} max={modelTotal()}
                display={`${fmtN(item().value)}${portion()}`}
                labelContent={<Show when={action()} fallback="Unreported model">{command =>
                  <button type="button" class={styles.filter} aria-pressed={selected() ? 'true' : 'false'} aria-label={name()} title={name()}
                    onClick={() => command().run()}>{model()}</button>
                }</Show>} /></V2HoverCard></li>
            }}</For></ol>
          </Show>
        </section>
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
