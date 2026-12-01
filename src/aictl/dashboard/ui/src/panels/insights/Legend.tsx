import { For, Show } from 'solid-js'
import styles from './Bars.module.css'
import { toneFill, type LegendItem, type Tone, type ToneIndex } from './tones'

/** A swatch of a tone (tones.ts), before a legend entry or a name. */
export function Swatch(props: { tone: Tone | ToneIndex }) {
  return <span class={styles.swatch} style={{ background: toneFill(props.tone) }} data-tone={props.tone} />
}

/**
 * The legend of a chart or a card: per entry its swatch, its name, and the figure it stands for in the card, written
 * after the name; the entry's hover holds the detail.
 */
export function Legend(props: { label: string; items: readonly LegendItem[] | undefined; data?: string }) {
  return <Show when={props.items?.length}>
    <ul class={styles.legend} aria-label={props.label} data-legend={props.data ?? ''}>
      <For each={props.items}>{item => <li title={item.hover} data-legend-item={item.label}>
        <Swatch tone={item.tone} /><span data-legend-name>{item.label}</span>
        <Show when={item.value}>{value => <span class={styles.legendValue} data-legend-value>{value()}</span>}</Show>
      </li>}</For>
    </ul>
  </Show>
}
