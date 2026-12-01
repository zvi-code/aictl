import { createMemo, createSignal, For, Show } from 'solid-js'
import { fmtDur, fmtMoney, fmtN, fmtNum, fmtPct, fmtUsd, stampSec } from '../../design/format'
import { path, rowId } from '../../drawer/shared'
import { Table } from '../../ui/Table'
import { json } from '../data'
import type { PanelContext } from '../types'
import { Figure, type Card } from './HoverCard'
import type { Opens } from './Investigations'
import { countedSteps, failuresByKey, num, str, turnStart, turnWindow, type Fields } from './model'
import styles from './investigations.module.css'

const ROWS_ROUTE = '/api/board/investigation/rows'
// The failed calls a turn's table groups when the analyzer stored no summary of them.
const FAILED_READ = 200

type Failure = { key: string; tool: string; kind?: string; detail: string; failed: number; exits: Record<string, number>; recovered?: boolean;
  next_success_s?: number | null; calls_until_success?: number | null }

export function TurnCard(props: {
  id: string; ctx: PanelContext; session: string; turns: Fields[]; index: number; total?: number; opens: Opens
  select: (turn: number) => void; rank: (field: string, value: number) => number
}) {
  const turn = () => props.turns[props.index]
  const n = () => num(turn().turn) ?? 0
  const window = () => turnWindow(props.turns, props.index)
  const asked = () => props.turns.filter(row => (num(row.turn) ?? 0) > 0).length
  const at = () => turnStart(turn())
  const openTurn = () => { const ts = at(); if (ts != null) props.opens.turn(ts) }
  const within = () => `from its prompt (${stampSec(window().since)}) up to the next prompt to the main agent (${window().until == null ? 'the session end' : stampSec(window().until)})`
  const cost = () => num(turn().cost_usd)
  const next = (field: string) => {
    const value = num(turn()[field]) ?? 0
    const above = props.turns.filter(row => (num(row.turn) ?? 0) > 0 && (num(row[field]) ?? 0) > value)
      .sort((a, b) => (num(a[field]) ?? 0) - (num(b[field]) ?? 0))[0]
    return above ? `turn ${String(num(above.turn))}` : 'none: it is the largest'
  }
  const tile = (field: string, title: string, value: string, definition: string, facts: [string, string][], rows?: Card['rows']) => (): Card => ({
    title: `${title} of turn ${n()}`, value, definition, rows,
    facts: [...facts, ['Rank among turns', `${fmtNum(props.rank(field, num(turn()[field]) ?? 0))} of ${fmtNum(asked())} · next larger: ${next(field)}`]],
    open: { label: `Open turn ${n()} in Flow`, run: openTurn },
  })
  const failures = createFailures(props, () => window(), () => turn())
  const ctxFirst = () => num(turn().ctx_first), ctxPeak = () => num(turn().ctx_peak)
  const steps = () => Array.isArray(turn().steps) ? turn().steps as { kind: string; label: string; count: number }[] : undefined
  return <section class={styles.part} id={props.id} aria-label={`Turn ${n()}`}>
    <div class={styles.partHead}>
      <h3>Turn {n()} <span class={styles.muted}>· every agent · {within()}</span></h3>
      <div class={styles.actions}>
        <button type="button" class={styles.step} disabled={props.index <= 0} onClick={() => props.select(num(props.turns[props.index - 1]?.turn) ?? 0)}>‹ {String(num(props.turns[props.index - 1]?.turn) ?? '')}</button>
        <button type="button" class={styles.step} disabled={props.index >= props.turns.length - 1} onClick={() => props.select(num(props.turns[props.index + 1]?.turn) ?? 0)}>{String(num(props.turns[props.index + 1]?.turn) ?? '')} ›</button>
        <button type="button" class={styles.step} onClick={openTurn}>Open in session</button>
      </div>
    </div>
    <div class={styles.tiles}>
      <Figure class={styles.tile} card={tile('cost_usd', 'Cost', fmtMoney(cost()),
        `Sum of cost_usd of the priced model requests of every agent, ${within()}.`,
        [['Requests behind it', `${fmtNum(num(turn().requests))} · ${fmtNum(num(turn().main_requests))} of the main agent`],
          ['Cost of its subagents', fmtMoney(num(turn().sub_cost_usd))],
          ['Share of the session', props.total ? `${fmtPct(100 * (cost() ?? 0) / props.total)} of ${fmtMoney(props.total)}` : 'not recorded']],
        { kind: 'requests', ...window() })}>
        <b>{fmtUsd(cost())}</b><span>cost{props.total ? ` · ${fmtPct(100 * (cost() ?? 0) / props.total)} of the session` : ''}</span>
      </Figure>
      <Figure class={styles.tile} card={tile('duration_s', 'Duration', fmtDur(num(turn().duration_s)),
        'From the turn’s first event to its last, every agent.', [['First event', stampSec(num(turn().first_ts))], ['Last event', stampSec(num(turn().last_ts))],
          ['Model time', fmtDur((num(turn().model_ms) ?? 0) / 1000)], ['Tool time', fmtDur((num(turn().tool_ms) ?? 0) / 1000)]])}>
        <b>{fmtDur(num(turn().duration_s))}</b><span>duration</span>
      </Figure>
      <Figure class={styles.tile} card={tile('requests', 'Model requests', fmtNum(num(turn().requests)),
        `Model requests of every agent, ${within()}.`, [['Of the main agent', fmtNum(num(turn().main_requests))],
          ['Failed requests', fmtNum(num(turn().request_errors))], ['Models', (turn().models as string[] | undefined)?.join(', ') || 'not recorded']],
        { kind: 'requests', ...window() })}>
        <b>{fmtNum(num(turn().requests))}</b><span>model requests</span>
      </Figure>
      <Figure class={styles.tile} card={tile('calls', 'Tool calls', fmtNum(num(turn().calls)),
        `Tool calls of every agent, ${within()}.`, [['Failed', fmtNum(num(turn().failures))], ['Of the main agent', fmtNum(num(turn().main_calls))],
          ['Shell · reads · edits · tests', `${fmtNum(num(turn().shell))} · ${fmtNum(num(turn().reads))} · ${fmtNum(num(turn().edits))} · ${fmtNum(num(turn().tests))}`]],
        { kind: 'calls', ...window() })}>
        <b>{fmtNum(num(turn().calls))}</b><span>tool calls · {fmtNum(num(turn().failures))} failed</span>
      </Figure>
      <Figure class={styles.tile} card={tile('spawns', 'Subagents started', fmtNum(num(turn().spawns)),
        `Subagents started ${within()}.`, [['Their cost', fmtMoney(num(turn().sub_cost_usd))], ['Spawn calls', fmtNum(num(turn().spawn_calls))]],
        { kind: 'calls', ...window(), agent: 'main', tool: 'Agent', detail: '' })}>
        <b>{fmtNum(num(turn().spawns))}</b><span>subagents started</span>
      </Figure>
      <Figure class={styles.tile} card={tile('writes', 'File writes', fmtNum(num(turn().writes)),
        `Writes to files by every agent, ${within()}.`, [['Files', fmtNum(num(turn().files))], ['Lines', `+${fmtNum(num(turn().lines_added))} −${fmtNum(num(turn().lines_removed))}`],
          ['Edits', fmtNum(num(turn().edits))]])}>
        <b>{fmtNum(num(turn().writes))}</b><span>file writes · {fmtNum(num(turn().files))} files</span>
      </Figure>
      <Figure class={styles.tile} card={tile('ctx_peak', 'Prompt size peak', `${fmtNum(ctxPeak())} tokens`,
        'The largest prompt the main agent sent in the turn: input, cache read and cache write tokens of one request.',
        [['At the prompt', `${fmtNum(ctxFirst())} tokens`], ['At the end', `${fmtNum(num(turn().ctx_last))} tokens`], ['Compactions', fmtNum(num(turn().compactions) ?? 0)]])}>
        <b>{fmtN(ctxPeak())}</b><span>prompt size peak, main agent</span>
      </Figure>
    </div>
    <div class={styles.columns}>
      <div class={styles.stack}>
        <h4>What was asked</h4>
        <div class={styles.asked}>
          <p>Prompt of {fmtNum(num(turn().prompt_bytes))} bytes, {str(turn().origin) === 'human' ? 'typed by a person' : `from ${str(turn().origin) || 'an unknown origin'}`}
            {' · '}<button type="button" class={styles.link} onClick={openTurn}>open the prompt</button></p>
          <Show when={str(turn().preview)}>{text => <blockquote>{text()}</blockquote>}</Show>
        </div>
        <h4>Step flow <span class={styles.muted}>{steps() ? '· in the order of the calls' : '· what the turn did, by count'}</span></h4>
        <div class={styles.flow}>
          <For each={steps() ?? countedSteps(turn())}>{(step, i) => <>
            <Show when={i() > 0}><span class={styles.arrow} aria-hidden="true">→</span></Show>
            <Figure class={styles.flowStep} as="span" card={() => ({ title: `${step.label} in turn ${n()}`, value: fmtNum(step.count),
              definition: `Calls of the kind ${step.kind} in the turn${steps() ? ', in a row' : ', in all'}.`, open: { label: `Open turn ${n()} in Flow`, run: openTurn } })}>
              {step.label} {fmtNum(step.count)}
            </Figure>
          </>}</For>
        </div>
        <h4>Context before and after</h4>
        <Show when={ctxPeak() != null} fallback={<p class={styles.muted}>No context size is recorded for this turn.</p>}>
          <Figure as="span" class={styles.ctxBar} card={() => ({ title: `Context of turn ${n()}`, value: `${fmtNum(ctxPeak())} tokens at its peak`,
            definition: 'The main agent’s prompt size: at the turn’s first request, and how much the turn added up to its peak.',
            facts: [['At the prompt', `${fmtNum(ctxFirst())} tokens`], ['Added in the turn', `${fmtNum(Math.max(0, (ctxPeak() ?? 0) - (ctxFirst() ?? 0)))} tokens`],
              ['Compactions', fmtNum(num(turn().compactions) ?? 0)]] })}>
            <span class={styles.ctxBefore} style={{ 'inline-size': `${100 * (ctxFirst() ?? 0) / Math.max(1, ctxPeak() ?? 1)}%` }} />
            <span class={styles.ctxAdded} />
          </Figure>
          <p class={styles.legend}><i class={styles.swatchBefore} /> at the prompt {fmtNum(ctxFirst())}
            <i class={styles.swatchAdded} /> added in the turn {fmtNum(Math.max(0, (ctxPeak() ?? 0) - (ctxFirst() ?? 0)))} · {fmtNum(num(turn().compactions) ?? 0)} compactions</p>
        </Show>
      </div>
      <div class={styles.stack}>
        <h4>Failures and recovery <span class={styles.muted}>· {fmtNum(num(turn().failures))} failed calls in the turn</span></h4>
        <Show when={failures()} fallback={<p class={styles.muted}>Reading the failed calls…</p>}>{list =>
          <Show when={list().length} fallback={<p class={styles.muted}>No call failed in this turn.</p>}>
            <Table label={`Failed calls of turn ${n()} by call key`} rows={list()} rowId={failure => rowId(failure.key)} fields={[
              { id: 'key', label: 'Call key', read: failure => failure.key, render: failure =>
                <Figure class={styles.link} card={() => ({ title: `${failure.key} in turn ${n()}`, value: `${fmtNum(failure.failed)} failed calls`,
                  definition: 'Calls of this call key that failed in the turn: a non-zero exit, an error result, or a call a rule blocked.',
                  facts: Object.entries(failure.exits).map(([code, count]) => [`Exit ${code}`, fmtNum(count)] as [string, string]),
                  rows: { kind: 'calls', ...window(), tool: failure.tool, detail: failure.detail, failed: true },
                  open: { label: `Open ${failure.key}: its calls, failures and sessions`, run: () => props.opens.key(failure.tool, failure.kind ?? (failure.detail ? 'program' : ''), failure.detail) } })}>
                  {failure.key}</Figure> },
              { id: 'failed', label: 'Failed', numeric: true, read: failure => failure.failed },
              { id: 'exit', label: 'Exit', read: failure => Object.keys(failure.exits).join(', ') || 'none recorded' },
              { id: 'next', label: 'Next success of the same key', read: failure => failure.recovered === undefined ? 'not measured yet'
                : failure.recovered ? `after ${fmtNum(failure.calls_until_success)} calls · ${fmtDur(failure.next_success_s)}` : 'none in the turn' },
            ]} />
          </Show>}
        </Show>
      </div>
    </div>
  </section>
}

/** The turn's failures by call key: the analyzer's summary when it stored one, else its failed calls read and grouped. */
function createFailures(props: { ctx: PanelContext; session: string }, window: () => { since?: number; until?: number }, turn: () => Fields) {
  const [read, setRead] = createSignal<Failure[]>()
  const stored = createMemo(() => Array.isArray(turn().failures_by_key) ? (turn().failures_by_key as Fields[]).map(row => ({
    key: str(row.key), tool: str(row.tool_name), kind: str(row.detail_kind), detail: str(row.detail), failed: num(row.failed) ?? 0,
    exits: (row.exit_codes ?? {}) as Record<string, number>, recovered: !!row.recovered, next_success_s: num(row.next_success_s),
    calls_until_success: num(row.calls_until_success) })) : undefined)
  const key = createMemo(() => stored() ? '' : (num(turn().failures) ?? 0) > 0 ? JSON.stringify(window()) : 'none')
  let asked = ''
  return () => {
    if (stored()) return stored()
    if (key() === 'none') return []
    if (asked !== key()) {
      asked = key(); setRead(undefined)
      const { since, until } = window()
      json<{ rows: Fields[] }>(path(props.ctx, ROWS_ROUTE, { session_id: props.session, kind: 'calls', since, until, failed: 1, limit: FAILED_READ }))
        .then(answer => { if (asked === key()) setRead(failuresByKey(answer.rows)) })
        .catch(() => { if (asked === key()) setRead([]) })
    }
    return read()
  }
}
