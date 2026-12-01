import { For, Show } from 'solid-js'
import { Tooltip } from '../../ui/Tooltip'
import { barTop, placeParts, tickAt, type BarLegend, type BarRow } from './flowBarModel'
import { Name } from './charts/Open'
import { Legend } from './Legend'
import styles from './FlowsBars.module.css'
import { repoClass } from './Bars'
import { toneFill } from './tones'

/**
 * A titled chart of horizontal bars on one linear scale: the name and its counts on the left, the bar, and the value
 * written beside it. The columns are set once on the list, so every lane spans the same width whatever the texts. Every
 * bar part and tick is a button with the shared tooltip (hover or keyboard focus), its hit target larger than the mark.
 */
export function BarChart(props: { title: string; axis: string; rows: readonly BarRow[]; legend?: BarLegend; data: string; empty?: string
  /** A fixed top of the scale (1 for shares); else the largest row. */
  top?: number
}) {
  const top = () => props.top ?? barTop(props.rows)
  return <figure class={styles.figure} data-chart={props.data}>
    <figcaption class={styles.title}>{props.title}</figcaption>
    <Show when={props.rows.length} fallback={<p class={styles.empty}>{props.empty ?? 'Nothing to draw in this period.'}</p>}>
      <Legend label={`${props.title}: legend`} items={props.legend} />
      <ol class={styles.rows} aria-label={props.title}>
        <For each={props.rows}>{row => <li class={styles.row} data-row={row.key}>
          <span class={styles.name}><Name text={row.name} open={row.open} title={row.hover} /><Show when={row.sub}>{sub => <small>{sub()}</small>}</Show></span>
          <span class={styles.track} role="group" aria-label={`${row.name}: ${row.text}`} data-track>
            <For each={placeParts(row, top())}>{part => <span class={`${styles.part} ${part.repo == null ? '' : `${styles.repo} ${repoClass(part.repo)}`}`}
              style={{ 'inset-inline-start': `${part.x.toFixed(3)}%`, 'inline-size': `${part.width.toFixed(3)}%`,
                ...(part.repo == null ? { background: toneFill(part.tone) } : {}) }}
              data-part={part.key ?? part.tone} data-tone={part.repo == null ? part.tone : undefined}
              data-repo={part.repo == null ? undefined : String(part.repo)}>
              <Tooltip class={styles.hit} label={`${row.name}${part.label ? `, ${part.label}` : ''}: ${part.hover}`} text={part.hover}
                onClick={() => undefined}><span /></Tooltip>
            </span>}</For>
            <Show when={row.tick}>{tick => <span class={styles.tick} style={{ 'inset-inline-start': `${(tickAt(row, top()) ?? 0).toFixed(3)}%` }} data-tick>
              <Tooltip class={styles.hit} label={`${row.name}: ${tick().hover}`} text={tick().hover} onClick={() => undefined}><span /></Tooltip>
            </span>}</Show>
          </span>
          <span class={styles.value} data-value>{row.text}</span>
        </li>}</For>
      </ol>
      <p class={styles.axis}>{props.axis}</p>
    </Show>
  </figure>
}
