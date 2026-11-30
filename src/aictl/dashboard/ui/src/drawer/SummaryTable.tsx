import { For, Show } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { NA } from '../design/format'
import { missingField } from '../ui/tableModel'
import styles from './summary.module.css'

/**
 * A column of a summary table. `cell` draws the value, a bar or a strip of dots; it returns undefined for a value the
 * source does not report, which shows the short missing marker with its reason on hover, as in the shared table.
 */
export type SummaryColumn<T> = {
  id: string
  label: string
  numeric?: boolean
  cell: (row: T) => JSX.Element | undefined
  title?: (row: T) => string | undefined
}

/** A short table of groups, one row each: the first column names the group and chooses it. */
export function SummaryTable<T>(props: {
  label: string; rows: readonly T[]; key: (row: T) => string; columns: readonly SummaryColumn<T>[]
  selected?: string; onSelect: (key: string) => void
}) {
  const chosen = (row: T) => props.selected === props.key(row)
  return <div class={styles.wrap} tabindex={0} role="region" aria-label={props.label}>
    <table class={styles.table}>
      <thead><tr>
        <For each={props.columns}>{column => <th scope="col" data-numeric={column.numeric ? '' : undefined}>{column.label}</th>}</For>
      </tr></thead>
      <tbody><For each={props.rows} keyed={row => props.key(row)}>{row => <tr aria-current={chosen(row()) ? 'true' : undefined}>
        <For each={props.columns}>{(column, index) => {
          const value = () => column.cell(row())
          return <td data-col={column.id} data-numeric={column.numeric ? '' : undefined} title={column.title?.(row())}>
            <Show when={index() === 0} fallback={<Show when={value() != null} fallback={<>
              <span class={styles.missing} data-missing title={missingField} aria-hidden="true">{NA}</span><span class={styles.visuallyHidden}>{missingField}</span>
            </>}>{value()}</Show>}>
              <button type="button" class={styles.name} aria-pressed={chosen(row()) ? 'true' : 'false'} onClick={() => props.onSelect(props.key(row()))}>{value()}</button>
            </Show>
          </td>
        }}</For>
      </tr>}</For></tbody>
    </table>
  </div>
}
