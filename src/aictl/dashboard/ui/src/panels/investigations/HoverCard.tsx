import type { JSX } from '@solidjs/web'
import { createContext, createEffect, createSignal, For, onCleanup, Show, useContext } from 'solid-js'
import { fmtMoney, fmtMs, fmtNum, stampSec, toolDisplayName } from '../../design/format'
import { InfoBadge, InfoCardHead, InfoFacts } from '../../ui/InfoCard'
import { json } from '../data'
import { num, shortAgent, str, type Fields } from './model'
import styles from './investigations.module.css'

/** The rows behind a figure: the session's requests or tool calls of a window, an agent, a call key. */
export type RowsQuery = { kind: 'requests' | 'calls'; since?: number; until?: number; agent?: string; tool?: string; detail?: string; failed?: boolean
  /** One kind of call, as call_category names it: spawns, edits, tests, reads, shell, ... */
  category?: string }
/** What the card of one figure says: the exact value, what it counts, the facts around it, the rows behind it and
 * where a click goes. */
export type Card = {
  title: string; value: string; definition: string
  facts?: readonly (readonly [string, string])[]
  rows?: RowsQuery
  open?: { label: string; run: () => void }
  /** More places the figure leads to: its source (the steps in Flow, the commits), beside the click's own link. */
  also?: readonly { label: string; run: () => void }[]
}
type Cards = {
  show(card: Card, source: HTMLElement): void
  hide(): void
  rowsPath(query: RowsQuery, after?: string): string
  openAgent(agent: string): void
  /** The name a subagent goes by in the report (its description), once the subagents are read. */
  agentName(agent: string): string | undefined
  nameAgents(names: ReadonlyMap<string, string>): void
}
const CardContext = createContext<Cards>()

const ROWS_SHOWN = 3
const clip = (text: string, length: number) => text.length > length ? `${text.slice(0, length - 1)}…` : text
function ExitStatus(p: { row: Fields }) {
  const exit = () => num(p.row.exit_code) ?? (str(p.row.exit_code) || undefined)
  const failed = () => p.row.failed === true || !!num(p.row.failed) || (exit() != null && Number(exit()) !== 0)
  const known = () => exit() != null || p.row.failed != null
  return <InfoBadge tone={failed() ? 'bad' : known() ? 'ok' : 'neutral'}>
    {exit() != null ? `exit ${exit()}` : failed() ? 'failed' : known() ? 'ok' : 'Not reported'}
  </InfoBadge>
}

function RowsBehind(props: { query: RowsQuery; cards: Cards }) {
  const [rows, setRows] = createSignal<Fields[]>()
  const [next, setNext] = createSignal<string | null>(null)
  const [failure, setFailure] = createSignal<string>()
  const load = (after?: string) => {
    json<{ rows: Fields[]; next: string | null }>(props.cards.rowsPath(props.query, after))
      .then(answer => { setRows(answer.rows); setNext(answer.next) })
      .catch(error => setFailure(String(error).replace(/^Error: /, '')))
  }
  createEffect(() => props.query, () => load())
  const requests = () => props.query.kind === 'requests'
  return <div class={styles.cardRows}>
    <Show when={!failure()} fallback={<p class={styles.muted}>Could not read the rows: {failure()}</p>}>
      <Show when={rows()} fallback={<p class={styles.muted}>Reading the rows behind it…</p>}>{list =>
        <Show when={list().length} fallback={<p class={styles.muted}>No rows.</p>}>
          <p class={styles.muted}>Rows behind it, oldest first: time · agent · {requests() ? 'model · tokens · cost' : 'call key · exit · time'}</p>
          <ol class={styles.cardList}><For each={list()}>{row => <li>
            <span>{stampSec(num(row.ts))}</span>
            <Show when={str(row.agent_id)} fallback={<span>main</span>}>{agent =>
              <button type="button" class={styles.link} aria-label={`Open subagent ${props.cards.agentName(agent()) ?? ''} ${agent()}`.trim()} onClick={() => props.cards.openAgent(agent())}>{clip(props.cards.agentName(agent()) ?? shortAgent(agent()), 28)}</button>}</Show>
            <span>{requests() ? str(row.model) : [toolDisplayName(str(row.tool_name)), str(row.detail)].filter(Boolean).join(' › ')}</span>
            <span class={styles.numeric}>{requests() ? `${fmtNum(num(row.tokens))} tokens` : <ExitStatus row={row} />}</span>
            <span class={styles.numeric}>{requests() ? fmtMoney(num(row.cost_usd)) : fmtMs(num(row.duration_ms))}</span>
          </li>}</For></ol>
          <Show when={next()}>{after => <button type="button" class={styles.link} onClick={() => load(after())}>Next {ROWS_SHOWN} rows</button>}</Show>
        </Show>}
      </Show>
    </Show>
  </div>
}

/** One card for the page, shown next to the figure under the pointer or the focus. Moving into the card keeps it,
 * so its rows and its link can be used. */
export function HoverCards(props: { rowsPath: Cards['rowsPath']; openAgent: Cards['openAgent']; children: JSX.Element }) {
  const [card, setCard] = createSignal<Card>()
  const [names, setNames] = createSignal<ReadonlyMap<string, string>>(new Map())
  let element!: HTMLDivElement
  let timer: ReturnType<typeof setTimeout> | undefined
  let anchor: HTMLElement | undefined
  // The card goes below its figure, or above it when there is no room below, and stays inside the window; it is
  // placed again whenever its size changes (its rows arrive after it shows).
  const GAP = 8
  const place = () => {
    if (!anchor || !element) return
    const at = anchor.getBoundingClientRect(), width = element.offsetWidth, height = element.offsetHeight
    const below = at.bottom + GAP + height <= window.innerHeight - GAP
    const top = below ? at.bottom + GAP : Math.max(GAP, at.top - GAP - height)
    const left = Math.min(Math.max(GAP, at.left), Math.max(GAP, window.innerWidth - width - GAP))
    element.style.top = `${Math.round(top)}px`
    element.style.left = `${Math.round(left)}px`
  }
  const resized = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(place)
  onCleanup(() => resized?.disconnect())
  const cards: Cards = {
    rowsPath: (query, after) => props.rowsPath(query, after),
    openAgent: agent => props.openAgent(agent),
    agentName: agent => names().get(agent),
    nameAgents: next => setNames(next),
    show(next, source) {
      clearTimeout(timer)
      setCard(next)
      anchor = source
      try {
        if (!element.matches?.(':popover-open')) element.showPopover?.()
      } catch { /* A browser without popovers shows the card in place. */ }
      resized?.observe(element)
      place()
    },
    hide() {
      clearTimeout(timer)
      timer = setTimeout(() => { setCard(undefined); try { element.hidePopover?.() } catch { /* not shown */ } }, 250)
    },
  }
  return <CardContext value={cards}>
    {props.children}
    <div ref={element} popover="manual" class={styles.card} role="tooltip" data-hover-card
      onPointerEnter={() => clearTimeout(timer)} onPointerLeave={() => cards.hide()}>
      <Show when={card()}>{shown => <>
        <InfoCardHead title={shown().title} />
        <p class={styles.cardDefinition}>{shown().definition}</p>
        <InfoFacts rows={[{ label: 'Exact value', value: shown().value, mono: true },
          ...(shown().facts ?? []).map(([label, value]) => ({ label, value, mono: true }))]} />
        <Show when={shown().rows}>{query => <RowsBehind query={query()} cards={cards} />}</Show>
        <Show when={shown().open || shown().also?.length}>
          <div class={styles.cardActions}>
            <Show when={shown().open}>{open => <button type="button" class={styles.cardAction} onClick={() => open().run()}>{open().label}</button>}</Show>
            <For each={shown().also ?? []}>{link => <button type="button" class={styles.cardLink} onClick={() => link.run()}>{link.label}</button>}</For>
          </div>
        </Show>
      </>}</Show>
    </div>
  </CardContext>
}

/** A figure that shows its card on hover and focus, and runs the card's link on a click. */
export function Figure(props: { card: () => Card; children: JSX.Element; class?: string; as?: 'button' | 'span' }) {
  const cards = useContext(CardContext)
  const show = (event: Event) => cards?.show(props.card(), event.currentTarget as HTMLElement)
  const hide = () => cards?.hide()
  return <Show when={props.as === 'span'} fallback={<button type="button" class={props.class ?? styles.figure} data-figure
    onPointerEnter={show} onFocus={show} onPointerLeave={hide} onBlur={hide} onClick={() => props.card().open?.run()}>{props.children}</button>}>
    <span class={props.class ?? styles.figure} data-figure tabindex={0} onPointerEnter={show} onFocus={show} onPointerLeave={hide} onBlur={hide}>
      {props.children}</span>
  </Show>
}

/** A figure drawn as a mark of a chart (an SVG shape): the same card on hover and focus. */
export function useCards() {
  return useContext(CardContext)
}
