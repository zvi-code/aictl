import { createEffect, createMemo, createSignal, createUniqueId, For, Show, type Accessor } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { seriesToken, type SeriesColour } from './seriesColours'
import styles from './Lanes.module.css'

/** One row of a lane chart: a series on its own line, so series with close values never lie on each other. */
export type Lane = { label: string; colour?: SeriesColour; values: readonly (number | null)[]; reading?: string }

// The drawing box of one lane; the lines keep their width however the box is stretched.
const W = 1000, H = 100
// Labelled buckets on the time axis, at most.
const TICKS = 8
// The width one axis label takes with the space after it ("Nov 24" is about 42 px at the small text size).
const TICK_SPACING_PX = 64
const TIP_GAP = 14

/** The height in the box of *value* in a lane from *lo* (its foot) to *hi* (its top). */
export function laneY(value: number, lo: number, hi: number): number {
  return H - (Math.min(hi, Math.max(lo, value)) - lo) / (hi - lo || 1) * H
}

/** A line through the middle of each bucket, broken where a bucket has no value; a value with no neighbour is a dot. */
export function lanePath(values: readonly (number | null)[], lo: number, hi: number): { line: string; dots: string } {
  const x = (i: number) => ((i + 0.5) / values.length * W).toFixed(1)
  let line = '', dots = ''
  values.forEach((value, i) => {
    if (value == null) return
    const y = laneY(value, lo, hi).toFixed(1)
    const before = values[i - 1] != null, after = values[i + 1] != null
    if (!before && !after) dots += `M${x(i)} ${y}h0`
    else line += `${before ? 'L' : 'M'}${x(i)} ${y}`
  })
  return { line, dots }
}

/** How many axis labels fit across a plot *width* pixels wide: at least one, at most TICKS. A width not measured
 * yet (0) allows TICKS. A compact plot beside a legend is about 75 px wide: seven day names there lay on each other. */
export function ticksFitting(width: number): number {
  return width > 0 ? Math.max(1, Math.min(TICKS, Math.floor(width / TICK_SPACING_PX))) : TICKS
}

/** Up to *most* bucket indices to name on the time axis, evenly spaced, the first always among them. */
export function tickIndices(count: number, most = TICKS): number[] {
  if (count <= 0) return []
  const every = Math.max(1, Math.ceil(count / most))
  return Array.from({ length: Math.ceil(count / every) }, (_, i) => i * every)
}

/** The buckets to name when they span days: the first bucket of each day, at most *most* of them. Null when
 * the buckets are within two days, so the hours are named instead. */
export function dayTicks(xs: readonly number[], most = TICKS): number[] | null {
  const day = (x: number) => new Date(x * 1000).toDateString()
  const starts = xs.flatMap((x, i) => i === 0 || day(x) !== day(xs[i - 1]) ? [i] : [])
  if (starts.length < 3) return null
  const every = Math.ceil(starts.length / most)
  return starts.filter((_, i) => i % every === 0)
}

/** The range every lane shares: from a round step below the lowest value to *top* (or the highest value). */
export function laneDomain(lanes: readonly Lane[], top?: number): [number, number] {
  const values = lanes.flatMap(lane => lane.values.filter((value): value is number => value != null))
  if (!values.length) return [0, top ?? 1]
  const high = top ?? Math.max(...values), low = Math.min(...values)
  const span = Math.max(high - low, Math.abs(high) * 0.02, 1e-9)
  const step = 10 ** Math.floor(Math.log10(span)) * (span / 10 ** Math.floor(Math.log10(span)) > 5 ? 2 : 1)
  return [Math.max(0, Math.floor((low - span * 0.1) / step) * step), high]
}

export function Lanes(props: {
  label: string; description: string; lanes: readonly Lane[]; xs: readonly number[]
  domain: readonly [number, number]; domainText: string
  /** The name of a bucket on the time axis; *day* when the axis names one bucket per day. */
  tick: (x: number, day: boolean) => string
  tooltip?: (index: Accessor<number>) => JSX.Element; onHover?: (index: number) => void
}) {
  const caption = createUniqueId()
  const [hit, setHit] = createSignal<{ index: number; x: number; y: number } | null>(null)
  const index = createMemo(() => hit()?.index ?? null)
  let tip: HTMLDivElement | undefined
  createEffect(() => Boolean(props.tooltip && hit()), open => {
    if (!tip?.showPopover) return
    if (open && !tip.matches(':popover-open')) tip.showPopover()
    else if (!open && tip.matches(':popover-open')) tip.hidePopover()
  })
  const place = (at: { x: number; y: number }): JSX.CSSProperties => ({
    ...(at.x > innerWidth / 2 ? { right: `${innerWidth - at.x + TIP_GAP}px` } : { left: `${at.x + TIP_GAP}px` }),
    ...(at.y > innerHeight / 2 ? { bottom: `${innerHeight - at.y + TIP_GAP}px` } : { top: `${at.y + TIP_GAP}px` }),
  })
  const count = () => props.xs.length
  const move = (event: PointerEvent) => {
    const box = (event.currentTarget as HTMLElement).getBoundingClientRect()
    const index = Math.min(count() - 1, Math.max(0, Math.floor((event.clientX - box.left) / box.width * count())))
    if (hit()?.index !== index) props.onHover?.(index)
    setHit({ index, x: event.clientX, y: event.clientY })
  }
  const share = (i: number) => `${i / Math.max(count(), 1) * 100}%`
  const [plots, setPlots] = createSignal<HTMLDivElement>()
  const [plotWidth, setPlotWidth] = createSignal(0)
  createEffect(plots, host => {
    if (!host || typeof ResizeObserver !== 'function') return
    const observer = new ResizeObserver(([entry]) => setPlotWidth(Math.round(entry.contentRect.width)))
    observer.observe(host)
    return () => observer.disconnect()
  })
  const ticks = createMemo(() => {
    const most = ticksFitting(plotWidth())
    const days = dayTicks(props.xs, most)
    return { days: days != null, at: days ?? tickIndices(count(), most) }
  })
  return <figure class={styles.figure} aria-labelledby={caption}>
    <figcaption class={styles.caption} id={caption}><span class={styles.srOnly}>{props.label} — </span>{props.description}</figcaption>
    <div class={styles.lanes} style={{ '--lanes': props.lanes.length }}>
      <ul class={styles.names} aria-label="Chart series">
        <For each={props.lanes}>{(lane, i) => <li data-lane={lane.label}>
          <span class={styles.mark} aria-hidden="true" style={{ background: `var(${seriesToken(lane.colour, i())})` }} />
          <span class={styles.name} title={lane.label}>{lane.label}</span>
          <Show when={lane.reading}><strong class={styles.reading}>{lane.reading}</strong></Show>
        </li>}</For>
      </ul>
      <div ref={setPlots} class={styles.plots} aria-hidden="true" onPointerMove={move} onPointerLeave={() => setHit(null)}>
        <For each={props.lanes}>{(lane, i) => {
          const path = () => lanePath(lane.values, props.domain[0], props.domain[1])
          const stroke = () => `var(${seriesToken(lane.colour, i())})`
          return <svg class={styles.lane} viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none">
            <line class={styles.rule} x1="0" x2={W} y1={H} y2={H} vector-effect="non-scaling-stroke" />
            <line class={styles.rule} x1="0" x2={W} y1="0" y2="0" vector-effect="non-scaling-stroke" />
            <path d={path().line} fill="none" stroke={stroke()} class={styles.line} vector-effect="non-scaling-stroke" />
            <path d={path().dots} fill="none" stroke={stroke()} class={styles.dot} vector-effect="non-scaling-stroke" />
          </svg>
        }}</For>
        <Show when={hit()}>{at => <div class={styles.bucket} style={{ left: share(at().index), width: share(1) }} />}</Show>
        <div class={styles.ticks}>
          <For each={ticks().at}>{i =>
            <span style={{ left: share(i + 0.5) }}>{props.tick(props.xs[i], ticks().days)}</span>}</For>
        </div>
      </div>
    </div>
    <p class={styles.caption}>{props.domainText}</p>
    <Show when={props.tooltip}>
      <div ref={tip} popover="manual" class={styles.tip} style={hit() ? place(hit()!) : undefined} data-chart-tip>
        <Show when={index() != null}><>{props.tooltip!(() => index()!)}</></Show>
      </div>
    </Show>
  </figure>
}
