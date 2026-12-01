import { createMemo, createSignal, For, Show, untrack } from 'solid-js'
import type { BoardAgentRow, DetailSessionTeam } from '../../data/contract.gen'
import { fmtDur, fmtMoney, fmtMs, fmtNum, fmtPct, fmtUsd, stampSec } from '../../design/format'
import { Meter } from '../../ui/Meter'
import { PanelState } from '../../ui/PanelState'
import { varyingColumns, sharedValues } from '../columnModel'
import { indent, treeOrder } from '../hierarchy'
import { SummaryTable, type SummaryColumn } from '../SummaryTable'
import { labelOf, openAgent, Resource, Rows, Section, sessionPath, Stats, type TabProps } from '../shared'
import { durationOf, modelOf, roleGroups, sessionCost, sumOf, type RoleGroup } from '../teamModel'
import { ModelLink } from '../NameLink'
import { modelPatch } from '../../shell/links'
import { nextAddress } from '../../shell/viewState'
import styles from '../drawer.module.css'
import summary from '../summary.module.css'

type SubagentRow = BoardAgentRow & { model?: string; duration_ms?: number }

// The token columns show a compact count; the exact count is the hover text.
const tokenColumns = ['input', 'cache_read', 'cache_write', 'output'] as const
const exact = (key: string) => (row: SubagentRow) => {
  const value = (row as Record<string, unknown>)[key]
  return typeof value === 'number' ? `${fmtNum(value)} tokens` : undefined
}
const columns: readonly (readonly [string, string, ('usd' | 'number' | 'ms' | 'timeSec')?])[] = [['title', 'Subagent'], ['cost_usd', 'Cost', 'usd'], ['failures', 'Failures', 'number'], ['tool_calls', 'Tool calls', 'number'],
  ['duration_ms', 'Duration', 'ms'], ['started_at', 'Started', 'timeSec'], ['status', 'Status'], ['model', 'Model'],
  ['input', 'Input, cache excluded', 'number'], ['cache_read', 'Cache read', 'number'], ['cache_write', 'Cache write', 'number'],
  ['output', 'Output', 'number']]

/** One role per row: its count, model, cost against the session, tool calls, failures and how long its subagents ran. */
function RoleTable(props: { groups: RoleGroup[]; session: number | null; selected?: string; onSelect: (role: string) => void }) {
  const scale = () => Math.max(0, ...props.groups.map(group => group.max ?? 0))
  const place = (seconds: number) => `${scale() > 0 ? seconds / scale() * 100 : 0}%`
  const share = (cost: number | null) => cost != null && props.session ? cost / props.session * 100 : undefined
  const columns: SummaryColumn<RoleGroup>[] = [
    // The role reads as what it is, a control: a click lists the role's subagents below.
    { id: 'role', label: 'Role', cell: group => <button type="button" class={styles.nameLink} data-role={group.role}
      aria-pressed={props.selected === group.role ? 'true' : 'false'} title={`List the ${fmtNum(group.agents.length)} subagents of ${group.role}`}
      onClick={event => { event.stopPropagation(); props.onSelect(group.role) }}>{group.role}</button> },
    { id: 'agents', label: 'Agents', numeric: true, cell: group => fmtNum(group.agents.length) },
    { id: 'model', label: 'Model', title: group => group.models.join(', ') || undefined,
      cell: group => group.models.length > 1 ? `${group.models.length} models` : group.models[0] ? <ModelLink model={group.models[0]} /> : undefined },
    { id: 'cost', label: 'Cost, share of session', cell: group => group.cost == null ? undefined : <div class={summary.share}>
      <span class={summary.track}><Show when={share(group.cost)}>{pct =>
        <span class={summary.fill} style={{ 'inline-size': `${Math.min(100, pct())}%` }} />}</Show></span>
      <span>{fmtUsd(group.cost)}{share(group.cost) == null ? '' : ` · ${fmtPct(share(group.cost))}`}</span>
    </div>, title: group => group.cost == null ? undefined
      : `${fmtMoney(group.cost)}${share(group.cost) == null ? '' : ` · ${fmtPct(share(group.cost))} of ${fmtMoney(props.session)}`}` },
    { id: 'tool_calls', label: 'Tool calls', numeric: true, cell: group => group.toolCalls == null ? undefined : fmtNum(group.toolCalls) },
    { id: 'failures', label: 'Failures', numeric: true, cell: group => group.failures == null ? undefined : fmtNum(group.failures),
      title: group => `${fmtNum(group.agents.filter(agent => (agent.failures ?? 0) > 0).length)} of ${fmtNum(group.agents.length)} subagents had a failure` },
    { id: 'duration', label: 'Duration, median · max', cell: group => group.median == null ? undefined : <div class={summary.spread}>
      <span>{fmtDur(group.median)} · {fmtDur(group.max)}</span>
      <span class={summary.strip} aria-hidden="true">
        <For each={group.durations}>{seconds => <span class={summary.dot} style={{ 'inset-inline-start': place(seconds) }} />}</For>
        <span class={summary.tick} style={{ 'inset-inline-start': place(group.median) }} />
      </span>
    </div>, title: group => group.median == null ? undefined
      : `${fmtNum(group.durations.length)} subagents: median ${fmtDur(group.median)}, max ${fmtDur(group.max)}` },
  ]
  return <>
    <SummaryTable label="Subagents by role" rows={props.groups} key={group => group.role} columns={columns}
      selected={props.selected} onSelect={role => props.onSelect(role)} />
    <p class={summary.legend}>
      <span><i class={summary.swatch} />Cost as a share of the session cost, {fmtMoney(props.session)}</span>
      <span><i class={summary.swatchDot} />One subagent's duration, on one scale from 0 to {fmtDur(scale())} for every role</span>
      <span><i class={summary.swatchTick} />Median</span>
    </p>
  </>
}

function Subagents(props: { tab: TabProps; subagents: BoardAgentRow[]; agent?: BoardAgentRow }) {
  const groups = createMemo(() => roleGroups(props.subagents))
  const [picked, pick] = createSignal<string>()
  // A session whose subagents share one role lists them at once.
  const selected = () => picked() ?? (groups().length === 1 ? groups()[0].role : undefined)
  const group = () => groups().find(item => item.role === selected())
  const rows = createMemo((): SubagentRow[] => (group()?.agents ?? []).map(agent => {
    const seconds = durationOf(agent)
    return { ...agent, model: modelOf(agent), duration_ms: seconds == null ? undefined : seconds * 1000 }
  }))
  const shown = () => varyingColumns(columns, rows(), ['title'])
  // What every subagent of the role holds is said once, in place of a column.
  const fixed = () => sharedValues(rows(), Object.fromEntries(columns.filter(column => column[0] !== 'title')
    .map(column => [column[0], column[1]])), (key, value) => {
    const format = columns.find(column => column[0] === key)?.[2]
    return typeof value !== 'number' ? String(value) : format === 'usd' ? fmtUsd(value) : format === 'ms' ? fmtMs(value)
      : format === 'timeSec' ? stampSec(value) : fmtNum(value)
  })
  const cost = () => sumOf(props.subagents.map(agent => agent.cost_usd))
  return <Section title="Subagents">
    <Stats items={[{ label: 'Subagents', value: props.subagents.length }, { label: 'Roles', value: groups().length },
      { label: 'Subagent cost', value: cost() == null ? undefined : fmtUsd(cost()), detail: sessionCost(props.agent, props.subagents) == null ? undefined : `of ${fmtUsd(sessionCost(props.agent, props.subagents))} for the session` },
      { label: 'Tool calls', value: sumOf(props.subagents.map(agent => agent.tool_calls)) },
      { label: 'Failures', value: sumOf(props.subagents.map(agent => agent.failures)) }]} />
    <RoleTable groups={groups()} session={sessionCost(props.agent, props.subagents)} selected={selected()}
      onSelect={role => pick(old => old === role ? undefined : role)} />
    <Show when={group()} fallback={<p class={styles.muted}>Choose a role to list its subagents.</p>}>{value => <Section title={`${value().role} · ${fmtNum(value().agents.length)} subagents, costliest first`}>
      <Show when={fixed().length}><p class={summary.shared}>Every one: <For each={fixed()}>{item => <span>{item.label} <b>{item.value}</b></span>}</For></p></Show>
      <Rows label={`${value().role} subagents`} rows={rows()} identity={['id']} columns={shown()} actionColumn="title"
        action={{ label: row => `Open ${row.title}`, run: row => openAgent(props.tab, row.id, 'overview') }}
        columnActions={{ model: { label: row => row.model ? `Model ${row.model}: open the board filtered to it in a new browser tab` : '',
          run: row => { if (row.model) window.open(nextAddress(modelPatch(row.model)), '_blank', 'noopener') } } }}
        hints={Object.fromEntries(tokenColumns.map(key => [key, exact(key)]))} />
    </Section>}</Show>
  </Section>
}

export default function Team(props: TabProps) {
  const ctx = untrack(() => props.shell.ctx)
  const raw = ctx.detail<DetailSessionTeam>(createMemo(() => ctx.scope() === 'local' ? sessionPath(props, '/api/session-stats') : undefined))
  const team = Object.assign(createMemo(() => {
    const state = raw()
    return state?.status === 'error' && 'status' in Object(state.error) && (state.error as {status?: number}).status === 404
      ? { ...state, status: 'ready' as const, data: { error: 'session not found' }, error: null } : state
  }), { retry: raw.retry })
  // Hooks report a team; a session no hook reported on says nothing about one.
  const hooked = () => (props.detail()?.data?.sources?.hooks ?? 0) > 0
  const observed = () => {
    const reply = team()?.data
    return reply && 'agents' in reply && reply.agents.length ? reply : undefined
  }
  return <>
    <Resource read={props.detail}>{data => <Show when={data().subagents?.length} fallback={<Section title="Subagents">
      <Rows label="Subagents" rows={data().subagents} identity={['id']} columns={['title']} empty="This session started no subagents." />
    </Section>}>
      <Subagents tab={props} subagents={data().subagents} agent={data().agent} />
    </Show>}</Resource>
    <Show when={observed() || hooked()}>
      <Show when={ctx.scope() === 'local' && props.session()} fallback={<PanelState state="unavailable"
        message="Live task status is not available from this source." />}>
        <Resource read={team} part>{() => <Show when={observed()} fallback={<PanelState state="empty" message="This session has no hook-reported team." />}>{value => <>
          <Section title="Hook-reported team">
            <Stats items={[{ label: 'Agents', value: value().agents.length }, { label: 'Tasks', value: value().tasks.length }]} />
            <Rows label="Team agents" rows={treeOrder(value().agents.slice().sort((a, b) => (a.started_at ?? 0) - (b.started_at ?? 0)),
              row => row.agent_id, row => row.parent_agent_id).map(({ row, depth }) => ({ ...row, agent: indent(row.agent_type || row.agent_id, depth) }))}
              identity={['agent_id']} columns={['agent', ['parent_agent_id', 'Parent agent'], 'model', 'relationship', 'task', 'state',
                'input_tokens', 'output_tokens', 'tool_calls', 'duration_s']} />
          </Section>
          <Section title="Tasks">
            <div class={styles.stats}><For each={['pending', 'active', 'done']}>{state => {
              const tasks = () => value().tasks.filter(row => (row.state || 'pending') === state)
              return <div class={styles.stack}>
                <Meter label={labelOf(state)} value={tasks().length} max={Math.max(1, value().tasks.length)} tone={state === 'done' ? 'positive' : 'neutral'} />
                <Rows label={`${labelOf(state)} tasks`} rows={tasks()} identity={['task_id']}
                  columns={['name', 'agent_id', ['created_at', 'Created', 'time']]} empty="No tasks." />
              </div>
            }}</For></div>
          </Section>
        </>}</Show>}</Resource>
      </Show>
    </Show>
  </>
}
