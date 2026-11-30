import { createMemo, createSignal, For, lazy, Loading, Show, untrack, type Accessor } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { Chart } from '../../ui/Chart'
import { laneDomain, Lanes } from '../../ui/Lanes'
import { stepOf } from '../../ui/chartData'
import { PanelState } from '../../ui/PanelState'
import { seriesToken, type SeriesColour } from '../../ui/seriesColours'
import { fmtN, fmtPct } from '../../design/format'
import { at } from '../data'
import type { Breakdown, ChartOptions, FieldRef, PanelProps, Read } from '../types'
import { presentation } from './model'
import { States } from './States'
import { aggregateFor, axisNaming, rangeValues } from './seriesReadout'
import styles from './kinds.module.css'

type SeriesRow = { x: number; values: (number | null)[] }
// Rows of a breakdown the tooltip lists; the rest are summed in one line.
const BREAKDOWN_ROWS = 6
const share = (value: number, total: number) => total > 0 ? fmtPct(value / total * 100) : ''
// A count in the legend is short (2.25 B); the tooltip and the table give every digit.
const LEGEND_FULL_BELOW = 10_000
const Table = lazy(() => import('../../ui/Table').then(module => ({ default: module.Table<SeriesRow> })))

export default function Series(props: PanelProps & { setup?: ChartOptions['setup'] }) {
  const { ctx, def } = untrack(() => props as PanelProps & { def: Extract<PanelProps['def'], { kind: 'chart' }> })
  const setup = untrack(() => (props.setup ?? def.chart.setup)?.(props))
  return <SeriesView panel={props} columns={setup?.columns ?? (() => def.columns)}
    source={setup?.read ?? (() => ctx.read(def.sources[0]))} axis={setup?.axis ?? (() => ctx.read(def.chart.x))}
    description={def.chart.description} time={def.chart.time} stack={def.chart.stack} select={def.chart.select} lanes={def.chart.lanes}
    namedControls={def.chart.namedControls} compact={props.params.compact === true}
    controls={setup?.controls} summary={setup?.summary} table={setup?.table} retry={setup?.retry}
    colours={setup?.colours} breakdown={setup?.breakdown} />
}

export function SeriesView(props: {
  panel: PanelProps; columns: Accessor<readonly FieldRef[]>; source: Accessor<Read>; axis: Accessor<Read>
  description: string; label?: string; time?: boolean; stack?: boolean; select?: boolean; lanes?: boolean
  controls?: JSX.Element; summary?: JSX.Element; table?: () => JSX.Element
  retry?: () => void; empty?: string; namedControls?: boolean; compact?: boolean
  colours?: Accessor<readonly SeriesColour[] | undefined>; breakdown?: (bucket: number, column: number | null) => Breakdown | undefined
}) {
  const { ctx, def } = untrack(() => props.panel)
  const [table, setTable] = createSignal(false)
  // The bucket the user picked by hover or arrow keys; null shows the whole range.
  const [index, setIndex] = createSignal<number | null>(null)
  const [hidden, setHidden] = createSignal(new Set<string>())
  const source = createMemo(() => props.source())
  const axis = createMemo(() => props.axis())
  const columns = createMemo(() => props.columns())
  const data = createMemo(() => columns().map(column => at(source().value, column.path)))
  const rows = createMemo<SeriesRow[]>(() => {
    const ticks = axis().value
    return Array.isArray(ticks) ? ticks.flatMap((x, i) => typeof x === 'number' && Number.isFinite(x) ? [{
      x,
      values: data().map(column => Array.isArray(column) && typeof column[i] === 'number' && Number.isFinite(column[i])
        ? Number(column[i]) : null),
    }] : []) : []
  })
  const display = createMemo(() => columns().map(column => presentation(ctx, column)))
  const units = createMemo(() => new Set(display().map(field => field.unit)))
  const ratio = () => units().size === 1 && units().has('ratio')
  const unit = () => ratio() || (units().size === 1 && units().has('percent')) ? '%' : undefined
  const naming = createMemo(() => axisNaming(display().map(field => field.unit)))
  const visible = (i: number) => !hidden().has(columns()[i].path)
  const colour = (i: number) => props.colours?.()?.[i]
  const series = createMemo(() => display().map(({ label }, i) => ({ label, visible: visible(i), color: colour(i) })), {
    equals: (a, b) => a.length === b.length && a.every((series, i) =>
      series.label === b[i].label && series.visible === b[i].visible && series.color === b[i].color),
  })
  // The series of a stack add up: a part can be given as a share of the whole.
  const adds = createMemo(() => Boolean(props.stack) && display().every(field => aggregateFor(field.unit) === 'sum'))
  const step = createMemo(() => stepOf(rows().map(row => row.x)) ?? bucketSeconds())
  const points = createMemo(() => rows().map(row => {
    if (!props.stack) return ratio() ? { x: row.x, values: row.values.map(value => value === null ? null : value * 100) } : row
    let total = 0
    return { x: row.x, values: row.values.map((value, i) => value === null ? null : total += visible(i) ? value : 0) }
  }))
  const result = (): Read => {
    for (const value of [source(), axis()]) {
      if (value.state !== 'ready' && value.state !== 'stale') return value
    }
    if (!rows().some(row => row.values.some(value => value != null))) {
      if (props.table && columns().length && rows().length) return { state: 'stale', message: 'This measure is not available from this source' }
      return { state: !columns().length || data().some(Array.isArray) ? 'empty' : 'unavailable' }
    }
    return [source(), axis()].find(value => value.state === 'stale') ??
      (data().some(column => !Array.isArray(column))
        ? { state: 'stale', message: 'Some series are not available from this source' } : { state: 'ready' })
  }
  const formatX = (value: number) => props.time ? new Date(value * 1000).toLocaleString() : String(value)
  const label = () => props.label ?? def.title
  const active = () => index() == null ? null : Math.min(index()!, Math.max(rows().length - 1, 0))
  const bucketSeconds = () => ctx.board('range', true)?.bucket_s ?? 0
  const apply = (start: number, end: number) => {
    const data = rows(), since = data[Math.min(start, end)]?.x
    const last = data[Math.max(start, end)]?.x
    const until = data[Math.max(start, end) + 1]?.x ??
      (last == null ? undefined : last + bucketSeconds())
    if (since != null && until != null && until > since) ctx.select({ since, until })
  }
  const toggle = (i: number) => setHidden(old => {
    const next = new Set(old)
    const key = columns()[i].path
    if (next.has(key)) next.delete(key)
    else next.add(key)
    return next
  })
  const picked = () => active() == null ? undefined : rows()[active()!]
  const rangeText = () => {
    const first = rows()[0], last = rows().at(-1)
    return first && last ? `${formatX(first.x)} – ${formatX(last.x + bucketSeconds())}` : ''
  }
  const bucketText = createMemo(() => picked() ? formatX(picked()!.x) : rangeText())
  const brief = (i: number, value: number) => {
    const unit = display()[i].unit
    return (unit === undefined || unit === 'count' || unit === 'tokens') && Math.abs(value) >= LEGEND_FULL_BELOW ? fmtN(value) : display()[i].format(value)
  }
  // Until a bucket is picked the readout is the range: totals, or averages for shares and gauges.
  const reading = createMemo(() => {
    const row = picked()
    const values = row ? row.values : rangeValues(rows(), display().map(field => field.unit))
    const shown = values.map((_, i) => visible(i))
    const total = adds() ? values.reduce<number>((sum, value, i) => sum + (shown[i] ? value ?? 0 : 0), 0) : 0
    return { total: adds() ? total : null, items: values.map((value, i) => !visible(i) ? '' : value == null ? '–' : [
      `${brief(i, value)}${row || aggregateFor(display()[i].unit) === 'sum' ? '' : ' avg'}`,
      adds() ? share(value, total) : '',
    ].filter(Boolean).join(' · ')) }
  })
  // The numbers are in the legend, beside the colour they belong to; this line says what they are of.
  const scopeText = () => {
    const total = reading().total
    return [picked() ? '' : 'Range', total == null ? '' : `Total ${display()[0].format(total)}`].filter(Boolean).join(' · ')
  }
  /** What the tooltip says about a bucket and the series under the pointer, as plain text: built again each time the pointer
   * moves to another bucket or segment. */
  const tipModel = (index: number, under: number | null) => {
    const row = rows()[index]
    if (!row) return undefined
    const listed = columns().map((_, i) => i).filter(i => visible(i) && row.values[i] != null && (!props.stack || row.values[i]! > 0))
    // A stacked bar is read from its top down, as it is drawn.
    if (props.stack) listed.reverse()
    const total = adds() ? listed.reduce((sum, i) => sum + row.values[i]!, 0) : null
    const format = display()[under ?? listed[0] ?? 0]?.format ?? String
    const split = props.breakdown?.(index, under)
    const splitTotal = split?.rows.reduce((sum, item) => sum + item.value, 0) ?? 0
    const rest = split?.rows.slice(BREAKDOWN_ROWS) ?? []
    const restSum = rest.reduce((sum, item) => sum + item.value, 0)
    return {
      when: `${formatX(row.x)}${props.time && step() ? ` – ${formatX(row.x + step())}` : ''}`,
      items: listed.map(i => ({ key: display()[i].label, under: i === under, mark: `var(${seriesToken(colour(i), i)})`,
        value: display()[i].format(row.values[i]!), share: total == null ? '' : share(row.values[i]!, total) })),
      total: total != null && listed.length > 1 ? format(total) : null,
      split: split?.rows.length ? {
        title: split.title,
        rows: [...split.rows.slice(0, BREAKDOWN_ROWS).map(item => ({ key: item.label, value: format(item.value), share: share(item.value, splitTotal) })),
          ...rest.length ? [{ key: `${rest.length} more`, value: format(restSum), share: share(restSum, splitTotal) }] : []],
      } : null,
    }
  }
  const tip = (at: Accessor<{ index: number; series: number | null }>) => {
    const model = createMemo(() => tipModel(at().index, at().series))
    return <Show when={model()}>{shown => <div class={styles.tip}>
      <p class={styles.tipWhen}>{shown().when}</p>
      <dl class={styles.tipRows}>
        <For each={shown().items}>{item => <div class={item.under ? styles.tipUnder : undefined} data-tip-series={item.key}>
          <dt><span class={styles.tipMark} style={{ background: item.mark }} />{item.key}</dt><dd>{item.value}</dd><dd>{item.share}</dd>
        </div>}</For>
        <Show when={shown().total}>{total => <div class={styles.tipTotal}><dt>Total</dt><dd>{total()}</dd><dd /></div>}</Show>
      </dl>
      <Show when={!shown().items.length}><p class={styles.tipNote}>Nothing reported in this bucket</p></Show>
      <Show when={shown().split}>{split => <>
        <p class={styles.tipHead}>{split().title}</p>
        <dl class={styles.tipRows} data-tip-breakdown>
          <For each={split().rows}>{item => <div><dt>{item.key}</dt><dd>{item.value}</dd><dd>{item.share}</dd></div>}</For>
        </dl>
      </>}</Show>
    </div>}</Show>
  }
  const lanes = createMemo(() => display().flatMap((field, i) => !visible(i) ? [] : [{
    label: field.label, colour: colour(i), reading: reading().items[i], values: points().map(point => point.values[i] ?? null),
  }]))
  const domain = createMemo(() => laneDomain(lanes(), ratio() || unit() === '%' ? 100 : undefined))
  const tick = (x: number, day: boolean) => new Date(x * 1000).toLocaleString(undefined, day || step() >= 86400
    ? { month: 'numeric', day: 'numeric' } : { hour: 'numeric' })
  const axisValue = (value: number) => unit() === '%' ? `${Number(value.toPrecision(3))}%` : display()[0]?.format(value) ?? String(value)
  const lanePlot = () => <Lanes label={label()} description={props.description} lanes={lanes()} xs={rows().map(row => row.x)}
    domain={domain()} domainText={`One scale: ${axisValue(domain()[0])} at the foot of a row, ${axisValue(domain()[1])} at its top. A gap: too little input in that bucket.`}
    tick={tick} tooltip={at => tip(() => ({ index: at(), series: null }))} onHover={props.select ? setIndex : undefined} />
  const plot = () => props.lanes ? lanePlot() : <Chart label={label()} description={props.description} series={series()} points={points()}
    xAxis={props.time ? 'time' : 'number'} stack={props.stack} bars={props.stack} step={step()} unit={unit()} axisLabel={naming().label}
    ticks={naming().formatTicks ? values => values.map(display()[0].format) : undefined} readout={reading().items} tooltip={tip}
    onToggleSeries={toggle} onHover={props.select ? setIndex : undefined} onBrush={props.select ? apply : undefined} />
  return <><Show when={props.compact}>{props.controls}</Show><States result={result} empty={props.empty ?? def.empty} retry={props.retry ?? ctx.refresh} reserveStaleSpace>
    <Show when={props.compact && !table()}><div class={styles.compactPlot}>{plot()}</div></Show>
    <div class={props.compact ? `${styles.chartTools} ${styles.compactChart}` : styles.chartTools}>
      <Show when={!props.compact}>{props.controls}</Show>
      <button class={styles.button} type="button" onClick={() => setTable(!table())}>{props.namedControls ?
        `Show ${label()} ${table() ? 'chart' : 'table'}` : table() ? 'Show chart' : 'Show data table'}</button>
      <Show when={props.select}>
        <button class={`${styles.button} ${styles.chartBucket}`} type="button"
          aria-label={`${props.namedControls ? `Select ${label()} time bucket` : 'Select chart bucket'}: ${bucketText()}`}
          onClick={() => { const at = active(); if (at != null) apply(at, at) }} onKeyDown={event => {
            if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
              event.preventDefault()
              const step = event.key === 'ArrowLeft' ? -1 : 1
              setIndex(Math.max(0, Math.min(rows().length - 1, (active() ?? (step < 0 ? rows().length : -1)) + step)))
            } else if (event.key === 'Escape') { event.preventDefault(); setIndex(null); ctx.select(null) }
          }}>{bucketText()}</button>
        <span>{scopeText()}</span>
      </Show>
    </div>
    <Show when={!table()} fallback={
      <Loading fallback={<PanelState state="loading" inline />}>
        {props.table?.() ?? <Table label={`${label()} data`} rows={rows()} rowId={row => String(row.x)}
          fields={[
            { id: 'x', label: props.time ? 'Bucket start' : 'X', read: row => row.x, format: value => formatX(Number(value)) },
            ...display().map(({ label, format }, i) => ({ id: columns()[i].path, label, format,
              read: (row: SeriesRow) => row.values[i] })),
          ]} />}
      </Loading>}>
      <Show when={!props.compact}>{plot()}</Show>
    </Show>
  </States><Show when={source().value != null || result().state !== 'loading'}>{props.summary}</Show></>
}
