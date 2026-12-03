import { createMemo, For, Show } from 'solid-js'
import { NA, stamp } from '../design/format'
import styles from './Spark.module.css'

const W = 100, H = 24

/** A small trend line. Each point has a hover of its own (`points`), so the line can be read value by value. */
export function Spark(props: { values: readonly (number | null | undefined)[]; points?: readonly string[]; class?: string }) {
  const drawing = createMemo(() => {
    const values = props.values, finite = values.filter((v): v is number => v != null && Number.isFinite(v))
    const min = Math.min(0, ...finite), span = Math.max(0, ...finite) - min || 1
    let line = '', area = '', run = '', start = '', end = '', lastX = ''
    const close = () => { if (run) { area += `${run}L${lastX} ${H}H${start}Z`; run = '' } }
    values.forEach((v, i) => {
      if (v == null || !Number.isFinite(v)) { close(); return }
      const x = (values.length === 1 ? W / 2 : i / (values.length - 1) * W).toFixed(2)
      end = `${x} ${(H - 2 - (v - min) / span * (H - 4)).toFixed(2)}`
      if (!run) start = x
      const point = `${run ? 'L' : 'M'}${end}`
      line += point; run += point; lastX = x
    })
    close()
    return { line, area, end }
  })
  const width = () => W / Math.max(1, props.values.length)
  return <svg class={props.class ? `${styles.spark} ${props.class}` : styles.spark} viewBox={`0 0 ${W} ${H}`}
    preserveAspectRatio="none" aria-hidden="true" data-spark>
    <path d={drawing().area || undefined} fill="currentColor" fill-opacity="0.14" />
    <path d={drawing().line || undefined} stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" fill="none" vector-effect="non-scaling-stroke" />
    <Show when={drawing().end}>{end => <path d={`M${end()}h.001`} stroke="currentColor" stroke-width="3.5"
      stroke-linecap="round" vector-effect="non-scaling-stroke" />}</Show>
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
