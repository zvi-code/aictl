import { createMemo, For } from 'solid-js'
import { NA, sparkPath, stamp } from '../design/format'
import styles from './Spark.module.css'

const W = 60, H = 18

/** A small trend line. Each point has a hover of its own (`points`), so the line can be read value by value. */
export function Spark(props: { values: readonly (number | null | undefined)[]; points?: readonly string[]; class?: string }) {
  const path = createMemo(() => sparkPath(props.values, W, H))
  const width = () => W / Math.max(1, props.values.length)
  return <svg class={props.class ? `${styles.spark} ${props.class}` : styles.spark} viewBox={`0 0 ${W} ${H}`}
    preserveAspectRatio="none" aria-hidden="true" data-spark>
    <path d={path() || undefined} stroke="currentColor" fill="none" vector-effect="non-scaling-stroke" />
    <For each={props.points ?? []}>{(text, i) =>
      <rect class={styles.point} x={i() * width()} y={0} width={width()} height={H} data-point={i()}><title>{text}</title></rect>}</For>
  </svg>
}

/**
 * The hover text of each point of a trend that splits *range* into equal parts, one per value:
 * "Nov 30 14:00 – 16:00: 1,234". A value the source did not report reads n/a.
 */
export function sparkPoints(values: readonly (number | null | undefined)[], range: { since?: number; until?: number } | undefined,
  format: (value: number) => string, label = '') {
  const n = values.length
  const since = range?.since, until = range?.until
  const timed = typeof since === 'number' && typeof until === 'number' && until > since && n > 0
  return values.map((value, i) => {
    const text = typeof value === 'number' && Number.isFinite(value) ? format(value) : NA
    const head = timed ? `${stamp(since! + (i * (until! - since!)) / n, true)} – ${stamp(since! + ((i + 1) * (until! - since!)) / n, true)}`
      : `Part ${i + 1} of ${n}`
    return `${head}: ${label ? `${text} ${label}` : text}`
  })
}
