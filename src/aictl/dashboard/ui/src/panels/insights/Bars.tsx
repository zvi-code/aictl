import { For, Show } from 'solid-js'
import { Tooltip } from '../../ui/Tooltip'
import { Name, type Open } from './charts/Open'
import styles from './Bars.module.css'
import { Legend } from './Legend'
import { OTHER } from './repoSplit'
import { toneFill, type LegendItem, type Tone, type ToneIndex } from './tones'

export type { LegendItem } from './tones'

/**
 * One segment of a bar: its value sets its length, its text is written on it where it fits, its hover holds the figures
 * behind it. `tone`: what the segment is (tones.ts). `repo`: the segment is one repository's part (repoSplit.ts),
 * coloured by its colour index instead of `tone`. `light`: drawn lighter than its colour (the second part of a bar whose
 * parts share one colour, such as a repository's working and waiting time).
 */
export type BarPart = {
  key: string; label: string; value: number | null; text: string; hover: string; tone: Tone | ToneIndex; repo?: number; light?: boolean
}
/** One bar: a label, the segments (one for a plain bar), and the value written beside it. */
export type BarRow = { key: string; label: string; title?: string; sub?: string; parts: BarPart[]; total: string
  /** What the row's name opens when clicked (a detail, a session, a filter of the page). */
  open?: Open }

/** A repository's colour (repoSplit.repoColour): 0-7 the repository colours, OTHER the neutral "other" colour. */
export const repoClass = (colour: number) => colour === OTHER ? styles.rOther : styles[`r${colour}`]
/** A segment narrower than this share of the lane shows its value on hover only. */
export const LABELLED = 0.12
/** The share of the lane one written character takes at the least (a lane of about 40 characters). */
const CHARACTER = 0.025

/**
 * The text written on a segment that takes `share` of the lane: the whole text, or none when the segment is narrower
 * than LABELLED or than its text. A label is never cut: a text that does not fit is left to the hover (the stylesheet
 * also moves a text wider than its segment out of view rather than cutting it).
 */
export const segmentLabel = (share: number, text: string) =>
  share >= LABELLED && share >= text.length * CHARACTER ? text : ''

// A part's drawn length is its share of this sum, in percent: raw values that sum to less than 1 (a share, a
// per-request figure) would leave part of the bar empty, because flex items grow only by the sum of their factors.
const amount = (row: BarRow) => row.parts.reduce((sum, part) => sum + Math.max(0, part.value ?? 0), 0)

/** The fill of a part: its repository's colour class, or its tone. */
export const partFill = (part: BarPart) => part.repo == null ? { background: toneFill(part.tone) } : undefined
export const partClass = (part: BarPart) => part.repo == null ? '' : repoClass(part.repo)

/**
 * Labelled horizontal bars. `shared`: every bar on one linear scale from 0 to the largest row (the axis line says so);
 * `whole`: every bar is its row's whole, so its segments are the parts of 100%. The columns of name, lane and value are
 * set once on the list, so every lane starts and ends at the same place whatever the rows' texts.
 */
export function Bars(props: {
  name: string; title: string; axis: string; rows: BarRow[]; legend?: LegendItem[]; scale?: 'shared' | 'whole'
}) {
  const largest = () => Math.max(0, ...props.rows.map(amount))
  const length = (row: BarRow) => props.scale === 'whole' ? (amount(row) > 0 ? 100 : 0)
    : largest() > 0 ? amount(row) / largest() * 100 : 0
  // No row to draw (every group below the card's minimum, or none in the period): no empty chart.
  return <Show when={props.rows.length}><figure class={styles.figure} data-chart={props.name}>
    <figcaption class={styles.caption}>
      <span class={styles.title}>{props.title}</span>
      <span class={styles.axis} data-axis>{props.axis}</span>
    </figcaption>
    <Legend label={`${props.title}: legend`} items={props.legend} />
    <ol class={styles.rows} aria-label={props.title}>
      <For each={props.rows}>{row => <li class={styles.row} data-row={row.key}>
        <span class={styles.name}><Name text={row.label} open={row.open} title={row.title} /><Show when={row.sub}><small>{row.sub}</small></Show></span>
        <span class={styles.lane} data-lane>
          <span class={styles.stack} role="group" aria-label={`${row.label}: ${row.total}`} style={{ 'inline-size': `${length(row).toFixed(2)}%` }}>
            <For each={row.parts.filter(part => (part.value ?? 0) > 0)}>{part => <span
              class={`${styles.part} ${part.repo == null ? '' : `${styles.repoPart} ${repoClass(part.repo)}`}${part.light ? ` ${styles.light}` : ''}`}
              style={{ 'flex-grow': String(+((part.value ?? 0) / amount(row) * 100).toFixed(4)), ...partFill(part) }} data-part={part.key}
              data-tone={part.repo == null ? part.tone : undefined} data-repo={part.repo == null ? undefined : String(part.repo)}>
              <Tooltip class={styles.partButton} label={`${row.label}, ${part.label}: ${part.text}`} text={part.hover}
                onClick={() => undefined}><span class={styles.partText} data-part-text>
                  <span>{segmentLabel((part.value ?? 0) / Math.max(amount(row), 1e-12) * length(row) / 100, part.text)}</span>
                </span></Tooltip>
            </span>}</For>
          </span>
        </span>
        <span class={styles.total} data-total>{row.total}</span>
      </li>}</For>
    </ol>
  </figure></Show>
}
