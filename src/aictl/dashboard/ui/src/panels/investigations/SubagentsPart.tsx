import { createMemo, createSignal, For, Show, untrack } from 'solid-js'
import { fmtDur, fmtMoney, fmtN, fmtNum, fmtPct, fmtUsd, stampSec } from '../../design/format'
import { dataOf, type Investigation as Stored } from '../../drawer/investigationModel'
import { Resource, rowId, Rows } from '../../drawer/shared'
import { Table } from '../../ui/Table'
import type { PanelContext } from '../types'
import { Figure, useCards, type Card } from './HoverCard'
import type { Opens } from './Investigations'
import { countedSteps, maxConcurrent, num, percentile, shortAgent, str, type Fields } from './model'
import { useItems } from './Report'
import styles from './investigations.module.css'

const SHOWN = 8
type Agent = Fields & { id: string; label: string; start?: number; end?: number; duration?: number; cost?: number; tokens?: number }

const spread = (values: number[], format: (value: number) => string) =>
  `median ${format(percentile(values, 0.5) ?? 0)} · p90 ${format(percentile(values, 0.9) ?? 0)} · max ${format(Math.max(0, ...values))}`

function agentsOf(items: readonly { agent_id?: string; name: string; detail: Fields }[]): Agent[] {
  return items.map(item => {
    const detail = item.detail
    const start = num(detail.first_ts) ?? num(detail.started_ts), end = num(detail.last_ts)
    const tokens = ['input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_creation_tokens'].reduce((sum, field) => sum + (num(detail[field]) ?? 0), 0)
    return { ...detail, id: item.agent_id || str(detail.agent_id), label: item.name, start, end,
      duration: num(detail.duration_s) ?? (start != null && end != null ? end - start : undefined), cost: num(detail.cost_usd),
      tokens: num(detail.tokens) ?? (tokens || undefined) }
  }).sort((a, b) => (b.cost ?? 0) - (a.cost ?? 0))
}

function agentCard(agent: Agent, opens: Opens, sessionCost?: number): () => Card {
  return () => ({
    title: agent.label || agent.id, value: fmtMoney(agent.cost), definition: `Subagent ${agent.id}${str(agent.agent_type) ? `, type ${str(agent.agent_type)}` : ''}.`,
    facts: [['Started · ended', `${stampSec(agent.start)} · ${stampSec(agent.end)}`], ['Duration', fmtDur(agent.duration)],
      ['Requests · tool calls · failed', `${fmtNum(num(agent.requests))} · ${fmtNum(num(agent.calls))} · ${fmtNum(num(agent.failed))}`],
      ['Tokens', fmtNum(agent.tokens)], ['Share of the session cost', sessionCost ? fmtPct(100 * (agent.cost ?? 0) / sessionCost) : 'not recorded'],
      ...(num(agent.parent_turn) != null ? [['Started in turn', String(num(agent.parent_turn))] as [string, string]] : [])] as [string, string][],
    rows: { kind: 'requests', agent: agent.id },
    open: { label: 'Open the subagent in the drawer', run: () => opens.agent(agent.id) },
  })
}

/** One lane per subagent from its first to its last request, on the session's time; a dense list (every subagent)
 * draws thin lanes without names. Each lane shows its card on hover and opens the subagent on a click. */
function FanOut(props: { agents: Agent[]; opens: Opens; sessionCost?: number; dense: boolean }) {
  const cards = useCards()
  const timed = () => props.agents.filter(agent => agent.start != null && agent.end != null)
  const from = () => Math.min(...timed().map(agent => agent.start!)), to = () => Math.max(...timed().map(agent => agent.end!))
  const share = (ts: number) => 100 * (ts - from()) / Math.max(1, to() - from())
  const ticks = () => [0, 0.25, 0.5, 0.75, 1].map(part => from() + part * (to() - from()))
  const show = (agent: Agent) => (event: Event) => cards?.show(agentCard(agent, props.opens, props.sessionCost)(), event.currentTarget as HTMLElement)
  return <Show when={timed().length}>
    <div class={props.dense ? styles.lanesDense : styles.lanes} role="list" aria-label={`${fmtNum(timed().length)} subagents from their first to their last request`}>
      <For each={ticks()}>{tick => <span class={styles.tick} style={{ 'inset-inline-start': `${share(tick)}%` }} aria-hidden="true" />}</For>
      <For each={timed()}>{agent => {
        const left = () => share(agent.start!), width = () => Math.max(0.3, share(agent.end!) - share(agent.start!))
        return <div class={styles.laneRow} role="listitem">
          <button type="button" class={styles.laneBar} style={{ 'inset-inline-start': `${left()}%`, 'inline-size': `${width()}%` }}
            aria-label={`${agent.label || agent.id}: ${stampSec(agent.start)} to ${stampSec(agent.end)}`}
            onPointerEnter={show(agent)} onFocus={show(agent)} onPointerLeave={() => cards?.hide()} onBlur={() => cards?.hide()}
            onClick={() => props.opens.agent(agent.id)} />
          <Show when={!props.dense}>
            <span class={styles.laneName} style={left() + width() > 80 ? { 'inset-inline-end': `${100 - left() + 0.5}%` } : { 'inset-inline-start': `${left() + width() + 0.5}%` }}>
              {shortAgent(agent.id)}</span>
          </Show>
        </div>
      }}</For>
    </div>
    <div class={styles.axis} aria-hidden="true"><For each={ticks()}>{tick => <span>{stampSec(tick).slice(0, -3)}</span>}</For></div>
  </Show>
}

export function SubagentsPart(props: { ctx: PanelContext; session: string; report: Stored; opens: Opens; sessionCost?: number }) {
  const ctx = untrack(() => props.ctx)
  const read = useItems(ctx, props, 'subagents')
  const data = () => dataOf(props.report, 'subagents')
  const [open, setOpen] = createSignal<string>()
  const [all, setAll] = createSignal(false)
  const [lanes, setLanes] = createSignal<'costliest' | 'all'>('costliest')
  return <section class={styles.part} aria-label="Subagents">
    <div class={styles.partHead}><h3>Subagents <span class={styles.muted}>· {fmtNum(num(data().subagents))} started · whole session</span></h3>
      <span class={styles.muted}>{SHOWN} costliest shown · every subagent opens in the drawer</span></div>
    <Resource read={read} what="the subagents" part>{answer => {
      const agents = createMemo(() => agentsOf(answer().items ?? []))
      const costs = () => agents().map(agent => agent.cost ?? 0)
      const requests = () => agents().map(agent => num(agent.requests) ?? 0)
      const durations = () => agents().flatMap(agent => agent.duration == null ? [] : [agent.duration])
      const together = createMemo(() => maxConcurrent(agents().flatMap(agent => agent.start != null && agent.end != null ? [{ start: agent.start, end: agent.end }] : [])))
      const total = () => costs().reduce((sum, cost) => sum + cost, 0)
      const tile = (title: string, value: string, definition: string, facts: [string, string][] = []) => (): Card => ({ title, value, definition, facts })
      const byType = () => {
        const counts = new Map<string, number>()
        for (const agent of agents()) counts.set(str(agent.agent_type) || 'no type', (counts.get(str(agent.agent_type) || 'no type') ?? 0) + 1)
        return [...counts].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([type, count]) => [type, fmtNum(count)] as [string, string])
      }
      return <>
        <div class={styles.tiles}>
          <Figure class={styles.tile} card={tile('Subagents', fmtNum(agents().length), 'Subagents of the session, every depth.', byType())}>
            <b>{fmtNum(agents().length)}</b><span>subagents · {fmtNum(num(data().completed))} completed</span></Figure>
          <Figure class={styles.tile} card={tile('Their cost', fmtMoney(total()), 'Sum of cost_usd of every subagent’s priced requests.',
            [['Share of the session', props.sessionCost ? fmtPct(100 * total() / props.sessionCost) : 'not recorded'], ['Session cost', fmtMoney(props.sessionCost)]])}>
            <b>{fmtUsd(total())}</b><span>their cost{props.sessionCost ? ` · ${fmtPct(100 * total() / props.sessionCost)} of the session` : ''}</span></Figure>
          <Figure class={styles.tile} card={tile('Cost per subagent', fmtMoney(percentile(costs(), 0.5)), 'Nearest-rank percentiles of the cost of one subagent.',
            [['Spread', spread(costs(), fmtMoney)]])}>
            <b>{fmtUsd(percentile(costs(), 0.5))}</b><span>cost per subagent, median · p90 {fmtUsd(percentile(costs(), 0.9))} · max {fmtUsd(Math.max(0, ...costs()))}</span></Figure>
          <Figure class={styles.tile} card={tile('Requests per subagent', fmtNum(percentile(requests(), 0.5)), 'Nearest-rank percentiles of one subagent’s model requests.',
            [['Spread', spread(requests(), value => fmtNum(value))]])}>
            <b>{fmtNum(percentile(requests(), 0.5))}</b><span>requests, median · p90 {fmtNum(percentile(requests(), 0.9))} · max {fmtNum(Math.max(0, ...requests()))}</span></Figure>
          <Figure class={styles.tile} card={tile('Duration of a subagent', fmtDur(percentile(durations(), 0.5)), 'From a subagent’s first request to its last.',
            [['Spread', spread(durations(), value => fmtDur(value))]])}>
            <b>{fmtDur(percentile(durations(), 0.5))}</b><span>duration, median · p90 {fmtDur(percentile(durations(), 0.9))} · max {fmtDur(Math.max(0, ...durations()))}</span></Figure>
          <Figure class={styles.tile} card={tile('Running at once', fmtNum(together().count), 'The largest number of subagents between their first and last request at one moment.',
            [['First reached', stampSec(together().at)]])}>
            <b>{fmtNum(together().count)}</b><span>at most at the same time</span></Figure>
          <Show when={num(data().structured_results) != null}>
            <Figure class={styles.tile} card={tile('Structured results returned', fmtNum(num(data().structured_results)),
              'Subagents that returned a structured result (a StructuredOutput call or a non-empty result).',
              [['Of all subagents', fmtPct(100 * (num(data().structured_results) ?? 0) / Math.max(1, agents().length))]])}>
              <b>{fmtNum(num(data().structured_results))}</b><span>structured results returned</span></Figure>
          </Show>
        </div>
        <Table label="Costliest subagents" rows={agents().slice(0, SHOWN)} rowId={agent => rowId(agent.id)}
          defaultHidden={['shell', 'reads', 'model']} fields={[
          { id: 'id', label: 'Subagent', read: agent => agent.id, render: agent => <span class={styles.idCell}>
            <Figure class={styles.link} card={agentCard(agent, props.opens, props.sessionCost)}>{shortAgent(agent.id)}</Figure>
            <button type="button" class={styles.expand} aria-expanded={open() === agent.id ? 'true' : 'false'} title="Its own steps, below the table"
              onClick={() => setOpen(open() === agent.id ? undefined : agent.id)}>{open() === agent.id ? '▾' : '▸'}</button></span> },
          { id: 'role', label: 'Type · role', read: agent => `${str(agent.agent_type) || '—'} · ${agent.label}`, hint: agent => agent.label },
          { id: 'model', label: 'Model', read: agent => (agent.models as string[] | undefined)?.[0] ?? str(agent.model) },
          { id: 'start', label: 'Started', read: agent => agent.start, format: value => stampSec(Number(value)) },
          { id: 'duration', label: 'Duration', numeric: true, read: agent => agent.duration, format: value => fmtDur(Number(value)) },
          { id: 'requests', label: 'Requests', numeric: true, read: agent => num(agent.requests) },
          { id: 'calls', label: 'Tool calls', numeric: true, read: agent => num(agent.calls) },
          { id: 'shell', label: 'Shell', numeric: true, read: agent => num(agent.shell) },
          { id: 'reads', label: 'Reads', numeric: true, read: agent => num(agent.reads) },
          { id: 'edits', label: 'Edits', numeric: true, read: agent => num(agent.edits) },
          { id: 'failed', label: 'Failed', numeric: true, read: agent => num(agent.failed) },
          { id: 'tokens', label: 'Tokens', numeric: true, read: agent => agent.tokens, format: value => fmtN(Number(value)) },
          { id: 'cost', label: 'Cost', numeric: true, read: agent => agent.cost, format: value => fmtUsd(Number(value)) },
          { id: 'parent', label: 'Parent turn · returned · in a commit', read: agent => num(agent.parent_turn), render: agent => <span>
            {num(agent.parent_turn) != null ? `turn ${String(num(agent.parent_turn))}` : 'not measured yet'}
            {agent.structured_result === undefined ? '' : agent.structured_result ? ' · a result' : ' · no result'}
            <Show when={str(agent.in_commit)}>{sha => <> · <button type="button" class={styles.link} title={`Commit ${sha()}: the first commit
              after its last write, before its end plus an hour (commit files are not stored)`} onClick={() => props.opens.commits()}>{sha().slice(0, 7)}</button></>}</Show></span> },
        ]} />
        <Show when={agents().find(agent => agent.id === open())}>{agent => <div class={styles.stack}>
          <div class={styles.flow}>
            <span class={styles.muted}>{shortAgent(agent().id)} · its own steps{Array.isArray(agent().steps) ? '' : ', by count'}:</span>
            <For each={Array.isArray(agent().steps) ? agent().steps as { label: string; count: number }[] : countedSteps(agent())}>{(step, i) => <>
              <Show when={i() > 0}><span class={styles.arrow} aria-hidden="true">→</span></Show>
              <span class={styles.flowStep}>{step.label} {fmtNum(step.count)}</span></>}</For>
            <button type="button" class={styles.link} onClick={() => props.opens.agent(agent().id)}>Open in the drawer</button>
          </div>
          <Show when={str(agent().preview)}>{text => <blockquote class={styles.quote}>{text()}</blockquote>}</Show>
        </div>}</Show>
        <p class={styles.legend}><button type="button" class={styles.link} onClick={() => setAll(!all())}>
          {all() ? 'Hide the full list' : `List all ${fmtNum(agents().length)} subagents`}</button></p>
        <Show when={all()}>
          <Rows label="Subagents" rows={agents()} identity={['id']} actionColumn="label"
            action={{ label: row => `Open ${row.label}`, run: row => props.opens.agent(row.id) }}
            columns={['label', ['agent_type', 'Type'], ['cost', 'Cost', 'usd'], 'requests', ['calls', 'Tool calls'], 'failed', 'edits',
              ['start', 'Started', 'timeSec'], ['tokens', 'Tokens']]} />
        </Show>
        <div class={styles.partHead}><h4>Fan-out timeline <span class={styles.muted}>· measured start and duration · at most {fmtNum(together().count)} ran at the same time</span></h4>
          <span class={styles.actions}>
            <button type="button" class={lanes() === 'costliest' ? styles.chipOn : styles.chip} onClick={() => setLanes('costliest')}>{SHOWN} costliest</button>
            <button type="button" class={lanes() === 'all' ? styles.chipOn : styles.chip} onClick={() => setLanes('all')}>All {fmtNum(agents().length)}</button>
          </span></div>
        <FanOut agents={lanes() === 'all' ? [...agents()].sort((a, b) => (a.start ?? 0) - (b.start ?? 0)) : agents().slice(0, SHOWN)}
          opens={props.opens} sessionCost={props.sessionCost} dense={lanes() === 'all'} />
        <p class={styles.legend}><i class={styles.swatchLane} /> one subagent, from its first to its last request · hover for its figures, click to open it</p>
      </>
    }}</Resource>
  </section>
}
