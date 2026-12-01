import { createEffect, createMemo, createSignal, For, Show, untrack } from 'solid-js'
import { fmtDur, fmtMoney, fmtNum, fmtPct, fmtUsd, stampSec } from '../../design/format'
import { dataOf, type Investigation as Stored } from '../../drawer/investigationModel'
import { Resource } from '../../drawer/shared'
import type { PanelContext } from '../types'
import { Scatter } from './charts'
import { Figure, useCards, type Card } from './HoverCard'
import type { Opens } from './Investigations'
import { maxConcurrent, num, percentile, shortAgent, str, type Fields } from './model'
import { useItems } from './Report'
import styles from './investigations.module.css'

const LANES = 12
type Agent = Fields & { id: string; label: string; start?: number; end?: number; duration?: number; cost?: number; tokens?: number; modelName: string }

const spread = (values: number[], format: (value: number) => string) =>
  `median ${format(percentile(values, 0.5) ?? 0)} · p90 ${format(percentile(values, 0.9) ?? 0)} · max ${format(Math.max(0, ...values))}`

function agentsOf(items: readonly { agent_id?: string; name: string; detail: Fields }[]): Agent[] {
  return items.map(item => {
    const detail = item.detail
    const start = num(detail.first_ts) ?? num(detail.started_ts), end = num(detail.last_ts)
    const tokens = ['input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_creation_tokens'].reduce((sum, field) => sum + (num(detail[field]) ?? 0), 0)
    return { ...detail, id: item.agent_id || str(detail.agent_id), label: item.name, start, end,
      duration: num(detail.duration_s) ?? (start != null && end != null ? end - start : undefined), cost: num(detail.cost_usd),
      tokens: num(detail.tokens) ?? (tokens || undefined), modelName: str(detail.model) || ((detail.models as string[] | undefined)?.[0] ?? 'no model recorded') }
  }).sort((a, b) => (b.cost ?? 0) - (a.cost ?? 0))
}

function agentCard(agent: Agent, opens: Opens, sessionCost?: number): () => Card {
  const steps = Array.isArray(agent.steps) ? (agent.steps as Fields[]).map(step => `${str(step.label)} ${fmtNum(num(step.count))}`).join(' → ') : ''
  return () => ({
    title: agent.label || agent.id, value: fmtMoney(agent.cost),
    definition: `Subagent ${agent.id}${str(agent.agent_type) ? `, type ${str(agent.agent_type)}` : ''}, ${agent.modelName}.`,
    facts: [['Started · ended', `${stampSec(agent.start)} · ${stampSec(agent.end)}`], ['Duration', fmtDur(agent.duration)],
      ['Requests · tool calls · failed', `${fmtNum(num(agent.requests))} · ${fmtNum(num(agent.calls))} · ${fmtNum(num(agent.failed))}`],
      ['Reads · edits · tests', `${fmtNum(num(agent.reads))} · ${fmtNum(num(agent.edits))} · ${fmtNum(num(agent.tests))}`],
      ['Tokens', fmtNum(agent.tokens)], ['Share of the session cost', sessionCost ? fmtPct(100 * (agent.cost ?? 0) / sessionCost) : 'not recorded'],
      ...(num(agent.parent_turn) != null ? [['Started in turn', String(num(agent.parent_turn))] as [string, string]] : []),
      ...(agent.structured_result === undefined ? [] : [['Returned a result', agent.structured_result ? 'yes' : 'no'] as [string, string]]),
      ...(str(agent.in_commit) ? [['A commit after its writes', str(agent.in_commit).slice(0, 10)] as [string, string]] : []),
      ...(steps ? [['Its steps', steps] as [string, string]] : [])],
    rows: { kind: 'requests', agent: agent.id },
    open: { label: 'Open the subagent in the drawer', run: () => opens.agent(agent.id) },
  })
}

/** One lane per subagent from its first to its last request, on the session's time; every subagent draws thin rows.
 * Each lane shows its card on hover and opens the subagent on a click. */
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
            <span class={styles.laneName} style={left() + width() > 70 ? { 'inset-inline-end': `${100 - left() + 0.5}%` } : { 'inset-inline-start': `${left() + width() + 0.5}%` }}>
              {agent.label || shortAgent(agent.id)} · {fmtUsd(agent.cost)}</span>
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
  const [lanes, setLanes] = createSignal<'costliest' | 'all'>('costliest')
  const cards = useCards()
  return <section class={styles.part} aria-label="Subagents">
    <div class={styles.partHead}><h3>Subagents <span class={styles.muted}>· {fmtNum(num(data().subagents))} started · whole session</span></h3>
      <span class={styles.muted}>every dot and lane opens its subagent</span></div>
    <Resource read={read} what="the subagents" part>{answer => {
      const agents = createMemo(() => agentsOf(answer().items ?? []))
      // The rows behind any figure of the page name a subagent by its description, not by its id.
      createEffect(agents, list => { cards?.nameAgents(new Map(list.filter(agent => agent.label).map(agent => [agent.id, agent.label]))) })
      const costs = () => agents().map(agent => agent.cost ?? 0)
      const requests = () => agents().map(agent => num(agent.requests) ?? 0)
      const durations = () => agents().flatMap(agent => agent.duration == null ? [] : [agent.duration])
      const together = createMemo(() => maxConcurrent(agents().flatMap(agent => agent.start != null && agent.end != null ? [{ start: agent.start, end: agent.end }] : [])))
      const total = () => costs().reduce((sum, cost) => sum + cost, 0)
      const models = createMemo(() => {
        const counts = new Map<string, number>()
        for (const agent of agents()) counts.set(agent.modelName, (counts.get(agent.modelName) ?? 0) + 1)
        return [...counts].sort((a, b) => b[1] - a[1]).map(([model]) => model)
      })
      const tile = (title: string, value: string, definition: string, facts: [string, string][] = []) => (): Card => ({ title, value, definition, facts })
      return <>
        <div class={styles.tiles}>
          <Figure class={styles.tile} card={tile('Subagents', fmtNum(agents().length), 'Subagents of the session, every depth.',
            [['Completed', fmtNum(num(data().completed))]])}>
            <b>{fmtNum(agents().length)}</b><span>subagents · {fmtNum(num(data().completed))} completed</span></Figure>
          <Figure class={styles.tile} card={tile('Their cost', fmtMoney(total()), 'Sum of cost_usd of every subagent’s priced requests.',
            [['Share of the session', props.sessionCost ? fmtPct(100 * total() / props.sessionCost) : 'not recorded'], ['Session cost', fmtMoney(props.sessionCost)]])}>
            <b>{fmtUsd(total())}</b><span>their cost{props.sessionCost ? ` · ${fmtPct(100 * total() / props.sessionCost)} of the session` : ''}</span></Figure>
          <Figure class={styles.tile} card={tile('Cost per subagent', fmtMoney(percentile(costs(), 0.5)), 'Nearest-rank percentiles of the cost of one subagent.',
            [['Spread', spread(costs(), fmtMoney)]])}>
            <b>{fmtUsd(percentile(costs(), 0.5))}</b><span>cost, median · p90 {fmtUsd(percentile(costs(), 0.9))} · max {fmtUsd(Math.max(0, ...costs()))}</span></Figure>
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
        <h4>Cost by duration <span class={styles.muted}>· a dot per subagent · its colour its model</span></h4>
        <Scatter rows={agents()} x={agent => agent.duration} y={agent => agent.cost} size={agent => num(agent.requests) ?? 1}
          group={agent => models().indexOf(agent.modelName)} groups={models()} xLabel="duration" yLabel="cost"
          xFormat={value => fmtDur(value)} yFormat={value => fmtUsd(value)} card={agent => agentCard(agent, props.opens, props.sessionCost)}
          label={agent => `${agent.label || agent.id}: ${fmtUsd(agent.cost)} in ${fmtDur(agent.duration)}`} />
        <div class={styles.partHead}><h4>Fan-out <span class={styles.muted}>· measured start and duration · at most {fmtNum(together().count)} ran at the same time</span></h4>
          <span class={styles.actions}>
            <button type="button" class={lanes() === 'costliest' ? styles.chipOn : styles.chip} onClick={() => setLanes('costliest')}>{LANES} costliest</button>
            <button type="button" class={lanes() === 'all' ? styles.chipOn : styles.chip} onClick={() => setLanes('all')}>All {fmtNum(agents().length)}</button>
          </span></div>
        <FanOut agents={lanes() === 'all' ? [...agents()].sort((a, b) => (a.start ?? 0) - (b.start ?? 0)) : agents().slice(0, LANES)}
          opens={props.opens} sessionCost={props.sessionCost} dense={lanes() === 'all'} />
        <p class={styles.legend}><i class={styles.swatchLane} /> one subagent, from its first to its last request · hover for its figures and steps, click to open it</p>
      </>
    }}</Resource>
  </section>
}
