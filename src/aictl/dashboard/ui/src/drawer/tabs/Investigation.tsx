import { createEffect, createMemo, createSignal, For, Show, untrack } from 'solid-js'
import { fmtMoney, fmtNum, fmtUsd, stampSec } from '../../design/format'
import { json } from '../../panels/data'
import { turnStart, turnWindow, type Fields } from '../../panels/investigations/model'
import { PanelState } from '../../ui/PanelState'
import { Segmented } from '../../ui/Segmented'
import {
  barHeights, dataOf, FOCUS, READ_ROUTE, START_ROUTE, startable, TURN_MEASURES, turnText,
  type Answer, type FocusPick, type Investigation as Stored,
} from '../investigationModel'
import { openAgent, Resource, Section, sessionPath, Stats, type TabProps } from '../shared'
import control from '../../ui/control.module.css'
import styles from '../drawer.module.css'
import own from '../investigation.module.css'

const num = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? value : undefined

/** The header: what the stored report covers, and the button that computes it again on this node. */
function Header(props: { tab: TabProps; report: Stored | null; onStarted: () => void }) {
  const [failure, setFailure] = createSignal<string>()
  const [asking, setAsking] = createSignal(false)
  const can = () => startable(props.tab.shell.ctx.scope(), props.tab.session())
  const running = () => props.report?.status === 'running'
  const start = async () => {
    const id = can().id
    if (!id) return
    setAsking(true); setFailure(undefined)
    try {
      await json(START_ROUTE, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ session_id: id }) })
      props.onStarted()
    } catch (error) {
      setFailure(String(error).replace(/^Error: /, ''))
    } finally { setAsking(false) }
  }
  const line = () => {
    const report = props.report
    if (!report) return 'This session has not been investigated yet.'
    if (report.status === 'running') return `Investigating: ${fmtNum(report.sections.length)} of 7 sections done.`
    if (report.status === 'failed' && !report.sections.length) return `The investigation failed: ${report.error || 'no reason was recorded'}.`
    const when = num(report.finished_at) ?? num(report.updated_at)
    return `Run ${fmtNum(report.run ?? 1)}${when == null ? '' : `, ${stampSec(when)}`} · ${fmtNum(report.sections_computed ?? 0)} sections computed, ${
      fmtNum(report.sections_reused ?? 0)} reused, ${fmtNum(report.sections_failed ?? 0)} failed${
      num(report.covered_through) == null ? '' : ` · covers the session's rows through ${stampSec(report.covered_through)}`}`
  }
  return <div class={own.header}>
    <p class={styles.muted} role="status" data-investigation-status>{line()}
      <Show when={props.report?.sections.length}>{' · '}<button type="button" class={styles.nameLink} data-open-screen
        onClick={() => props.tab.shell.ctx.navigate({ screen: 'investigations', session: props.tab.session() ?? null, turn: null })}>
        Open the full turn analysis</button></Show></p>
    <button type="button" class={control.primary} disabled={!can().id || running() || asking()} onClick={() => void start()}
      title={can().reason ?? (props.report ? 'Read the session again; only the sections whose rows changed are computed again.'
        : 'Compute the report from the session’s stored rows, on this node.')}>
      {running() ? 'Investigating…' : props.report ? 'Update' : 'Investigate'}
    </button>
    <Show when={failure()}>{reason => <p class={own.failure} role="alert">Could not start: {reason()}</p>}</Show>
  </div>
}

/** One bar per turn of the chosen figure; the hover holds every figure of the turn and a click opens it in Flow. */
function TurnBars(props: { turns: Record<string, unknown>[]; open: (ts: number) => void; picked?: number }) {
  const [measure, setMeasure] = createSignal(TURN_MEASURES[0].id)
  const chosen = () => TURN_MEASURES.find(item => item.id === measure()) ?? TURN_MEASURES[0]
  const heights = createMemo(() => barHeights(props.turns, chosen().field))
  const top = createMemo(() => Math.max(0, ...props.turns.map(turn => num(turn[chosen().field]) ?? 0)))
  const width = () => Math.max(1, props.turns.length)
  return <div class={own.bars}>
    <Segmented label="Bar height" options={TURN_MEASURES.map(item => ({ id: item.id, label: item.label }))} value={measure()} onChange={setMeasure} />
    <p class={styles.muted}>{chosen().label} per turn, the tallest {chosen().format(top())}. Hover a bar for every figure of its turn; click to open the turn in Flow.</p>
    <svg viewBox={`0 0 ${width()} 10`} preserveAspectRatio="none" role="img" class={own.chart}
      aria-label={`${chosen().label} of each of ${fmtNum(props.turns.length)} turns`}>
      <For each={props.turns}>{(turn, index) => {
        const ts = num(turn.ts) ?? num(turn.first_ts)
        return <g class={own.bar} data-picked={turn.turn === props.picked ? 'true' : undefined}
          onClick={() => { if (ts != null) props.open(ts) }}>
          <rect x={index()} width={1} y={0} height={10} class={own.hit} />
          <rect x={index() + 0.15} width={0.7} y={10 - heights()[index()] * 10} height={heights()[index()] * 10} class={own.fill} />
          <title>{`${turnText(turn, stampSec)}. Click to open turn ${String(turn.turn)} in Flow.`}</title>
        </g>
      }}</For>
    </svg>
    <div class={own.axis}><span>Turn {String(props.turns[0]?.turn ?? '')}</span><span>Turn {String(props.turns.at(-1)?.turn ?? '')}</span></div>
  </div>
}

function Findings(props: { tab: TabProps; report: Stored }) {
  const ctx = untrack(() => props.tab.shell.ctx)
  const session = () => props.tab.session() ?? props.tab.entry.id
  const summary = () => dataOf(props.report, 'summary')
  const turns = () => dataOf(props.report, 'turns')
  const totals = () => (turns().totals ?? {}) as Record<string, number>
  const focus = () => (turns().focus ?? {}) as Record<string, FocusPick | null>
  const files = () => dataOf(props.report, 'files')
  const agents = () => dataOf(props.report, 'subagents')
  const commits = () => dataOf(props.report, 'commits')
  const memory = () => dataOf(props.report, 'memory')
  const [picked, setPicked] = createSignal<number>()
  // The turns' rows hold the bars: a session has tens of turns, read with the report.
  const turnRead = ctx.detail<Answer>(createMemo(() => sessionPath(props.tab, READ_ROUTE, { section: 'turns', run: props.report.run })))
  // A turn opens in Flow on its own window, from its prompt to the next one, so a turn deep in a long session is read
  // directly rather than reached by reading back from the session's end.
  const turnRows = createMemo(() => (turnRead()?.data?.items ?? []).map(item => item.detail as Fields)
    .sort((a, b) => (num(a.turn) ?? 0) - (num(b.turn) ?? 0)))
  const openTurn = (ts: number) => {
    const rows = turnRows(), index = rows.findIndex(row => turnStart(row) === ts)
    const until = index < 0 ? undefined : turnWindow(rows, index).until
    openAgent(props.tab, session(), 'flow', { promptAt: ts, ...(until == null ? {} : { window: { since: ts, until } }) })
  }
  const failedSections = () => props.report.sections.filter(section => section.status === 'failed' || section.error)

  return <>
    <Section title="Coverage">
      <Stats items={[
        { label: 'Turns', value: props.report.covered_turns, detail: `${fmtNum(num(turns().before_first_prompt) ?? 0)} more before the first prompt` },
        { label: 'Requests', value: props.report.covered_requests, detail: 'The session’s model requests, each counted once' },
        { label: 'Tool calls', value: props.report.covered_tool_calls, detail: `${fmtNum(totals().failures ?? 0)} failed` },
        { label: 'Cost', value: fmtUsd(totals().cost_usd), detail: totals().cost_usd == null ? undefined : `${fmtMoney(totals().cost_usd)} for the priced requests` },
        { label: 'Commits', value: num(commits().commits) },
        { label: 'Files written', value: num(files().written), detail: `${fmtNum(num(files().writes) ?? 0)} writes, +${fmtNum(num(files().lines_added) ?? 0)} −${fmtNum(num(files().lines_removed) ?? 0)} lines` },
        { label: 'Subagents', value: num(agents().subagents), detail: `${fmtNum(num(summary().subagents_completed) ?? 0)} completed, ${fmtNum(num(summary().subagents_in_worktrees) ?? 0)} in worktrees` },
        { label: 'Memory updates', value: num(memory().updates), detail: `${fmtNum(num(memory().files) ?? 0)} files` },
      ]} />
      <Show when={failedSections().length}>
        <ul class={own.failure}><For each={failedSections()}>{section => <li>{section.section}: {section.error}</li>}</For></ul>
      </Show>
    </Section>
    <Section title={`Turns · ${fmtNum(num(turns().turns) ?? 0)}`}>
      <div class={own.focus} role="group" aria-label="Turns to focus on">
        <For each={FOCUS.filter(item => focus()[item.key])}>{item => {
          const pick = () => focus()[item.key]!
          // A pick leads to its details (the turn's analysis: its tiles, activity, failures) and to its source (its steps in Flow).
          return <div class={own.pickBox} onMouseEnter={() => setPicked(pick().turn)} onMouseLeave={() => setPicked(undefined)}>
            <button type="button" class={own.pick} data-focus={item.key}
              title={`${item.label}: turn ${pick().turn}, ${item.exact(pick().value)}${pick().ts == null ? '' : `, ${stampSec(pick().ts)}`}. Click for the turn's analysis.`}
              onClick={() => props.tab.shell.ctx.navigate({ screen: 'investigations', session: props.tab.session() ?? null, turn: pick().turn })}>
              <span>{item.label}</span><b>Turn {pick().turn}</b><span>{item.format(pick().value)}</span>
            </button>
            <button type="button" class={own.pickSource} data-focus-source={item.key} disabled={pick().ts == null}
              title={`Open turn ${pick().turn} in Flow: its steps, from its prompt to the next one`}
              onClick={() => { const ts = pick().ts; if (ts != null) openTurn(ts) }}>Steps in Flow</button>
          </div>
        }}</For>
      </div>
      <Resource read={turnRead} part what="the turns">{data => {
        const rows = () => (data().items ?? []).map(item => item.detail)
        const asked = () => rows().filter(turn => (num(turn.turn) ?? 0) > 0)
        return <>
          <Show when={asked().length} fallback={<PanelState state="empty" message="The session has no prompted turn." />}>
            <TurnBars turns={asked()} open={openTurn} picked={picked()} />
          </Show>
        </>
      }}</Resource>
    </Section>
    <Section title="The full analysis">
      <p class={styles.muted}>Turn by turn, the activity of each turn, its failures and recovery, the commands as a treemap, file edits over time,
        the subagents by cost and duration and their fan-out, commits and memory updates: every figure with the rows behind it.</p>
      <button type="button" class={control.primary} data-open-screen
        onClick={() => props.tab.shell.ctx.navigate({ screen: 'investigations', session: props.tab.session() ?? null, turn: null })}>Open the turn analysis</button>
    </Section>
  </>
}

export default function Investigation(props: TabProps) {
  const ctx = untrack(() => props.shell.ctx)
  const read = ctx.detail<Answer>(createMemo(() => sessionPath(props, READ_ROUTE)))
  const running = () => read()?.data?.investigation?.status === 'running'
  // While a run goes on, its progress is read every two seconds.
  createEffect(running, on => {
    if (!on) return
    const timer = setInterval(() => read.retry(), 2000)
    return () => clearInterval(timer)
  })
  return <Resource read={read} unavailable="This agent has no recorded session to investigate." what="the investigation">{data =>
    <>
      <Section title="Investigation">
        <Header tab={props} report={data().investigation} onStarted={() => read.retry()} />
      </Section>
      <Show when={data().investigation?.sections.length ? data().investigation : undefined}>{report => <Findings tab={props} report={report()} />}</Show>
    </>
  }</Resource>
}
