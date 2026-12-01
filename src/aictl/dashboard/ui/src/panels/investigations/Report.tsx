import { createEffect, createMemo, createSignal, For, Show, untrack } from 'solid-js'
import { fmtDur, fmtMoney, fmtN, fmtNum, fmtUsd, stampSec } from '../../design/format'
import { dataOf, FOCUS, milestones, READ_ROUTE, START_ROUTE, startable, type FocusPick, type Investigation as Stored, type Answer } from '../../drawer/investigationModel'
import { path, Resource } from '../../drawer/shared'
import { json } from '../data'
import type { PanelContext } from '../types'
import { ColumnStrip, TimeMarks, type Lane } from './charts'
import { Figure, type Card } from './HoverCard'
import type { Opens } from './Investigations'
import { CommitsAndMemory } from './CommitsAndMemory'
import { KeysAndFiles } from './KeysAndFiles'
import { extraFocus, num, rankOf, turnWindow, type Fields } from './model'
import { SubagentsPart } from './SubagentsPart'
import { TurnCard } from './TurnCard'
import control from '../../ui/control.module.css'
import styles from './investigations.module.css'

type TurnLane = Lane<Fields> & { exact: (value: number) => string; definition: string }
const LANES: TurnLane[] = [
  { id: 'cost', label: 'Cost', tone: 'cost', value: turn => num(turn.cost_usd) ?? 0, format: value => fmtUsd(value), exact: value => fmtMoney(value),
    definition: 'Sum of cost_usd of the priced model requests of every agent in the turn.' },
  { id: 'calls', label: 'Tool calls', tone: 'calls', value: turn => num(turn.calls) ?? 0, part: turn => num(turn.failures) ?? 0, format: value => fmtNum(value),
    exact: value => `${fmtNum(value)} calls`, definition: 'Tool calls of every agent in the turn; the failed ones from the foot of the bar.' },
  { id: 'commits', label: 'Commits', tone: 'commits', value: turn => num(turn.commits) ?? 0, format: value => fmtNum(value),
    exact: value => `${fmtNum(value)} commits`, definition: 'Commits recorded in the turn.' },
  { id: 'writes', label: 'File writes', tone: 'writes', value: turn => num(turn.writes) ?? 0, format: value => fmtNum(value),
    exact: value => `${fmtNum(value)} writes`, definition: 'Writes to files by every agent in the turn.' },
  { id: 'context', label: 'Context peak', tone: 'context', value: turn => num(turn.ctx_peak) ?? 0, format: value => fmtN(value),
    exact: value => `${fmtNum(value)} tokens`, definition: 'The largest prompt the main agent sent in the turn.' },
  { id: 'duration', label: 'Duration', tone: 'duration', value: turn => num(turn.duration_s) ?? 0, format: value => fmtDur(value),
    exact: value => fmtDur(value), definition: 'From the turn’s first event to its last.' },
]

// The rows a pick's card lists: the model requests behind a cost, a request count or a context, the failed calls
// behind a failure count, the tool calls otherwise.
const PICK_ROWS: Record<string, 'requests' | 'calls' | 'failed'> = {
  costliest: 'requests', most_requests: 'requests', largest_context: 'requests', largest_prompt: 'requests', most_failures: 'failed',
}

const EXTRA_FOCUS = [
  { key: 'largest_prompt', label: 'Largest prompt typed', format: (value: number) => `${fmtNum(value)} bytes` },
  { key: 'first_edit', label: 'First edit', format: () => '' },
  { key: 'first_commit', label: 'First commit', format: () => '' },
]

/** One section's list rows, read for this run of the report. */
export function useItems(ctx: PanelContext, props: { session: string; report: Stored }, section: string) {
  return ctx.detail<Answer>(createMemo(() => path(ctx, READ_ROUTE, { session_id: props.session, section, run: props.report.run })))
}

function Header(props: { ctx: PanelContext; session: string; report: Stored }) {
  const [state, setState] = createSignal<string>()
  const can = () => startable(props.ctx.scope(), props.session)
  const start = () => {
    const id = can().id
    if (!id) return
    setState('Starting…')
    json(START_ROUTE, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ session_id: id }) })
      .then(() => setState('Running: the report updates when it is done (reload the page).'))
      .catch(error => setState(`Could not start: ${String(error).replace(/^Error: /, '')}`))
  }
  const report = () => props.report
  return <div class={styles.head}>
    <div>
      <h2>Turn analysis <span class={styles.muted}>· {fmtNum(num(report().covered_turns) ?? 0)} turns · choose a turn or jump by what stands out</span></h2>
      <p class={styles.muted} data-investigation-status>Run {fmtNum(report().run ?? 1)}, {stampSec(num(report().finished_at) ?? num(report().updated_at))} · {
        fmtNum(report().sections_computed ?? 0)} sections computed, {fmtNum(report().sections_reused ?? 0)} reused, {fmtNum(report().sections_failed ?? 0)} failed · covers
        the session's rows through {stampSec(num(report().covered_through))}{state() ? ` · ${state()}` : ''}</p>
    </div>
    <button type="button" class={control.secondary} disabled={!can().id} onClick={start}
      title={can().reason ?? 'Read the session again; only the sections whose rows changed are computed again.'}>Update</button>
  </div>
}

export function Report(props: { ctx: PanelContext; session: string; report: Stored; opens: Opens; turn?: number; select: (turn: number) => void }) {
  const ctx = untrack(() => props.ctx)
  const turnsRead = useItems(ctx, props, 'turns')
  const turnsData = () => dataOf(props.report, 'turns')
  const focus = () => (turnsData().focus ?? {}) as Record<string, FocusPick | null>
  const total = () => num((turnsData().totals as Fields | undefined)?.cost_usd)
  return <>
    <Header ctx={ctx} session={props.session} report={props.report} />
    <section class={styles.part} aria-label="The session">
      <div class={styles.partHead}><h3>The session <span class={styles.muted}>· its milestones on its time · hover for the time and how long after the start</span></h3></div>
      <TimeMarks rows={milestones(dataOf(props.report, 'summary'))} at={mark => mark.ts} label={mark => mark.label}
        card={mark => () => ({ title: mark.label, value: stampSec(mark.ts), definition: 'A point in the session, from its stored rows.',
          facts: mark.after_s == null ? [] : [['After the start', fmtDur(mark.after_s)]],
          rows: { kind: mark.id.includes('request') ? 'requests' : 'calls', since: Math.floor(mark.ts) },
          open: { label: 'Open the session in Flow from here', run: () => props.opens.at(Math.floor(mark.ts)) },
          also: mark.id.includes('commit') ? [{ label: 'Open the session’s commits', run: () => props.opens.commits() }] : [] })} />
    </section>
    <Resource read={turnsRead} what="the turns">{data => {
      const turns = createMemo(() => (data().items ?? []).map(item => item.detail as Fields)
        .sort((a, b) => (num(a.turn) ?? 0) - (num(b.turn) ?? 0)))
      const asked = createMemo(() => turns().filter(turn => (num(turn.turn) ?? 0) > 0))
      const extra = createMemo(() => extraFocus(turns()))
      // The turn shown: the one asked for, else the costliest.
      const shown = createMemo(() => props.turn ?? focus().costliest?.turn ?? num(asked()[0]?.turn) ?? 0)
      const index = createMemo(() => turns().findIndex(turn => num(turn.turn) === shown()))
      // A pick leads to its details (the turn, below) and to its source: the rows behind its figure, the turn's steps
      // in Flow, and for commits the session's commits.
      const pickCard = (label: string, pick: FocusPick, value: string, key: string) => (): Card => {
        const at = turns().findIndex(row => num(row.turn) === pick.turn), turn = turns()[at]
        const span = () => at < 0 ? {} : turnWindow(turns(), at), since = () => span().since ?? pick.ts ?? undefined
        return {
          title: `${label}: turn ${pick.turn}`, value: value || `turn ${pick.turn}`,
          definition: `The turn with the largest value of this figure among the ${fmtNum(asked().length)} prompted turns; turn 0, before the first prompt, is never one.`,
          facts: [['Turn started', stampSec(pick.ts)], ...(turn ? [['Its cost', fmtMoney(num(turn.cost_usd))] as const] : [])] as [string, string][],
          rows: { kind: PICK_ROWS[key] === 'failed' ? 'calls' : PICK_ROWS[key] ?? 'calls', ...span(), failed: PICK_ROWS[key] === 'failed' },
          open: { label: `Show turn ${pick.turn}`, run: () => props.select(pick.turn) },
          also: [...(since() == null ? [] : [{ label: `Open turn ${pick.turn} in Flow`, run: () => props.opens.turn(since()!, span().until) }]),
            ...(key === 'most_commits' || key === 'first_commit' ? [{ label: 'Open the session’s commits', run: () => props.opens.commits() }] : [])],
        }
      }
      // Jumping to a turn keeps the page where it is: the turn card is right below the jumps.
      createEffect(() => props.turn, turn => { if (turn != null) document.getElementById('investigation-turn')?.scrollIntoView({ block: 'nearest' }) })
      return <>
        <section class={styles.part} aria-label="Focus">
          <div class={styles.partHead}><h3>Focus</h3>
            <span class={styles.muted}>each jump is the largest of its figure over the {fmtNum(asked().length)} turns · hover shows what picked it</span></div>
          <div class={styles.chips} role="group" aria-label="Turns to focus on">
            <For each={FOCUS.filter(item => focus()[item.key])}>{item => {
              const pick = () => focus()[item.key]!
              return <Figure class={pick().turn === shown() ? styles.chipOn : styles.chip}
                card={() => ({ ...pickCard(item.label, pick(), item.exact(pick().value), item.key)(),
                  facts: [['Value', item.exact(pick().value)], ['Turn started', stampSec(pick().ts)],
                    ['Rank', `1 of ${fmtNum(asked().length)} turns`]] as [string, string][] })}>
                <span data-focus={item.key}>{item.label} · turn {pick().turn} · {item.format(pick().value)}</span>
              </Figure>
            }}</For>
            <For each={EXTRA_FOCUS.filter(item => extra()[item.key])}>{item => {
              const pick = () => extra()[item.key]!
              return <Figure class={pick().turn === shown() ? styles.chipOn : styles.chip}
                card={pickCard(item.label, pick(), item.format(pick().value), item.key)}>
                <span data-focus={item.key}>{item.label} · turn {pick().turn}{item.format(pick().value) ? ` · ${item.format(pick().value)}` : ''}</span>
              </Figure>
            }}</For>
            <label class={styles.picker}>Turn
              <select value={String(shown())} onChange={event => props.select(Number(event.currentTarget.value))}>
                <For each={turns()}>{turn => <option value={String(num(turn.turn))}>{String(num(turn.turn))}</option>}</For>
              </select> of {fmtNum(asked().length)}</label>
          </div>
        </section>
        <section class={styles.part} aria-label="Turn by turn">
          <div class={styles.partHead}><h3>Turn by turn <span class={styles.muted}>· a column per prompted turn · each figure on its own scale</span></h3>
            <span class={styles.muted}>hover a bar for its turn's figure, click to show the turn below</span></div>
          <ColumnStrip rows={asked()} lanes={LANES} key={turn => num(turn.turn) ?? 0} selected={shown()} axis={turn => String(num(turn.turn))}
            card={(turn, lane) => () => {
              const value = lane.value(turn), values = asked().map(lane.value)
              return { title: `Turn ${String(num(turn.turn))}: ${lane.label.toLowerCase()}`, value: lane.exact?.(value) ?? lane.format(value),
                definition: lane.definition ?? "", facts: [['Turn started', stampSec(num(turn.ts))], ['Rank', `${fmtNum(rankOf(values, value))} of ${fmtNum(values.length)} turns`],
                  ['Share of the session', `${fmtNum(Math.round(1000 * value / Math.max(1e-9, values.reduce((sum, item) => sum + item, 0))) / 10)}%`],
                  ...(lane.part ? [['Failed', fmtNum(lane.part(turn))] as [string, string]] : [])],
                open: { label: `Show turn ${String(num(turn.turn))}`, run: () => props.select(num(turn.turn) ?? 0) } }
            }} />
          <p class={styles.legend}>The chosen turn is marked in every lane · <i class={styles.swatchFailed} /> failed calls, from the foot of the tool calls bar</p>
        </section>
        <Show when={index() >= 0}>
          <TurnCard id="investigation-turn" turns={turns()} index={index()} total={total()} opens={props.opens} select={props.select}
            rank={(field, value) => rankOf(asked().map(turn => num(turn[field]) ?? 0), value)} ctx={ctx} session={props.session} />
        </Show>
      </>
    }}</Resource>
    <KeysAndFiles ctx={ctx} session={props.session} report={props.report} opens={props.opens} />
    <SubagentsPart ctx={ctx} session={props.session} report={props.report} opens={props.opens} sessionCost={total()} />
    <CommitsAndMemory ctx={ctx} session={props.session} report={props.report} opens={props.opens} />
  </>
}

export const usd = (value: number | undefined) => value == null ? 'not recorded' : fmtUsd(value)
export const tokens = (value: number | undefined) => value == null ? 'not recorded' : `${fmtN(value)} tokens`
export const duration = (seconds: number | undefined) => seconds == null ? 'not recorded' : fmtDur(seconds)
