import { createSignal, For, Show } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { fmtBytes, fmtN, fmtNum, stamp } from '../design/format'
import type { Curve, Item, PromptGroup, Slice } from './contextView'
import css from './steer.module.css'

const share = (part: number, whole?: number | null) => whole ? `${Math.round(part / whole * 100)} %` : ''
const niceMax = (value: number) => {
  const step = 10 ** Math.floor(Math.log10(Math.max(1, value)))
  return Math.ceil(value / step) * step
}

const W = 1000, H = 230, LEFT = 58, RIGHT = 14, TOP = 18, BOTTOM = 26
/** At most this many hover targets along the curve; a target then covers several calls and names its highest. */
const HITS = 600

/**
 * The context sent by each model call: a line with its area, the window as a red dashed line when it is in reach,
 * the peak marked, and each sharp fall (a compaction) as a dashed drop with what it freed. Hover a call for its value.
 */
export function ContextCurve(props: { curve: Curve; window?: number | null }) {
  const n = () => props.curve.points.length
  const peak = () => props.curve.peak?.tokens ?? 0
  const windowShown = () => props.window != null && props.window <= peak() * 2.5
  const top = () => niceMax(Math.max(peak() * 1.08, windowShown() ? props.window! * 1.02 : 0))
  const x = (call: number) => LEFT + (n() > 1 ? (call - 1) / Math.max(1, props.curve.points.at(-1)!.call - 1) : .5) * (W - LEFT - RIGHT)
  const y = (tokens: number) => TOP + (1 - tokens / top()) * (H - TOP - BOTTOM)
  const line = () => props.curve.points.map((point, i) => `${i ? 'L' : 'M'}${x(point.call).toFixed(1)},${y(point.tokens).toFixed(1)}`).join('')
  const area = () => `${line()}L${x(props.curve.points.at(-1)!.call).toFixed(1)},${y(0)}L${x(props.curve.points[0].call).toFixed(1)},${y(0)}Z`
  const hits = () => {
    const points = props.curve.points, size = Math.max(1, Math.ceil(points.length / HITS))
    const out: { from: number; to: number; tokens: number }[] = []
    for (let i = 0; i < points.length; i += size) {
      const slice = points.slice(i, i + size)
      out.push({ from: slice[0].call, to: slice.at(-1)!.to, tokens: Math.max(...slice.map(point => point.tokens)) })
    }
    return out
  }
  const step = () => (W - LEFT - RIGHT) / Math.max(1, hits().length)
  const ticks = () => [0, top() / 2, top()]
  const callsText = (point: { call: number; to: number }) => point.to > point.call ? `calls ${fmtNum(point.call)}–${fmtNum(point.to)}` : `call ${fmtNum(point.call)}`
  return <Show when={n() > 1} fallback={<p class={css.note}>No model call of this agent reported its context size.</p>}>
    <svg class={css.curve} viewBox={`0 0 ${W} ${H}`} role="img" data-context-curve
      aria-label={`Context sent by ${fmtN(n())} model calls, peak ${fmtNum(peak())} tokens`}>
      <For each={ticks()}>{tick => <>
        <line class={css.grid} x1={LEFT} x2={W - RIGHT} y1={y(tick)} y2={y(tick)} />
        <text x={LEFT - 6} y={y(tick) + 4} text-anchor="end">{fmtN(tick)}</text>
      </>}</For>
      <path class={css.area} d={area()} />
      <path class={css.line} d={line()} />
      <Show when={windowShown()}>
        <line class={css.window} x1={LEFT} x2={W - RIGHT} y1={y(props.window!)} y2={y(props.window!)} />
        <text class={css.tag} x={W - RIGHT} y={y(props.window!) - 5} text-anchor="end">window {fmtNum(props.window!)}</text>
      </Show>
      <For each={props.curve.drops}>{drop => <>
        <line class={css.drop} x1={x(drop.call)} x2={x(drop.call)} y1={y(drop.before)} y2={y(drop.after)} />
        <text class={css.tag} x={x(drop.call) + 5} y={y((drop.before + drop.after) / 2)}>
          <title>{drop.freed != null ? `The compaction here freed ${fmtNum(drop.freed)} tokens, as the tool reported it`
            : `The context fell by ${fmtNum(drop.before - drop.after)} tokens between the requests drawn`}</title>
          −{fmtN(drop.freed ?? drop.before - drop.after)}</text>
      </>}</For>
      <Show when={props.curve.peak}>{point => <>
        <circle class={css.peak} cx={x(point().call)} cy={y(point().tokens)} r="5" />
        <text class={css.tag} x={x(point().call) + (x(point().call) > W * .7 ? -9 : 9)} y={y(point().tokens) - 7}
          text-anchor={x(point().call) > W * .7 ? 'end' : 'start'}>peak {fmtNum(point().tokens)} · {callsText(point())}</text>
      </>}</Show>
      <text x={LEFT} y={H - 6}>call 1</text>
      <text x={W - RIGHT} y={H - 6} text-anchor="end">call {fmtNum(props.curve.calls)}</text>
      <For each={hits()}>{(hit, index) => <rect class={css.hit} x={LEFT + index() * step()} y={TOP} width={step()} height={H - TOP - BOTTOM}>
        <title>{hit.from === hit.to ? `Call ${fmtNum(hit.from)}` : `Calls ${fmtNum(hit.from)}–${fmtNum(hit.to)}, the highest`}: {fmtNum(hit.tokens)} tokens{props.window ? `, ${share(hit.tokens, props.window)} of the window` : ''}</title>
      </rect>}</For>
    </svg>
    <Show when={props.window && !windowShown()}>
      <p class={css.note}>The window, {fmtNum(props.window!)} tokens, is {(props.window! / Math.max(1, peak())).toFixed(1)}× the peak; it is above the chart.</p>
    </Show>
  </Show>
}

/** The last request's context as one bar across the window, a slice per part; the legend carries each part's tokens. */
export function Composition(props: { slices: readonly Slice[]; total: number; window?: number | null; picked?: string; pick: (key: string) => void }) {
  const whole = () => Math.max(props.window ?? 0, props.total)
  const free = () => props.window ? Math.max(0, props.window - props.total) : 0
  return <div class={css.group} data-composition>
    <div class={css.stack} role="img" aria-label={`${fmtNum(props.total)} tokens${props.window ? ` of a ${fmtNum(props.window)} token window` : ''}`}>
      <For each={props.slices}>{slice => <span style={{ '--swatch': slice.colour, 'inline-size': `${slice.tokens / whole() * 100}%` }}
        title={`${slice.label}: ${fmtNum(slice.tokens)} tokens, ${share(slice.tokens, props.total)} of the request${props.window ? `, ${share(slice.tokens, props.window)} of the window` : ''}`} />}</For>
    </div>
    <ul class={css.legend}>
      <For each={props.slices}>{slice => <li>
        <button type="button" class={css.legendButton} aria-pressed={props.picked === slice.key ? 'true' : 'false'} disabled={!slice.items.length}
          title={slice.items.length ? `Show the ${slice.items.length} parts of ${slice.label}` : `${slice.label} is not itemized`}
          onClick={() => props.pick(slice.key)}>
          <i class={css.swatch} style={{ '--swatch': slice.colour }} />{slice.label}
          <span class={css.value}>{slice.estimated ? '≈' : ''}{fmtNum(slice.tokens)} · {share(slice.tokens, props.total)}</span>
        </button>
      </li>}</For>
      <Show when={free()}>{tokens => <li><i class={css.swatch} style={{ '--swatch': 'var(--color-raised)' }} />free
        <span class={css.value}>{fmtNum(tokens())} · {share(tokens(), props.window)} of the window</span></li>}</Show>
    </ul>
  </div>
}

/** Rows of a ranked list: a label, a bar against the largest, the value. */
export function Ranked<T>(props: {
  rows: readonly T[]; label: (row: T) => JSX.Element; value: (row: T) => number; text: (row: T) => string
  sub?: (row: T) => string | undefined; colour?: string; max?: number; title?: (row: T) => string; first?: number
}) {
  const [all, setAll] = createSignal(false)
  const max = () => props.max ?? Math.max(1, ...props.rows.map(props.value))
  const shown = () => all() || !props.first ? props.rows : props.rows.slice(0, props.first)
  return <>
    <ul class={css.ranked}>
      <For each={shown()}>{row => <li title={props.title?.(row)}>
        <span class={css.label}>{props.label(row)}</span>
        <span class={css.size}><i class={css.fill} style={{ 'inline-size': `${props.value(row) / max() * 100}%`, '--swatch': props.colour }} /></span>
        <span class={css.value}>{props.text(row)}<Show when={props.sub?.(row)}>{sub => <span class={css.sub}> · {sub()}</span>}</Show></span>
      </li>}</For>
    </ul>
    <Show when={props.first && props.rows.length > props.first}>
      <button type="button" class={css.more} aria-expanded={all() ? 'true' : 'false'} onClick={() => setAll(value => !value)}>
        {all() ? `Show the first ${props.first}` : `Show all ${fmtN(props.rows.length)}`}</button>
    </Show>
  </>
}

/** The parts of the system prompt, grouped: the reader's own files, the skills list, tool guidance, the tool's own sections. */
export function PromptParts(props: { groups: readonly PromptGroup[]; total: number; colour: string; open: (path: string) => void }) {
  return <div class={css.group} data-prompt-parts>
    <For each={props.groups}>{group => <div class={css.group}>
      <div class={css.groupHead}><h4>{group.label}</h4>
        <span class={css.count}>{fmtNum(group.tokens)} tokens · {share(group.tokens, props.total)} of the system prompt · {group.items.length} {group.items.length === 1 ? 'part' : 'parts'}</span></div>
      <Ranked rows={group.items} first={group.key === 'builtin' ? 6 : undefined} colour={props.colour}
        max={Math.max(1, ...props.groups.flatMap(g => g.items.map(item => item.tokens)))}
        label={(item: Item) => item.path
          ? <button type="button" class={css.name} title={`Open ${item.path}`} onClick={() => props.open(item.path!)}>{item.name}</button>
          : <span>{item.name}</span>}
        value={item => item.tokens} text={item => `${item.estimated ? '≈' : ''}${fmtNum(item.tokens)}`} />
    </div>}</For>
  </div>
}

export const bytes = (value: number) => fmtBytes(value)
export const when = (ts?: number) => ts == null ? '' : stamp(ts, true)
