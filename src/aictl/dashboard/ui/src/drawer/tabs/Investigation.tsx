import type { JSX } from '@solidjs/web'
import { createEffect, createMemo, createSignal, For, Show, untrack } from 'solid-js'
import { fmtDur, fmtMoney, fmtNum, fmtUsd, stampSec } from '../../design/format'
import { json } from '../../panels/data'
import { PanelState } from '../../ui/PanelState'
import { Segmented } from '../../ui/Segmented'
import {
  barHeights, dataOf, FOCUS, milestones, READ_ROUTE, sectionOf, START_ROUTE, startable, subagentId, TURN_MEASURES, turnText,
  type Answer, type FocusPick, type Investigation as Stored, type Item,
} from '../investigationModel'
import { fileDetail, openAgent, Resource, Rows, Section, sessionPath, Stats, type TabProps } from '../shared'
import control from '../../ui/control.module.css'
import styles from '../drawer.module.css'
import own from '../investigation.module.css'

/** A row of a section's list: its figures, by name. */
type Fields = Record<string, unknown>
const fields = (row: object) => row as Fields
const num = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? value : undefined
const clipText = (value: unknown, length: number) => {
  const text = typeof value === 'string' ? value : ''
  return text.length > length ? `${text.slice(0, length - 1)}…` : text
}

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

/** One section's list, read when the reader asks for it: a session lists thousands of files and subagents. */
function Listed(props: { tab: TabProps; report: Stored; section: string; noun: string; children: (items: Item[]) => JSX.Element }) {
  const ctx = untrack(() => props.tab.shell.ctx)
  const [open, setOpen] = createSignal(false)
  const count = () => num(sectionOf(props.report, props.section)?.items) ?? 0
  // The run is in the path: the list of a new run is read again, not taken from the answer of the run before.
  const read = ctx.detail<Answer>(createMemo(() => open()
    ? sessionPath(props.tab, READ_ROUTE, { section: props.section, run: props.report.run }) : undefined))
  return <Show when={open()} fallback={<button type="button" class={control.secondary} disabled={!count()}
    onClick={() => setOpen(true)}>{count() ? `List the ${fmtNum(count())} ${props.noun}` : `No ${props.noun}`}</button>}>
    <Resource read={read} part what={`the ${props.noun}`}>{data => props.children(data().items ?? [])}</Resource>
  </Show>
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
  const openTurn = (ts: number) => openAgent(props.tab, session(), 'flow', { promptAt: ts })
  const openFile = (path: string) => props.tab.shell.open(fileDetail(ctx, path, session()))
  const summary = () => dataOf(props.report, 'summary')
  const turns = () => dataOf(props.report, 'turns')
  const totals = () => (turns().totals ?? {}) as Record<string, number>
  const focus = () => (turns().focus ?? {}) as Record<string, FocusPick | null>
  const commands = () => dataOf(props.report, 'commands')
  const files = () => dataOf(props.report, 'files')
  const agents = () => dataOf(props.report, 'subagents')
  const commits = () => dataOf(props.report, 'commits')
  const memory = () => dataOf(props.report, 'memory')
  const [picked, setPicked] = createSignal<number>()
  // The turns' rows hold the bars: a session has tens of turns, read with the report.
  const turnRead = ctx.detail<Answer>(createMemo(() => sessionPath(props.tab, READ_ROUTE, { section: 'turns', run: props.report.run })))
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
    <Section title="Milestones">
      <Rows label="Session milestones" identity={['id']} empty="The session's times are not recorded."
        rows={milestones(summary()).map(row => ({ ...row, after: row.after_s == null ? undefined : fmtDur(row.after_s) }))}
        columns={['label', ['ts', 'Time', 'timeSec'], ['after', 'After the start']]} />
    </Section>
    <Section title={`Turns · ${fmtNum(num(turns().turns) ?? 0)}`}>
      <div class={own.focus} role="group" aria-label="Turns to focus on">
        <For each={FOCUS.filter(item => focus()[item.key])}>{item => {
          const pick = () => focus()[item.key]!
          return <button type="button" class={own.pick} data-focus={item.key}
            title={`${item.label}: turn ${pick().turn}, ${item.exact(pick().value)}${pick().ts == null ? '' : `, ${stampSec(pick().ts)}`}. Click to open it in Flow.`}
            onMouseEnter={() => setPicked(pick().turn)} onMouseLeave={() => setPicked(undefined)}
            onClick={() => { const ts = pick().ts; if (ts != null) openTurn(ts) }}>
            <span>{item.label}</span><b>Turn {pick().turn}</b><span>{item.format(pick().value)}</span>
          </button>
        }}</For>
      </div>
      <Resource read={turnRead} part what="the turns">{data => {
        const rows = () => (data().items ?? []).map(item => item.detail)
        const asked = () => rows().filter(turn => (num(turn.turn) ?? 0) > 0)
        return <>
          <Show when={asked().length} fallback={<PanelState state="empty" message="The session has no prompted turn." />}>
            <TurnBars turns={asked()} open={openTurn} picked={picked()} />
          </Show>
          {/* Turn 0, before the first prompt, has no prompt time: it starts at its first event. */}
          <Rows label="Turns" rows={rows().map(turn => fields({ ...turn, ts: num(turn.ts) ?? num(turn.first_ts),
            duration_ms: num(turn.duration_s) == null ? undefined : num(turn.duration_s)! * 1000 }))}
            identity={['turn']} actionColumn="turn"
            action={{ label: row => `Open turn ${String(row.turn)} in Flow`, run: row => { const ts = num(row.ts) ?? num(row.first_ts); if (ts != null) openTurn(ts) } }}
            columns={[['turn', 'Turn', 'ordinal'], ['ts', 'Started', 'timeSec'], ['duration_ms', 'Duration'], 'requests', ['calls', 'Tool calls'],
              ['failures', 'Failed calls'], 'commits', ['writes', 'File writes'], ['cost_usd', 'Cost'], ['spawns', 'Subagents'],
              ['ctx_peak', 'Context peak'], 'origin']}
            hints={{ turn: row => clipText(row.preview, 300) || undefined }} />
        </>
      }}</Resource>
    </Section>
    <Section title={`Commands · ${fmtNum(num(commands().keys) ?? 0)}`}>
      <p class={styles.muted}>Each tool call by tool › program › subcommand: {fmtNum(num(commands().calls) ?? 0)} calls, {fmtNum(num(commands().failed) ?? 0)} failed.</p>
      <Listed tab={props.tab} report={props.report} section="commands" noun="commands">{items =>
        <Rows label="Commands" rows={items.map(item => fields({ ...item.detail, name: item.name }))} identity={['name']} actionColumn="name"
          action={{ label: row => `Open ${String(row.name)}: its calls, failures and sessions`,
            run: row => props.tab.shell.open({ type: 'tool', name: String(row.tool_name),
              ...(row.detail_kind ? { group: { kind: String(row.detail_kind), detail: String(row.detail) } } : {}) }) }}
          columns={['name', 'calls', 'failed', ['p50_ms', 'Median time', 'ms'], ['p90_ms', '90th percentile', 'ms'],
            ['duration_ms', 'Total time', 'ms'], 'agents', ['first_ts', 'First', 'timeSec'], ['last_ts', 'Last', 'timeSec']]}
          hints={{
            name: row => (Array.isArray(row.top_targets) ? row.top_targets as Record<string, unknown>[] : []).slice(0, 5)
              .map(target => `${fmtNum(num(target.calls) ?? 0)}× ${clipText(target.target, 160)}`).join('\n') || undefined,
            failed: row => Object.entries((row.exit_codes ?? {}) as Record<string, number>).map(([code, count]) => `exit ${code}: ${fmtNum(count)}`).join(' · ') || undefined,
          }} />}
      </Listed>
    </Section>
    <Section title={`Files · ${fmtNum(num(files().files) ?? 0)}`}>
      <p class={styles.muted}>{fmtNum(num(files().read) ?? 0)} read ({fmtNum(num(files().reads) ?? 0)} reads, {fmtNum(num(files().repeat_reads) ?? 0)} of them again),
        {' '}{fmtNum(num(files().written) ?? 0)} written ({fmtNum(num(files().writes) ?? 0)} writes). Open a file for its versions and diffs.</p>
      <Listed tab={props.tab} report={props.report} section="files" noun="files">{items =>
        <Rows label="Files" rows={items.map(item => item.detail)} identity={['path']} actionColumn="path"
          action={{ label: row => `Open ${String(row.path)}: its versions and diffs`, run: row => openFile(String(row.path)) }}
          columns={[['path', 'File', 'path'], 'reads', ['repeat_reads', 'Read again'], 'writes', ['lines_added', 'Lines added'],
            ['lines_removed', 'Lines removed'], ['read_agents', 'Agents reading'], ['write_agents', 'Agents writing'],
            ['written_after_tests', 'Writes after tests'], ['failed_edits', 'Failed edits'], ['first_read_ts', 'First read', 'timeSec'],
            ['last_write_ts', 'Last write', 'timeSec']]} />}
      </Listed>
    </Section>
    <Section title={`Subagents · ${fmtNum(num(agents().subagents) ?? 0)}`}>
      <p class={styles.muted}>{fmtUsd(num(agents().cost_usd))}, {fmtNum(num(agents().requests) ?? 0)} requests, {fmtNum(num(agents().calls) ?? 0)} tool calls, {fmtNum(num(agents().failed) ?? 0)} failed.</p>
      <Listed tab={props.tab} report={props.report} section="subagents" noun="subagents">{items =>
        <Rows label="Subagents" rows={items.map(item => fields({ ...item.detail, label: item.name, agent_id: item.agent_id || item.detail.agent_id }))}
          identity={['agent_id']} actionColumn="label"
          action={{ label: row => `Open ${String(row.label)}`, run: row => openAgent(props.tab, subagentId(session(), String(row.agent_id)), 'overview') }}
          columns={['label', ['agent_type', 'Type'], ['cost_usd', 'Cost'], 'requests', ['calls', 'Tool calls'], 'failed', 'writes',
            ['files_written', 'Files written'], 'tests', ['first_ts', 'Started', 'timeSec'], ['last_ts', 'Last', 'timeSec']]}
          hints={{ label: row => clipText(row.preview, 300) || undefined }} />}
      </Listed>
    </Section>
    <Section title={`Commits · ${fmtNum(num(commits().commits) ?? 0)}`}>
      <Listed tab={props.tab} report={props.report} section="commits" noun="commits">{items =>
        <Rows label="Commits" rows={items.map(item => ({ sha: item.name.slice(0, 10), full: item.name, ts: item.ts, subject: item.detail.subject }))}
          identity={['full']} actionColumn="sha"
          action={{ label: row => `Open the session's commits (${String(row.full)})`, run: () => openAgent(props.tab, session(), 'commits') }}
          columns={[['sha', 'Commit'], ['ts', 'Time', 'timeSec'], 'subject']} />}
      </Listed>
      <Show when={props.report.text_kept === false}><p class={styles.muted}>Commit subjects are not kept: this node records no text.</p></Show>
    </Section>
    <Section title={`Memory updates · ${fmtNum(num(memory().updates) ?? 0)}`}>
      <Listed tab={props.tab} report={props.report} section="memory" noun="memory updates">{items =>
        <Rows label="Memory updates" rows={items.map(item => fields({ ...item.detail, ordinal: item.ordinal, ts: item.ts }))} identity={['ordinal']}
          actionColumn="path" action={{ label: row => `Open ${String(row.path)}: its versions and diffs`, run: row => openFile(String(row.path)) }}
          columns={[['path', 'File', 'path'], ['ts', 'Time', 'timeSec'], 'operation', 'mechanism', 'actor', ['lines_added', 'Lines added'],
            ['lines_removed', 'Lines removed']]} />}
      </Listed>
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
