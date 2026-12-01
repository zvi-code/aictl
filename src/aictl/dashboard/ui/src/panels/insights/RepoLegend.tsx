import { For, Show } from 'solid-js'
import { repoClass } from './Bars'
import { Name, useOpens } from './charts/Open'
import styles from './Bars.module.css'
import { repoLegend, type RepoLegendItem, type RepoSplit } from './repoSplit'

/**
 * The colours of the repositories on a card, placed once above its charts: each of the repositories with the highest
 * list-price cost in the period that has a colour, in rank order, its cost written after its name and its cost,
 * requests and sessions in its hover; then "Other repositories" (`other`: a bar of the card has an "other" segment).
 * The same repository has the same colour on every card of the screen. A repository's name narrows the whole page to it.
 * `items`: a chart's own legend (its figures are the chart's), drawn the same way.
 */
export function RepoLegend(props: { split?: RepoSplit; other?: boolean; items?: readonly RepoLegendItem[] }) {
  const items = () => props.items ?? repoLegend(props.split ?? {}, props.other)
  const open = useOpens()
  return <Show when={items().length}>
    <ul class={styles.legend} aria-label="Repositories: colours of the bar segments" data-repo-legend>
      <For each={items()}>{item => <li title={item.title} data-repo={item.key}>
        <span class={`${styles.swatch} ${repoClass(item.colour)}`} /><span data-legend-name><Name text={item.label} open={open?.repo(item.key)} title={item.title} /></span>
        <Show when={item.value}>{value => <span class={styles.legendValue} data-legend-value>{value()}</span>}</Show>
      </li>}</For>
    </ul>
  </Show>
}
