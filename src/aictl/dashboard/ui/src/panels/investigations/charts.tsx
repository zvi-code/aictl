import type { JSX } from '@solidjs/web'
import { createMemo, createSignal, For, onCleanup, Show } from 'solid-js'
import { fmtNum, stampSec } from '../../design/format'
import { useCards, type Card } from './HoverCard'
import styles from './charts.module.css'

/** A mark of a chart: a button that shows its card on hover and focus and runs the card's link on a click. */
export function Mark(props: { card: () => Card; class: string; style?: JSX.CSSProperties; label: string; selected?: boolean; children?: JSX.Element }) {
  const cards = useCards()
  const show = (event: Event) => cards?.show(props.card(), event.currentTarget as HTMLElement)
  return <button type="button" class={props.class} style={props.style} aria-label={props.label} aria-pressed={props.selected ? 'true' : undefined}
    data-mark onPointerEnter={show} onFocus={show} onPointerLeave={() => cards?.hide()} onBlur={() => cards?.hide()}
    onClick={() => props.card().open?.run()}>{props.children}</button>
}

export type Lane<T> = {
  id: string; label: string; tone: 'cost' | 'calls' | 'commits' | 'writes' | 'context' | 'duration'
  value: (row: T) => number; format: (value: number) => string
  /** The exact value, for the card; what the figure counts. */
  exact?: (value: number) => string; definition?: string
  /** A part of the bar drawn in the failure colour, from its foot: the failed calls of the calls. */
  part?: (row: T) => number
}

/** Small multiples on one x axis: one column per row (a turn), one lane per figure, each lane scaled to its own
 * largest value. The chosen column is marked across every lane; a click on any bar chooses its column. */
export function ColumnStrip<T>(props: {
  rows: readonly T[]; lanes: readonly Lane<T>[]; key: (row: T) => number; selected?: number
  card: (row: T, lane: Lane<T>) => () => Card; axis: (row: T) => string
}) {
  const tops = createMemo(() => Object.fromEntries(props.lanes.map(lane => [lane.id, Math.max(0, ...props.rows.map(lane.value))])))
  const every = () => Math.max(1, Math.ceil(props.rows.length / 14))
  return <div class={styles.strip} role="group" aria-label="Turn by turn">
    <For each={props.lanes}>{lane => <div class={styles.stripLane}>
      <div class={styles.laneLabel}><b>{lane.label}</b><span>max {lane.format(tops()[lane.id])}</span></div>
      <div class={styles.columns} style={{ 'grid-template-columns': `repeat(${props.rows.length}, minmax(0, 1fr))` }}>
        <For each={props.rows}>{row => {
          const value = () => lane.value(row), top = () => tops()[lane.id] || 1
          const part = () => lane.part?.(row) ?? 0
          return <Mark class={styles.column} card={props.card(row, lane)} selected={props.key(row) === props.selected}
            label={`${lane.label} of turn ${props.key(row)}: ${lane.format(value())}`}>
            <span class={styles[`fill_${lane.tone}`]} style={{ 'block-size': `${100 * value() / top()}%` }}>
              <Show when={part() > 0}><span class={styles.failedPart} style={{ 'block-size': `${100 * part() / Math.max(1, value())}%` }} /></Show>
            </span>
          </Mark>
        }}</For>
      </div>
    </div>}</For>
    <div class={styles.stripLane}><span class={styles.laneLabel} />
      <div class={styles.columns} style={{ 'grid-template-columns': `repeat(${props.rows.length}, minmax(0, 1fr))` }} aria-hidden="true">
        <For each={props.rows}>{(row, index) => <span class={styles.axisCell}>{index() % every() === 0 ? props.axis(row) : ''}</span>}</For>
      </div>
    </div>
  </div>
}

/** Bars from the left, one per row, its length the row's share of the largest; text in the text colour beside it. */
export function HBars<T>(props: { rows: readonly T[]; value: (row: T) => number; label: (row: T) => string; note?: (row: T) => string
  tone: 'failed' | 'reads' | 'calls'; card: (row: T) => () => Card }) {
  const top = () => Math.max(1, ...props.rows.map(props.value))
  return <ol class={styles.hbars}>
    <For each={props.rows}>{row => <li>
      <Mark class={styles.hbarRow} card={props.card(row)} label={`${props.label(row)}: ${fmtNum(props.value(row))}`}>
        <span class={styles.hbarName} title={props.label(row)}>{props.label(row)}</span>
        <span class={styles.hbarTrack}><span class={styles[`hbar_${props.tone}`]} style={{ 'inline-size': `${100 * props.value(row) / top()}%` }} /></span>
        <span class={styles.hbarValue}>{fmtNum(props.value(row))}</span>
        <Show when={props.note?.(row)}>{note => <span class={styles.hbarNote}>{note()}</span>}</Show>
      </Mark>
    </li>}</For>
  </ol>
}

type Box = { x: number; y: number; w: number; h: number }
/** Squarified treemap layout (Bruls, Huizing, van Wijk): areas in proportion to the values, rows laid along the
 * shorter side so tiles stay near square. Values must be positive; the result keeps the input order. */
export function squarify(values: readonly number[], box: Box): Box[] {
  const total = values.reduce((sum, value) => sum + value, 0)
  const out: Box[] = new Array(values.length)
  if (!total) return values.map(() => ({ x: box.x, y: box.y, w: 0, h: 0 }))
  const order = values.map((value, index) => ({ value: value * box.w * box.h / total, index })).sort((a, b) => b.value - a.value)
  let rest = { ...box }
  let row: typeof order = []
  const worst = (items: typeof order, side: number) => {
    const sum = items.reduce((acc, item) => acc + item.value, 0)
    const max = Math.max(...items.map(item => item.value)), min = Math.min(...items.map(item => item.value))
    return Math.max(side * side * max / (sum * sum), sum * sum / (side * side * min))
  }
  const place = (items: typeof order) => {
    const sum = items.reduce((acc, item) => acc + item.value, 0)
    if (rest.w >= rest.h) {
      const width = sum / rest.h
      let y = rest.y
      for (const item of items) { const h = item.value / width; out[item.index] = { x: rest.x, y, w: width, h }; y += h }
      rest = { x: rest.x + width, y: rest.y, w: rest.w - width, h: rest.h }
    } else {
      const height = sum / rest.w
      let x = rest.x
      for (const item of items) { const w = item.value / height; out[item.index] = { x, y: rest.y, w, h: height }; x += w }
      rest = { x: rest.x, y: rest.y + height, w: rest.w, h: rest.h - height }
    }
  }
  for (const item of order) {
    const side = Math.min(rest.w, rest.h)
    if (!row.length || worst([...row, item], side) <= worst(row, side)) row.push(item)
    else { place(row); row = [item] }
  }
  if (row.length) place(row)
  return out
}

/** Tiles whose areas are the values; each tile's colour is its group, named with its count in the legend. */
export function Treemap<T>(props: { rows: readonly T[]; value: (row: T) => number; label: (row: T) => string; group: (row: T) => string
  groups: readonly { id: string; label: string }[]; card: (row: T) => () => Card; part?: (row: T) => number }) {
  const boxes = createMemo(() => squarify(props.rows.map(props.value), { x: 0, y: 0, w: 100, h: 100 }))
  const totals = createMemo(() => {
    const out = new Map<string, number>(), group = props.group, value = props.value
    for (const row of props.rows) out.set(group(row), (out.get(group(row)) ?? 0) + value(row))
    return out
  })
  return <>
    <div class={styles.treemap} role="group" aria-label="Calls by key">
      <For each={props.rows}>{(row, index) => {
        const box = () => boxes()[index()]
        const share = () => (props.part?.(row) ?? 0) / Math.max(1, props.value(row))
        return <Mark class={styles[`tile_${props.group(row)}`] ?? styles.tile_other} card={props.card(row)} label={`${props.label(row)}: ${fmtNum(props.value(row))}`}
          style={{ left: `${box().x}%`, top: `${box().y}%`, width: `${box().w}%`, height: `${box().h}%` }}>
          <Show when={box().w > 7 && box().h > 7}><span class={styles.tileText}>{props.label(row)}<br />{fmtNum(props.value(row))}</span></Show>
          <Show when={share() > 0}><span class={styles.tileFailed} style={{ 'inline-size': `${Math.max(2, 100 * share())}%` }} /></Show>
        </Mark>
      }}</For>
    </div>
    <p class={styles.legend}><For each={props.groups}>{group => {
      const count = () => totals().get(group.id) ?? 0
      return <Show when={count()}><span><i class={styles[`swatch_${group.id}`]} />{group.label} {fmtNum(count())}</span></Show>
    }}</For><span><i class={styles.swatch_failed} />share of the key's calls that failed, along its foot</span></p>
  </>
}

// The parts of the time axis the events of a row are counted in: events closer than one part share a mark.
const TICK_BINS = 120

/** Rows of marks on one time axis: each row a thing (a file), each mark the events of it (its edits) in one part of
 * the axis, taller for more weight. Events closer than a part share a mark, so every mark can be hovered. */
export function TickRows<T, E>(props: { name: string; rows: readonly T[]; events: (row: T) => readonly E[]; at: (event: E) => number; label: (row: T) => string
  weight: (event: E) => number; card: (row: T, events: readonly E[]) => () => Card; rowCard: (row: T) => () => Card }) {
  const times = createMemo(() => props.rows.flatMap(row => props.events(row).map(props.at)))
  const from = () => Math.min(...times()), to = () => Math.max(...times())
  const binOf = (ts: number) => Math.min(TICK_BINS - 1, Math.floor(TICK_BINS * (ts - from()) / Math.max(1, to() - from())))
  const binned = createMemo(() => {
    const weight = props.weight, at = props.at, eventsOf = props.events
    return props.rows.map(row => {
      const bins = new Map<number, E[]>()
      for (const event of eventsOf(row)) { const bin = binOf(at(event)); bins.set(bin, [...(bins.get(bin) ?? []), event]) }
      return [...bins].map(([bin, events]) => ({ bin, events, weight: events.reduce((sum, event) => sum + weight(event), 0) }))
    })
  })
  const top = createMemo(() => Math.max(1, ...binned().flat().map(bin => bin.weight)))
  return <Show when={times().length}>
    <div class={styles.ticks} role="group" aria-label={props.name}>
      <For each={props.rows}>{(row, index) => <div class={styles.tickRow}>
        <Mark class={styles.tickName} card={props.rowCard(row)} label={props.label(row)}>{props.label(row)}</Mark>
        <div class={styles.tickTrack}>
          <For each={binned()[index()]}>{bin => <Mark class={styles.tick} card={props.card(row, bin.events)}
            label={`${props.label(row)}: ${fmtNum(bin.events.length)} at ${stampSec(props.at(bin.events[0]))}`}
            style={{ left: `${100 * bin.bin / TICK_BINS}%`, width: `${100 / TICK_BINS}%`, height: `${25 + 75 * Math.sqrt(bin.weight / top())}%` }} />}</For>
        </div>
      </div>}</For>
      <div class={styles.tickRow}><span /><div class={styles.axis}><span>{stampSec(from()).slice(0, -3)}</span><span>{stampSec((from() + to()) / 2).slice(0, -3)}</span>
        <span>{stampSec(to()).slice(0, -3)}</span></div></div>
    </div>
  </Show>
}

/** Dots on two log axes, each dot a thing (a subagent); its area the third figure, its colour its group. */
export function Scatter<T>(props: { rows: readonly T[]; x: (row: T) => number | undefined; y: (row: T) => number | undefined; size: (row: T) => number
  group: (row: T) => number; groups: readonly string[]; xLabel: string; yLabel: string; xFormat: (value: number) => string; yFormat: (value: number) => string
  card: (row: T) => () => Card; label: (row: T) => string }) {
  const placed = createMemo(() => props.rows.filter(row => (props.x(row) ?? 0) > 0 && (props.y(row) ?? 0) > 0))
  const range = (values: number[]) => ({ lo: Math.log10(Math.min(...values)), hi: Math.log10(Math.max(...values)) })
  const xs = createMemo(() => range(placed().map(row => props.x(row)!))), ys = createMemo(() => range(placed().map(row => props.y(row)!)))
  const pos = (value: number, scale: { lo: number; hi: number }) => 100 * (Math.log10(value) - scale.lo) / Math.max(0.0001, scale.hi - scale.lo)
  const top = createMemo(() => Math.max(1, ...placed().map(props.size)))
  const counts = createMemo(() => {
    const out: number[] = [], group = props.group
    for (const row of placed()) out[group(row)] = (out[group(row)] ?? 0) + 1
    return out
  })
  const ticks = (scale: { lo: number; hi: number }) => [0, 0.5, 1].map(part => 10 ** (scale.lo + part * (scale.hi - scale.lo)))
  return <Show when={placed().length}>
    <div class={styles.scatterWrap}>
      <span class={styles.yLabel}>{props.yLabel}</span>
      <div class={styles.scatter} role="group" aria-label={`${props.yLabel} by ${props.xLabel}`}>
        <For each={ticks(ys())}>{tick => <span class={styles.yTick} style={{ bottom: `${pos(tick, ys())}%` }}>{props.yFormat(tick)}</span>}</For>
        <For each={placed()}>{row => {
          const size = () => 6 + 18 * Math.sqrt(props.size(row) / top())
          return <Mark class={styles[`dot_${props.group(row) % 6}`]} card={props.card(row)} label={props.label(row)}
            style={{ left: `${pos(props.x(row)!, xs())}%`, bottom: `${pos(props.y(row)!, ys())}%`, width: `${size()}px`, height: `${size()}px` }} />
        }}</For>
      </div>
      <div class={styles.axis}><For each={ticks(xs())}>{tick => <span>{props.xFormat(tick)}</span>}</For></div>
      <span class={styles.xLabel}>{props.xLabel} (log scale) · {props.yLabel} (log scale)</span>
    </div>
    <p class={styles.legend}><For each={props.groups}>{(group, index) => <Show when={counts()[index()]}>
      <span><i class={styles[`swatch_dot_${index() % 6}`]} />{group} {fmtNum(counts()[index()])}</span></Show>}</For><span>dot area: requests</span></p>
  </Show>
}

/** Points in time on one line: each a marker with its name, alternating above and below so close names do not
 * cover each other. */
// The width of one character of a mark's name, in pixels, for laying the names out apart.
const CHAR_PX = 6.5
const MARK_GAP_PX = 12

/** Where each name of a time mark goes so that no two names overlap: a level (0 and 2 above the line, 1 and 3 below,
 * the higher ones further out) and an anchor (a name at the start or end of the line grows inward, not off the edge).
 * The marks are taken in time order; a name takes the first level whose last name ends before it starts. */
export function layoutMarks(shares: readonly number[], labels: readonly string[], widthPx: number) {
  const width = Math.max(200, widthPx)
  const placed = shares.map((share, index) => {
    const px = share / 100 * width, size = labels[index].length * CHAR_PX
    const anchor = px < size / 2 ? 'start' as const : px > width - size / 2 ? 'end' as const : 'middle' as const
    const left = anchor === 'start' ? px : anchor === 'end' ? px - size : px - size / 2
    return { index, left, right: left + size, anchor, level: 0 }
  })
  const ends: number[] = []
  for (const mark of [...placed].sort((a, b) => a.left - b.left)) {
    let level = ends.findIndex(end => end + MARK_GAP_PX <= mark.left)
    if (level < 0) level = ends.length
    ends[level] = mark.right
    mark.level = level
  }
  return placed.map(({ level, anchor }) => ({ level, anchor }))
}

export function TimeMarks<T>(props: { rows: readonly T[]; at: (row: T) => number; label: (row: T) => string; card: (row: T) => () => Card }) {
  const from = () => Math.min(...props.rows.map(props.at)), to = () => Math.max(...props.rows.map(props.at))
  const share = (ts: number) => 100 * (ts - from()) / Math.max(1, to() - from())
  const [width, setWidth] = createSignal(1000)
  let box: HTMLDivElement | undefined
  const resized = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(() => setWidth(box?.clientWidth || 1000))
  onCleanup(() => resized?.disconnect())
  const measure = (element: HTMLDivElement) => { box = element; resized?.observe(element) }
  const layout = createMemo(() => layoutMarks(props.rows.map(row => share(props.at(row))), props.rows.map(props.label), width()))
  const levels = () => Math.max(1, ...layout().map(place => place.level + 1))
  return <Show when={props.rows.length}>
    <div ref={measure} class={styles.marks} role="group" aria-label="Session milestones"
      style={{ 'block-size': `${2 + 2 * Math.ceil(levels() / 2) * 1.1}rem` }}>
      <span class={styles.marksLine} aria-hidden="true" />
      <For each={props.rows}>{(row, index) => {
        const place = () => layout()[index()] ?? { level: 0, anchor: 'middle' as const }
        return <Mark class={place().level % 2 ? styles.markBelow : styles.markAbove} card={props.card(row)}
          label={`${props.label(row)}: ${stampSec(props.at(row))}`} style={{ left: `${share(props.at(row))}%` }}>
          <span class={styles.markText} data-anchor={place().anchor}
            style={{ [place().level % 2 ? 'inset-block-start' : 'inset-block-end']: `${14 + 17 * Math.floor(place().level / 2)}px` }}>{props.label(row)}</span></Mark>
      }}</For>
    </div>
    <div class={styles.axis}><span>{stampSec(from())}</span><span>{stampSec(to())}</span></div>
  </Show>
}
