// A scatter of two measures over the same items: one dot per item, its name written beside it where it fits, both axes
// linear from 0 to the largest value with the end written at the axis. A hollow dot marks a value that is a floor. Every
// dot has a <title> with its name and exact figures, so a name left out for room is still on hover.
import { For, Show } from 'solid-js'
import type { Open } from './Open'
import styles from './Scatter.module.css'

export type ScatterAxis = { label: string; format: (value: number) => string }
export type ScatterPoint = { key: string; x: number; y: number; label: string; hover: string; hollow?: boolean; open?: Open }

const W = 520, H = 300, LEFT = 56, RIGHT = 24, TOP = 16, BOTTOM = 40
/** The room a written name takes: about this many units per character, this tall, this far from its dot. */
const CHAR = 6.6, LINE = 13, GAP = 9

/** Where a name is written: beside its dot to the right (`start`) or to the left (`end`). */
export type Placed = { key: string; x: number; y: number; anchor: 'start' | 'end' }
/**
 * The names written on the plot: the points taken from the highest and rightmost, each name to the right of its dot,
 * else to its left, where it stays inside the plot and meets no name already written and no other dot. A name that
 * fits nowhere is left out; its dot's hover holds it.
 */
export function placeLabels(points: readonly { key: string; label: string; cx: number; cy: number }[], left = LEFT, right = W - RIGHT): Placed[] {
  const boxes: { x0: number; x1: number; y0: number; y1: number }[] = []
  const placed: Placed[] = []
  const meets = (box: { x0: number; x1: number; y0: number; y1: number }) => boxes.some(other =>
    box.x0 < other.x1 && other.x0 < box.x1 && box.y0 < other.y1 && other.y0 < box.y1) ||
    points.some(point => point.cx + 5 > box.x0 && point.cx - 5 < box.x1 && point.cy + 5 > box.y0 && point.cy - 5 < box.y1)
  const order = [...points].sort((a, b) => a.cy - b.cy || b.cx - a.cx)
  for (const point of order) {
    const width = point.label.length * CHAR
    const y0 = point.cy - LINE / 2, y1 = point.cy + LINE / 2
    for (const anchor of ['start', 'end'] as const) {
      const x0 = anchor === 'start' ? point.cx + GAP : point.cx - GAP - width
      const box = { x0, x1: x0 + width, y0, y1 }
      if (box.x0 < left || box.x1 > right || meets(box)) continue
      boxes.push(box)
      placed.push({ key: point.key, x: anchor === 'start' ? point.cx + GAP : point.cx - GAP, y: point.cy + 4, anchor })
      break
    }
  }
  return placed
}

export function Scatter(props: { name: string; title: string; x: ScatterAxis; y: ScatterAxis; points: ScatterPoint[]; note?: string }) {
  const xTop = () => Math.max(0, ...props.points.map(point => point.x))
  const yTop = () => Math.max(0, ...props.points.map(point => point.y))
  const px = (value: number) => LEFT + (xTop() > 0 ? value / xTop() : 0) * (W - LEFT - RIGHT)
  const py = (value: number) => H - BOTTOM - (yTop() > 0 ? value / yTop() : 0) * (H - TOP - BOTTOM)
  const labels = () => placeLabels(props.points.map(point => ({ key: point.key, label: point.label, cx: px(point.x), cy: py(point.y) })))
  const label = (point: ScatterPoint) => labels().find(item => item.key === point.key)
  const activate = (open: Open | undefined) => (event: KeyboardEvent) => {
    if (open && (event.key === 'Enter' || event.key === ' ')) { event.preventDefault(); open.run() }
  }
  return <Show when={props.points.length}>
    <figure class={styles.figure} data-scatter={props.name}>
      <figcaption class={styles.title}>{props.title}</figcaption>
      <svg class={styles.chart} viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`${props.title}: ${props.points
        .map(point => `${point.label} ${props.x.format(point.x)}, ${props.y.format(point.y)}`).join('; ')}`}>
        <line class={styles.axis} x1={LEFT} x2={W - RIGHT} y1={H - BOTTOM} y2={H - BOTTOM} />
        <line class={styles.axis} x1={LEFT} x2={LEFT} y1={TOP} y2={H - BOTTOM} />
        <line class={styles.grid} x1={LEFT} x2={W - RIGHT} y1={TOP} y2={TOP} />
        <line class={styles.grid} x1={W - RIGHT} x2={W - RIGHT} y1={TOP} y2={H - BOTTOM} />
        <text class={styles.tick} x={LEFT} y={H - BOTTOM + 14} text-anchor="middle" data-tick="x0">{props.x.format(0)}</text>
        <text class={styles.tick} x={W - RIGHT} y={H - BOTTOM + 14} text-anchor="end" data-tick="x1">{props.x.format(xTop())}</text>
        <text class={styles.tick} x={LEFT - 6} y={H - BOTTOM} text-anchor="end" data-tick="y0">{props.y.format(0)}</text>
        <text class={styles.tick} x={LEFT - 6} y={TOP + 4} text-anchor="end" data-tick="y1">{props.y.format(yTop())}</text>
        <text class={styles.axisLabel} x={(LEFT + W - RIGHT) / 2} y={H - 6} text-anchor="middle">{props.x.label}</text>
        <text class={styles.axisLabel} x={12} y={(TOP + H - BOTTOM) / 2} text-anchor="middle"
          transform={`rotate(-90 12 ${(TOP + H - BOTTOM) / 2})`}>{props.y.label}</text>
        <For each={props.points}>{point => <g data-point={point.key}>
          {/* A dot whose name is not written opens what the name opens: the name is in its hover. */}
          <circle class={`${point.hollow ? styles.hollow : styles.dot}${!label(point) && point.open ? ` ${styles.open}` : ''}`}
            cx={px(point.x)} cy={py(point.y)} r={5} role={!label(point) && point.open ? 'button' : undefined}
            tabindex={!label(point) && point.open ? '0' : undefined} aria-label={!label(point) && point.open ? point.open.label : undefined}
            onClick={() => { if (!label(point)) point.open?.run() }} onKeyDown={event => { if (!label(point)) activate(point.open)(event) }}>
            <title>{label(point) ? point.hover : `${point.label}: ${point.hover}${point.open ? `\nClick: ${point.open.label}` : ''}`}</title></circle>
          <Show when={label(point)}>{place => <Show when={point.open} fallback={<text class={styles.name} x={place().x} y={place().y}
            text-anchor={place().anchor} data-label>{point.label}</text>}>{open =>
            <text class={`${styles.name} ${styles.open}`} x={place().x} y={place().y}
              text-anchor={place().anchor} role="button" tabindex="0" aria-label={open().label} data-open data-label
              onClick={() => open().run()} onKeyDown={activate(open())}>
              <title>{open().label}</title>{point.label}</text>}</Show>}</Show>
        </g>}</For>
      </svg>
      <Show when={props.note}><p class={styles.note}>{props.note}</p></Show>
    </figure>
  </Show>
}
