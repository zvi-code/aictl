import { createEffect, createMemo, createSignal, createUniqueId, For, lazy, Loading, Show, untrack, type Accessor } from 'solid-js'
import type { JSX } from '@solidjs/web'
import type uPlot from 'uplot'
import { alignChartData, bucketAt, categoryLabels, flatRange, isolatedIndices, nearestSeries, segmentAt, stepOf, tickLabels, type ChartPoint } from './chartData'
import { Icon } from './Icon'
import { InfoCardShell } from './InfoCard'
import { dayLabel, hourLabel } from '../design/format'
import { PanelState } from './PanelState'
import { seriesToken, type SeriesColour } from './seriesColours'
import styles from './Chart.module.css'

// uPlot's default value-axis width in CSS pixels.
const AXIS_SIZE = 42
// A bar takes this part of its bucket and is never wider than this many pixels.
const BAR_SHARE = 0.84, BAR_MAX_PX = 96
// A line is under the pointer when it is within this part of the value axis of it.
const LINE_REACH = 0.08
// The gap between the pointer and its tooltip, in pixels.
const TIP_GAP = 14
// `open`: what the series names (a node, a model) opens from the legend, beside the name that hides and shows it.
type ChartSeries = { label: string; color?: SeriesColour; paths?: uPlot.Series.PathBuilder; visible?: boolean
  open?: { label: string; run: () => void } }
type YRange = readonly [number, number]
/** What is under the pointer: the bucket, the series (null between or above them) and where the pointer is on the page. */
type Hit = { index: number; series: number | null; x: number; y: number }

function barRange(min: number, max: number): [number, number] {
  const low = Math.min(0, min), high = Math.max(0, max)
  if (!(high > low)) return [0, 1]
  const rough = (high - low) / 5, power = 10 ** Math.floor(Math.log10(rough))
  const step = ([1, 2, 5].find(n => n * power >= rough) ?? 10) * power
  const topStep = Math.floor(Number((high / step).toPrecision(14))) + 1
  return [Math.floor(low / step) * step, high === 0 ? 0 : Number((topStep * step).toPrecision(14))]
}

// Keep uPlot's size-dependent ticks, except where a label would crowd a scale endpoint.
function endpointTicks(_chart: uPlot, _axis: number, min: number, max: number, step: number) {
  const ticks = [min]
  if (step > 0) for (let i = Math.ceil(min / step + .5); i * step <= max - step / 2; i++) {
    ticks.push(Number((i * step).toPrecision(14)))
  }
  ticks.push(max)
  return ticks
}

const Plot = lazy(() => Promise.all([import('uplot'), import('uplot/dist/uPlot.min.css')]).then(([{ default: UPlot }]) => ({
  default: (props: PlotProps) => PlotCanvas(props, UPlot),
})))

type PlotProps = {
  series: readonly ChartSeries[]; points: readonly ChartPoint[]; time: boolean; unit?: string; axisLabel?: string; yRange?: YRange; categories?: readonly string[]
  ticks?: (values: readonly number[]) => string[]
  stack?: boolean; bars?: boolean; sampledLine?: boolean; step?: number; sync?: string
  onBrush?: (start: number, end: number) => void; onHover?: (index: number) => void; onPoint?: (hit: Hit | null) => void
}

// uPlot draws in microtasks after construction. Keep two cold draws from
// sharing the same frame; regular data updates and resizes need no queue.
const coldPlots = new Set<() => void>()
let coldFrame = 0
function scheduleColdPlot() {
  if (coldFrame || !coldPlots.size) return
  coldFrame = requestAnimationFrame(() => {
    coldFrame = 0
    const draw = coldPlots.values().next().value
    if (draw) {
      coldPlots.delete(draw)
      draw()
    }
    scheduleColdPlot()
  })
}

// Callers often rebuild equal series arrays on each live update. Rebuilding
// the uPlot instance for them clears the canvas, so compare the plot shape by
// value and apply series visibility in place.
type Shape = { series: readonly ChartSeries[]; time: boolean; categorical: boolean; unit?: string; axisLabel?: string; yRange?: YRange; stack?: boolean; bars?: boolean; sampledLine?: boolean }
const sameShape = (a: Shape, b: Shape) => a.time === b.time && a.categorical === b.categorical && a.unit === b.unit && a.axisLabel === b.axisLabel && a.stack === b.stack &&
  a.bars === b.bars && a.sampledLine === b.sampledLine &&
  a.yRange?.[0] === b.yRange?.[0] && a.yRange?.[1] === b.yRange?.[1] && a.series.length === b.series.length &&
  a.series.every((item, i) => item.label === b.series[i].label && item.color === b.series[i].color && item.paths === b.series[i].paths)

function PlotCanvas(props: PlotProps, UPlot: typeof uPlot) {
  // `host` is the box that is measured. uPlot draws into `canvas`, which is out of flow,
  // so the plot never adds to the height of the box it is sized from.
  let host!: HTMLDivElement
  let canvas!: HTMLDivElement
  let bucket!: HTMLDivElement
  let plot: uPlot | undefined
  const aligned = createMemo(() => alignChartData(props.points, props.series.length))
  // Stacked bars are drawn tallest first, so each shorter running total paints over the foot of the one
  // before: the plot holds the series last to first, and the first series is the foot of the bar.
  const slot = (index: number) => props.bars ? props.series.length - index : index + 1
  const data = createMemo(() => {
    const [xs, ...columns] = aligned()
    return (props.bars ? [xs, ...columns.reverse()] : aligned()) as uPlot.AlignedData
  })
  const shape = createMemo<Shape>(() => ({
    series: props.series, time: props.time, categorical: props.categories != null, unit: props.unit, axisLabel: props.axisLabel, yRange: props.yRange, stack: props.stack,
    bars: props.bars, sampledLine: props.sampledLine,
  }), { equals: sameShape })
  const shown = createMemo(() => props.series.map(item => item.visible !== false),
    { equals: (a, b) => a.length === b.length && a.every((value, i) => value === b[i]) })
  createEffect(shape, ({ series, time, categorical, unit, axisLabel, yRange, stack, bars, sampledLine }) => {
    let frame = 0
    let width = 0, height = 0
    let nextWidth = 0, nextHeight = 0
    let style = getComputedStyle(host)
    const color = (token: string) => style.getPropertyValue(token).trim()
    const tone = (index: number) => color(seriesToken(series[index].color, index))
    // The bucket under the pointer is marked from its start to the start of the next one.
    const mark = (chart: uPlot, index: number | null) => {
      const xs = chart.data[0] as number[]
      if (!bars || index == null || xs[index] == null) { bucket.hidden = true; return }
      const from = chart.valToPos(xs[index], 'x'), to = chart.valToPos(xs[index] + (stepOf(xs) ?? untrack(() => props.step) ?? 3600), 'x')
      const ratio = devicePixelRatio
      bucket.hidden = false
      Object.assign(bucket.style, { left: `${chart.bbox.left / ratio + from}px`, width: `${Math.max(1, to - from)}px`,
        top: `${chart.bbox.top / ratio}px`, height: `${chart.bbox.height / ratio}px` })
    }
    const build = (item: ChartSeries, index: number): uPlot.Series => bars ? {
      label: item.label,
      show: untrack(shown)[index] ?? true,
      paths: UPlot.paths.bars!({ size: stack ? [BAR_SHARE, BAR_MAX_PX] : [.72, 36],
        align: categorical ? 0 : 1, radius: stack ? 0 : [.08, 0] }),
      fill: () => tone(index),
      // A line of the surface colour keeps the segments of a bar apart.
      stroke: () => color('--color-surface'),
      width: stack ? 1 : 0,
      points: { show: false },
    } : {
      label: item.label,
      show: untrack(shown)[index] ?? true,
      width: parseFloat(color('--chart-line-width')) || 2,
      stroke: () => tone(index),
      ...(stack && index === 0 ? { fill: () => `${tone(0)}55` } : {}),
      ...(item.paths ? { paths: item.paths } : {}),
      // A value with no neighbour draws no line, so it is drawn as a filled point.
      spanGaps: sampledLine,
      points: sampledLine ? { show: true, size: 4, width: 0, fill: () => tone(index) } : { fill: () => tone(index),
        filter: (chart: uPlot, seriesIndex: number, show: boolean) =>
          show ? null : isolatedIndices(chart.data[seriesIndex] as (number | null)[]) },
    }
    const ordered = series.map((item, index) => ({ item, index }))
    if (bars) ordered.reverse()
    const draw = () => {
        frame = 0
        if (!nextWidth || !nextHeight || (width === nextWidth && height === nextHeight)) return
        width = nextWidth
        height = nextHeight
        if (plot) plot.setSize({ width, height })
        else plot = new UPlot({
          width, height, padding: [8, 12, 0, 0],
          scales: { x: categorical ? { time, range: (_chart: uPlot, min: number, max: number) => [min - 0.5, max + 0.5] }
            // A bar runs from the start of its bucket to the start of the next: the axis ends one bucket after the last start.
            : bars ? { time, range: (chart: uPlot, min: number, max: number) =>
              [min, max + (stepOf((chart.data?.[0] ?? []) as number[]) ?? untrack(() => props.step) ?? 3600)] } : { time },
          y: { range: yRange ? [...yRange] : (_chart: uPlot, min: number, max: number) => bars ? barRange(min, max) :
            flatRange(min, max) ?? UPlot.rangeNum(min, max, 0.1, true) } },
          series: [{}, ...ordered.map(({ item, index }) => build(item, index))],
          axes: [0, 1].map(index => ({
            // uPlot needs the computed pixel size to scale text for the device.
            font: `${Math.round(parseFloat(style.fontSize))}px ${style.fontFamily}`,
            stroke: () => color('--color-muted'),
            // A bar chart has no lines across time: the bars are the buckets.
            grid: { show: !(bars && index === 0), stroke: () => color('--chart-grid-color'), width: parseFloat(color('--chart-grid-width')) || 1 },
            ticks: { stroke: () => color('--color-border') },
            ...(index === 0 && !categorical ? {
              size: 24, ticks: { size: 4, stroke: () => color('--color-border') },
              // uPlot recomputes space from the plot width on every resize, including a dock sash drag.
              space: (chart: uPlot, _axis: number, _min: number, _max: number, pixels: number) => {
                chart.ctx.save()
                chart.ctx.font = `${style.fontSize} ${style.fontFamily}`
                const needed = Math.ceil(chart.ctx.measureText(time ? 'Sep 30 23:59' : '−1,000.00').width) + 12
                chart.ctx.restore()
                return pixels / Math.max(1, Math.floor(pixels / needed))
              },
              ...(time ? { values: (chart: uPlot, values: number[]) => {
                const step = stepOf(values) ?? untrack(() => props.step) ?? 0
                let lastRight = 0
                chart.ctx.save()
                chart.ctx.font = `${style.fontSize} ${style.fontFamily}`
                const labels = values.map((x, i) => {
                  if (!Number.isFinite(x)) return ''
                  const date = new Date(x * 1000)
                  const clock = hourLabel(x) + (step > 0 && step < 60 ? `:${String(date.getSeconds()).padStart(2, '0')}` : '')
                  const label = step >= 365 * 86400 ? String(date.getFullYear()) : step >= 86400 ? dayLabel(x) :
                    !i || dayLabel(values[i - 1]) !== dayLabel(x) ? `${dayLabel(x)} ${clock}` : clock
                  const center = chart.valToPos(x, 'x', true) / devicePixelRatio
                  const half = chart.ctx.measureText(label).width / 2
                  if (center - half < lastRight || center + half > width) return ''
                  lastRight = center + half + 6
                  return label
                })
                chart.ctx.restore()
                return labels
              } } : {}),
            } : {}),
            ...(index === 0 && categorical ? {
              // One tick per category, named; the width of a category's slot sets how much of the name shows.
              splits: (chart: uPlot) => {
                const xs = chart.data[0] as number[], capacity = Math.max(1, Math.floor(chart.bbox.width / devicePixelRatio / 48))
                return xs.filter((_, i) => i % Math.max(1, Math.ceil(xs.length / capacity)) === 0)
              },
              values: (chart: uPlot, splits: number[]) => categoryLabels(untrack(() => props.categories) ?? [], splits,
                chart.bbox.width / devicePixelRatio / Math.max(splits.length, 1), parseFloat(style.fontSize) * 0.6 || 7),
            } : {}),
            ...(index === 1 ? {
              ...((bars && !yRange) || (sampledLine && yRange) ? { splits: endpointTicks } : {}),
              ...(axisLabel ? { label: axisLabel, labelFont: `${Math.round(parseFloat(style.fontSize))}px ${style.fontFamily}` } : {}),
              values: (_plot: uPlot, ticks: number[]) => untrack(() => props.ticks)?.(ticks) ?? tickLabels(ticks, unit),
              // Widen the value axis for long labels such as "30 GiB"; uPlot's fixed default clips them.
              size: (chart: uPlot, values: string[] | null, axis: number, cycle: number) => {
                const current = chart.axes[axis] as uPlot.Axis & { _size?: number }
                if (cycle > 1 && current._size) return current._size
                const longest = (values ?? []).reduce((wide, value) => value.length > wide.length ? value : wide, '')
                chart.ctx.font = (current.font as unknown as string[])[0]
                const gap = (current.ticks?.size ?? 10) + (current.gap ?? 5)
                return Math.max(AXIS_SIZE, Math.ceil(gap + 8 + chart.ctx.measureText(longest).width / devicePixelRatio))
              },
            } : {}),
          })),
          legend: { show: false },
          bands: stack && !bars ? series.slice(1).map((_item, index) => ({
            series: [index + 2, index + 1], fill: () => `${tone(index + 1)}55`,
          })) : undefined,
          cursor: { drag: { x: Boolean(props.onBrush), y: false, setScale: false },
            show: Boolean(props.onBrush || props.onHover || props.onPoint || props.categories),
            ...(bars ? { x: false, y: false, points: { show: false } } : {}),
            ...(props.sync ? { sync: { key: props.sync, setSeries: false } } : {}) },
          hooks: {
            // A downward triangle locates a measured sample below a zoomed axis without changing its value.
            drawSeries: sampledLine && yRange && yRange[0] > 0 ? [(chart, index) => {
              const { ctx, bbox } = chart, radius = 4 * devicePixelRatio, bottom = bbox.top + bbox.height
              ctx.save()
              ctx.beginPath()
              ctx.rect(bbox.left, bbox.top, bbox.width, bbox.height)
              ctx.clip()
              ctx.fillStyle = tone(index - 1)
              ctx.beginPath()
              chart.data[index].forEach((value, i) => {
                if (value == null || value >= yRange[0]) return
                const x = chart.valToPos(chart.data[0][i], 'x', true)
                ctx.moveTo(x, bottom)
                ctx.lineTo(x - radius, bottom - 2 * radius)
                ctx.lineTo(x + radius, bottom - 2 * radius)
                ctx.closePath()
              })
              ctx.fill()
              ctx.restore()
            }] : [],
            setSelect: [chart => untrack(() => {
              const { left, width } = chart.select
              if (!width || !props.onBrush) return
              const xs = chart.data[0] as number[]
              const at = (position: number) => bars ? bucketAt(xs, chart.posToVal(position, 'x')) ?? 0 : chart.posToIdx(position)
              const a = at(left), b = at(left + width)
              chart.setSelect({ left: 0, top: 0, width: 0, height: 0 }, false)
              if (a != null && b != null) props.onBrush(a, b)
            })],
            setCursor: [chart => untrack(() => {
              const { left, top } = chart.cursor
              const index = left == null || top == null || left < 0 || top < 0 ? null
                : bars && !categorical ? bucketAt(chart.data[0] as number[], chart.posToVal(left, 'x')) : chart.cursor.idx ?? null
              if (!categorical) mark(chart, index)
              if (index == null || left == null || top == null) { props.onPoint?.(null); return }
              props.onHover?.(index)
              // The axis shows a shortened name; the full one is the title under the pointer.
              if (props.categories) host.title = props.categories[index] ?? ''
              if (!props.onPoint) return
              const column = aligned().slice(1).map(values => (values as (number | null)[])[index])
              const value = chart.posToVal(top, 'y'), scale = chart.scales.y
              const under = stack ? segmentAt(column, shown(), value)
                : nearestSeries(column, shown(), value, ((scale.max ?? 0) - (scale.min ?? 0)) * LINE_REACH)
              const over = chart.over.getBoundingClientRect()
              props.onPoint({ index, series: under, x: over.left + left, y: over.top + top })
            })],
          },
        }, untrack(data), canvas)
    }
    const leave = () => { bucket.hidden = true; untrack(() => props.onPoint)?.(null) }
    host.addEventListener('pointerleave', leave)
    const observer = new ResizeObserver(([{ contentRect }]) => {
      nextWidth = Math.round(contentRect.width)
      nextHeight = Math.round(contentRect.height)
      if (plot) {
        if (!frame) frame = requestAnimationFrame(draw)
      } else if (nextWidth && nextHeight) {
        coldPlots.add(draw)
        scheduleColdPlot()
      }
    })
    observer.observe(host)
    const theme = new MutationObserver(() => {
      style = getComputedStyle(host)
      plot?.redraw(true, true)
    })
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
    return () => {
      host.removeEventListener('pointerleave', leave)
      observer.disconnect()
      theme.disconnect()
      cancelAnimationFrame(frame)
      coldPlots.delete(draw)
      plot?.destroy()
      plot = undefined
    }
  })
  createEffect(shown, next => next.forEach((show, index) => {
    if (plot && plot.series[slot(index)]?.show !== show) plot.setSeries(slot(index), { show })
  }))
  // When the series count changes, this effect can run before the shape effect
  // replaces the plot. The new plot takes the current data when it is built.
  createEffect(data, next => { if (plot && plot.series.length === next.length) plot.setData(next) })
  return <div ref={host} class={styles.plot} aria-hidden="true">
    <div ref={canvas} class={styles.canvas} style={{ position: 'absolute', inset: 0 }} />
    <div ref={bucket} class={styles.bucket} hidden />
  </div>
}

export function Chart(props: {
  label: string
  description: string
  series: readonly ChartSeries[]
  points: readonly ChartPoint[]
  xAxis?: 'time' | 'number'
  unit?: string
  // Names of the x values 1, 2, 3 ... of a category chart, one tick per category.
  categories?: readonly string[]
  // Names the value axis when its ticks carry no unit ("tokens").
  axisLabel?: string
  // Formats the value-axis ticks together; replaces the compact number and unit suffix.
  ticks?: (values: readonly number[]) => string[]
  yRange?: YRange
  stack?: boolean
  // Draws the stack as one bar per x value, from that x to the next: for sums per time bucket.
  bars?: boolean
  /** Mark measured samples and connect them, without manufacturing values for missing buckets. */
  sampledLine?: boolean
  // The width of one bucket in x units, for a chart of bars with a single bucket.
  step?: number
  // What the tooltip at the pointer shows for the bucket and the series under the pointer (null: none); it follows the pointer.
  tooltip?: (at: Accessor<{ index: number; series: number | null }>) => JSX.Element
  // Plots with the same key move their cursors together.
  sync?: string
  // A formatted value per series, shown in the legend.
  readout?: readonly (string | undefined)[]
  // When the legend values are: the bucket under the pointer, or the newest one ("At 14:00 – 14:06").
  readoutAt?: string
  onBrush?: (start: number, end: number) => void
  onHover?: (index: number) => void
  onToggleSeries?: (index: number) => void
}) {
  const caption = createUniqueId()
  const [hit, setHit] = createSignal<Hit | null>(null)
  // The tooltip's content changes when the pointer moves to another bucket or segment, not with every pixel.
  const under = createMemo(() => { const at = hit(); return at ? { index: at.index, series: at.series } : null },
    { equals: (a, b) => a?.index === b?.index && a?.series === b?.series })
  let tip: HTMLDivElement | undefined
  const [tipSize, setTipSize] = createSignal({ width: 0, height: 0 })
  // The tooltip is in the top layer: no panel cuts it.
  createEffect(() => Boolean(props.tooltip && hit()), open => {
    if (!tip?.showPopover) return
    if (!open) { if (tip.matches(':popover-open')) tip.hidePopover(); return }
    if (!tip.matches(':popover-open')) tip.showPopover()
    const observer = new ResizeObserver(([entry]) => setTipSize({ width: entry.contentRect.width, height: entry.contentRect.height }))
    observer.observe(tip)
    return () => observer.disconnect()
  })
  // The tooltip opens away from the nearer edge of the window, so it is never cut.
  const offset = (cursor: number, size: number, viewport: number) => Math.max(4, Math.min(viewport - size - 4,
    cursor + TIP_GAP + size <= viewport ? cursor + TIP_GAP : cursor - size - TIP_GAP))
  const place = (at: Hit): JSX.CSSProperties => ({ left: `${offset(at.x, tipSize().width, innerWidth)}px`,
    top: `${offset(at.y, tipSize().height, innerHeight)}px` })
  return <Show when={props.points.length && props.series.length} fallback={<PanelState state="empty" />}>
    <figure class={styles.figure} data-sampled={props.sampledLine ? '' : undefined} aria-labelledby={caption}>
      <figcaption class={styles.caption} id={caption}><span class={styles.srOnly}>{props.label} — </span>{props.description}</figcaption>
      <Loading fallback={<div class={styles.plot} aria-hidden="true" />}>
        <Plot series={props.series} points={props.points} time={props.xAxis === 'time'} unit={props.unit} axisLabel={props.axisLabel} categories={props.categories} ticks={props.ticks} yRange={props.yRange}
          stack={props.stack} bars={props.bars} sampledLine={props.sampledLine} step={props.step} sync={props.sync} onBrush={props.onBrush} onHover={props.onHover}
          onPoint={props.tooltip ? setHit : undefined} />
      </Loading>
      <Show when={props.tooltip}>
        <div ref={tip} popover="manual" class={styles.tip} style={hit() ? place(hit()!) : undefined} data-chart-tip>
          <Show when={under()}>{at => <InfoCardShell>{props.tooltip!(at)}</InfoCardShell>}</Show>
        </div>
      </Show>
      <Show when={!props.bars || props.series.length > 1 || props.readout || props.onToggleSeries || props.series[0]?.open}>
      <ul class={styles.legend} aria-label="Chart series">
        <Show when={props.readout && props.readoutAt}><li class={styles.readoutAt}>{props.readoutAt}</li></Show>
        <For each={props.series}>{(item, index) =>
          <li><span class={props.bars ? `${styles.mark} ${styles.block}` : styles.mark} aria-hidden="true"
            style={{ background: `var(${seriesToken(item.color, index())})` }} />
            <Show when={props.onToggleSeries} fallback={item.label}>
              <button type="button" class={styles.toggle} title={item.label} aria-pressed={item.visible === false ? 'false' : 'true'}
                onClick={() => props.onToggleSeries?.(index())}>{item.label}</button>
            </Show>
            <Show when={props.readout}>{readout => <strong class={styles.reading}>{readout()[index()] ?? 'n/a'}</strong>}</Show>
            <Show when={item.open}>{open => <button type="button" class={styles.open} aria-label={open().label} title={open().label}
              onClick={() => open().run()}><Icon glyph="chev" small /></button>}</Show>
          </li>
        }</For>
      </ul></Show>
    </figure>
  </Show>
}
