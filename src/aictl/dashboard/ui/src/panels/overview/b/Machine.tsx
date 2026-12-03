import { createMemo, createSignal, For, Show, untrack } from 'solid-js'
import type { JSX } from '@solidjs/web'
import type { BoardSeries, DetailMachine, DetailNodes, MachineLocal, MachinePipeline, TopicRuntimeAgent, TopicRuntimeProcess } from '../../../data/contract.gen'
import { fmtBps, fmtBytes, fmtDur, fmtN, fmtNum, fmtPct, stamp as reportTime, stampSec } from '../../../design/format'
import { nodeName, nodeTag } from '../../../data/nodeNames'
import { Icon } from '../../../ui/Icon'
import { InfoBadge, InfoFacts, type InfoFact } from '../../../ui/InfoCard'
import { Meter } from '../../../ui/Meter'
import { V2HoverCard } from '../../v2/V2Visuals'
import { Segmented } from '../../../ui/Segmented'
import { isStoredToolSelected } from '../../../data/toolScope'
import { SeriesView } from '../../kinds/Series'
import type { PanelProps, Read, Row } from '../../types'
import { buckets, field, health, machine, metric, processes, stamp } from '../b'
import { Bars, bins, Comparisons, severityLabel, severityTone, StatStrip, topRows, usable } from '../Summary'
import { healthNodePath } from '../../health/scopedHealth'
import { completeSum, coreBars, daemonReports, latestTotal, procTree, runningSessions, UNLISTED_SESSION } from './resources'
import { DataTable, detailRead, displayField, identity, join, Metrics, number, rowsFrom, scopedPath, scopeMatches, styles, text, toolName, View, withRows, type Entry } from './View'
import system from './system.module.css'

type ReportedMachine = Extract<DetailMachine, { hosts: unknown }>
const inScope = (ctx: PanelProps['ctx'], row: { node_id: string }) =>
  Boolean(row.node_id) && (ctx.scope() !== 'node' || row.node_id === ctx.nodeId())

function useMachine(ctx: PanelProps['ctx'], restrictTools = false) {
  const response = ctx.detail<DetailMachine>(() => {
    if (ctx.scope() === 'local') return
    const query = new URLSearchParams()
    const tools = restrictTools ? ctx.tools() : null
    if (tools) query.set('tool', tools.length ? tools.join(',') : '-')
    return scopedPath(ctx, 'machine', query)
  })
  const wrongScope = () => {
    const data = response()?.data
    return data && (!('hosts' in data) || !scopeMatches(ctx, data) ||
      data.hosts.some(row => !inScope(ctx, row)) || data.recorded_processes.some(row => !inScope(ctx, row)))
  }
  const data = () => {
    const value = response()?.data
    return value && 'hosts' in value && !wrongScope() ? value as ReportedMachine : undefined
  }
  return {
    data,
    result: (value: unknown) => wrongScope()
      ? { state: 'error', message: 'The server did not confirm the requested node scope.' } as const
      : detailRead(response(), value, ctx.paused()),
  }
}

function selectedProcesses(ctx: PanelProps['ctx'], read: Read) {
  return (read.value as TopicRuntimeProcess[] | undefined)?.filter(process =>
    process.present && isStoredToolSelected(process.tool, ctx.tools()))
}

export function ResourceHistory(props: PanelProps) {
  const { ctx, def } = untrack(() => props)
  const cpu = def.id === 'cpu'
  const source = def.sources[0]
  const history = createMemo(() => ctx.read(source))
  const data = () => history().value as BoardSeries['cpu'] | undefined
  const seriesIds = createMemo(() => Object.keys(data() ?? {}).sort(), {
    equals: (a, b) => a.length === b.length && a.every((id, index) => id === b[index]),
  })
  const live = createMemo(() => ctx.read(processes))
  const liveProcesses = createMemo(() => selectedProcesses(ctx, live()))
  const coresSource = { ...machine, path: 'cpu_per_core' }
  const coresRead = () => ctx.read(coresSource)
  const cores = createMemo(() => coreBars(coresRead().value as MachineLocal['cpu_per_core'] | undefined))
  const liveTotal = () => live().state === 'ready' || live().state === 'stale'
  const total = createMemo(() => {
    if (ctx.scope() === 'local' && liveTotal() && liveProcesses()?.length) {
      return completeSum(liveProcesses()!.map(row => cpu ? row.cpu_percent : row.memory_rss_bytes == null ? undefined : row.memory_rss_bytes / 1048576))
    }
    return data() ? latestTotal(data()!) : undefined
  })
  const liveReported = () => ctx.scope() === 'local' && liveTotal() && Boolean(liveProcesses()?.length)
  const metricLabel = () => liveReported() ? (live().state === 'stale' ? 'Last available total' : 'Current total') : 'Latest recorded total'
  const seriesKey = (id: string) => encodeURIComponent(id).replaceAll('.', '%2E')
  const columns = createMemo(() => seriesIds().map(id => ({
    ...def.columns[0], path: seriesKey(id), label: toolName(ctx, id),
  })))
  const series = () => ({
    ...history(), value: Object.fromEntries(seriesIds().map(id => [seriesKey(id), data()?.[id]])),
  })
  // The store leaves out CPU a daemon could not measure (aictl before the CPU fix stored 0 for every process).
  const measured = createMemo(() => !cpu || Object.values(data() ?? {}).some(values => Array.isArray(values) && values.some(value => value != null)))
  const unmeasured = 'CPU that a node’s aictl could not measure is left out, not drawn as 0: aictl versions before the CPU fix stored 0 for every process.'
  return <div class={styles.stack}>
    <p class={styles.note}>{ctx.scope() === 'local' ? '' : `Each line is one tool, summed over ${ctx.scope() === 'fleet' ? 'every node' : 'the selected node'}. `}
      History follows the Tool filter and time range, not project, model or status.
      {cpu ? '' : ' A line holds the processes aictl files under its tool; Processes counts the processes bound to each running session, which can include the app it runs in.'}
      {cpu && seriesIds().length && measured() ? ' CPU a node could not measure is left out, not drawn as 0.' : ''}</p>
    <Metrics ctx={ctx} columns={[{ ...def.columns[0], label: `${metricLabel()} across tools${ctx.scope() === 'fleet' ? ' and nodes' : ''}` }]}
      value={{ [def.columns[0].path]: total() }} />
    <Show when={seriesIds().length && measured()} fallback={
      <View result={() => history().state === 'ready' ? { state: 'empty' } : history()} retry={ctx.refresh}
        empty={seriesIds().length ? `No CPU was measured in this time range. ${unmeasured}` : def.empty} />
    }>
      <div class={styles.resourceChart}>
        <SeriesView panel={props} columns={columns} source={series} axis={() => ctx.read(buckets)} time select
          description={cpu ? 'CPU by tool over time. 100% is one full core.' : 'Resident memory by tool over time (MiB).'} />
      </div>
    </Show>
    {/* The core meters are this machine's live readings: they do not describe a node or the fleet. */}
    <Show when={cpu && ctx.scope() === 'local'}>
      <View result={() => cores() ? coresRead() : coresRead().state === 'ready' ? { state: 'unavailable' } : coresRead()}
        retry={ctx.refresh} empty="No whole-machine core samples.">
        <p>Whole machine, all programs: {cores()?.label}</p>
        <div class={styles.cores} role="group" aria-label="Whole-machine CPU cores">
          <For each={cores()?.list} keyed={core => core.i}>{core =>
            <label title={core().title}>Core {core().i}
              <Show when={number(core().value) != null} fallback={<span>Not available from this source</span>}>
                <meter min={0} max={100} value={core().value!} aria-valuetext={`${core().value}% busy`} />
              </Show>
            </label>}
          </For>
        </div>
      </View>
    </Show>
  </div>
}

function runtimeAgents(ctx: PanelProps['ctx']) {
  return ctx.read({ topic: 'runtime.agent' }).value as TopicRuntimeAgent[] | undefined
}

export function Alerts(props: PanelProps) {
  const { ctx, def } = untrack(() => props)
  const result = () => ctx.read(def.sources[0])
  const excluded = createMemo(() => new Set((runtimeAgents(ctx) ?? []).filter(agent => ctx.stopped(agent.session_id) || ctx.stopped(agent.id))
    .flatMap(agent => agent.pids ?? [])))
  const rows = createMemo(() => rowsFrom(((result().value ?? []) as MachineLocal['alerts']).flatMap(alert => {
    const pids = alert.pids ?? (alert.pid == null ? undefined : [alert.pid])
    const active = pids?.filter(pid => !excluded().has(pid))
    if (pids?.length && !active?.length) return []
    return [{ ...alert, pid_list: join(active), action: active?.length === pids?.length ? alert.action : undefined }]
  }), row => identity(row.kind, row.tool, row.pid, row.pids)))
  const reported = () => ctx.scope() === 'local' && usable(result()) && Array.isArray(result().value) ? rows() : undefined
  const severity = createMemo(() => reported() && bins(reported()!.map(({ row }) => row.severity), severityLabel, severityTone))
  return <div class={styles.stack}>
    <StatStrip label="Anomaly summary" items={[{ label: 'Process alerts', value: reported()?.length }]} />
    <Bars label="Alerts by severity" items={severity()} max={reported()?.length} />
    <View result={() => ctx.scope() !== 'local' ? { state: 'unavailable',
      message: 'Process anomalies are checked on this node only.' } : withRows(result(), rows())} retry={ctx.refresh} empty={def.empty}>
      <DataTable ctx={ctx} label={def.title} columns={def.columns} rows={rows()} action={{
        label: ({ row }) => row.action ? 'Copy command' : '',
        run: ({ row }) => { const command = text(row.action); if (command) ctx.copy(command) },
      }} />
    </View>
  </div>
}

type RuntimeNodes = Extract<DetailNodes, { view: 'runtime' }>
/** The node reports of the running sessions: `view=runtime` of the node list, in the board's scope. */
export function runtimeNodesPath(ctx: PanelProps['ctx']) {
  if (ctx.scope() === 'local') return
  const query = new URLSearchParams({ view: 'runtime', scope: ctx.scope() })
  if (ctx.scope() === 'node') {
    if (!ctx.nodeId()) return
    query.set('node_id', ctx.nodeId()!)
  }
  return '/api/board/nodes?' + query
}

const sessionColumns = [field('title', 'Session'), field('tool_label', 'Tool'), field('status', 'Activity'),
  stamp('started_at', 'Running since'), metric('cpu_percent', 'procs.tool.cpu_pct', 'CPU'),
  { ...metric('mem_mb', 'procs.tool.mem_rss', 'RAM'), scale: 1048576 }, field('pid_list', 'Process ids')]

/** In node and fleet scope: the sessions each node runs now, what they hold, and their recorded process ids. */
function FleetProcesses(props: PanelProps) {
  const ctx = untrack(() => props.ctx)
  const response = ctx.detail<DetailNodes>(() => runtimeNodesPath(ctx))
  const recorded = useMachine(ctx, true)
  const view = () => {
    const value = response()?.data
    if (!value || value.view !== 'runtime' || value.scope !== ctx.scope()) return
    return ctx.scope() === 'node' && value.rows.some(row => row.node_id !== ctx.nodeId()) ? undefined : value as RuntimeNodes
  }
  const model = createMemo(() => runningSessions(view()?.rows ?? [], recorded.data()?.recorded_processes ?? [],
    ctx.board('agents') ?? [], tool => isStoredToolSelected(tool, ctx.tools())))
  const [includeBackground, setIncludeBackground] = createSignal(false)
  const rows = createMemo(() => {
    const sessions = model().rows
    const backgroundIds = sessions.filter(row => row.title === UNLISTED_SESSION).map(row => row.open_id).sort()
    const ordinal = new Map(backgroundIds.map((id, i) => [id, i + 1]))
    return rowsFrom(sessions.map(row => ({
      ...row, background: ordinal.has(row.open_id), tool_label: toolName(ctx, row.tool),
      title: ordinal.has(row.open_id) ? (row.pid_list ? `Background session · PID ${row.pid_list.split(',')[0]}` :
        `Background session ${ordinal.get(row.open_id)}`) : row.title,
      status: !row.status || row.status.toLowerCase() === 'unknown' ? '—' : row.status,
      pid_list: row.pid_list ?? (recorded.data() ? 'None recorded' : undefined),
    })), row => row.open_id)
  })
  const background = createMemo(() => rows().filter(entry => entry.row.background))
  const shown = createMemo(() => [...rows().filter(entry => !entry.row.background), ...(includeBackground() ? background() : [])])
  const result = () => withRows(detailRead(response(), view()?.rows, ctx.paused()), rows())
  const cpuField = sessionColumns[4], ramField = sessionColumns[5]
  const label = ({ row }: Entry) => `${row.title} · ${nodeTag(String(row.node_id ?? ''))}`
  const cpu = createMemo(() => topRows(rows(), 'cpu_percent', label))
  const memory = createMemo(() => topRows(rows(), 'mem_mb', label))
  const held = (path: string, column: typeof cpuField) => {
    const total = completeSum(rows().map(({ row }) => (row as Row)[path]))
    return total == null ? undefined : displayField(ctx, column).format(total)
  }
  const reporting = () => view()?.rows.length
  return <div class={`${styles.stack} ${system.sessionsPanel}`}>
    <Show when={view()}><StatStrip label="Running sessions summary" items={[
      { label: 'Running sessions', value: rows().length },
      ...(reporting() ? [{ label: 'Nodes reporting now', value: `${reporting()! - model().silent.length} of ${reporting()}` }] : []),
      ...(held('cpu_percent', cpuField) ? [{ label: 'CPU held by these sessions', value: held('cpu_percent', cpuField) }] : []),
      // The processes bound to a session can include the app it runs in: more than the RAM panel's processes of each tool.
      ...(held('mem_mb', ramField) ? [{ label: 'Memory of the processes bound to these sessions', value: held('mem_mb', ramField) }] : []),
    ]} /></Show>
    <Show when={cpu()?.length || memory()?.length}>
      <Comparisons>
        <Show when={cpu()?.length}><Bars label="Top sessions by CPU" items={cpu()} format={displayField(ctx, cpuField).format} /></Show>
        <Show when={memory()?.length}><Bars label="Top sessions by memory" items={memory()} format={displayField(ctx, ramField).format} /></Show>
      </Comparisons>
    </Show>
    <View result={result} retry={ctx.refresh}
      empty={model().silent.length ? 'No node reports its running sessions.' : 'No node reports a running session for the selected tools.'}>
      <p class={styles.note}>Sessions reported running in the last five minutes, regardless of the selected time range.</p>
      <Show when={background().length > 0}><button class={system.disclosure} type="button" aria-expanded={includeBackground() ? 'true' : 'false'}
        onClick={() => setIncludeBackground(value => !value)}>
        {includeBackground() ? 'Hide' : 'Show'} {fmtNum(background().length)} background {background().length === 1 ? 'session' : 'sessions'}
        <span> · no matching board activity</span>
      </button></Show>
      <Show when={shown().length}><DataTable ctx={ctx} label="Running sessions" columns={sessionColumns} rows={shown()} pageSize={6}
        column={column => column.path === 'status' ? {
          render: entry => <span class={entry.row.status === '—' ? system.quiet : undefined} aria-hidden="true">{String(entry.row.status)}</span>,
          hint: ({ row }) => row.status === '—' ? 'Activity not reported' : undefined,
        } : {}} action={{
        label: ({ row }) => `Open ${row.title}`,
        run: ({ row }) => ctx.openAgent(String(row.open_id)),
      }} /></Show>
    </View>
    <Show when={model().silent.length}>
      <p class={styles.note}>Not reported by {model().silent.join(', ')}: that daemon sends no list of its running sessions.</p>
    </Show>
    <Show when={model().capped.length}>
      <p class={styles.note}>{model().capped.join(', ')} runs more sessions than its report lists; only the listed ones are shown.</p>
    </Show>
  </div>
}

export function Processes(props: PanelProps) {
  return <Show when={props.ctx.scope() === 'local'} fallback={<FleetProcesses {...props} />}><LocalProcesses {...props} /></Show>
}

function LocalProcesses(props: PanelProps) {
  const { ctx, def } = untrack(() => props)
  const [mode, setMode] = createSignal('list')
  const [selected, setSelected] = createSignal<string>()
  const [closed, setClosed] = createSignal(new Set<number>())
  const runtime = createMemo(() => ctx.read(processes))
  const info = createMemo(() => new Map(((ctx.read(def.sources[1]).value ?? []) as MachineLocal['processes']).map(row => [row.pid, row])))
  const historical = createMemo(() => new Map((ctx.board('agents') ?? []).filter(agent => !agent.placeholder)
    .flatMap(agent => [agent.id, agent.session_id].flatMap(id => id ? [[id, agent] as const] : []))))
  const liveOwners = createMemo(() => {
    const map = new Map<number, TopicRuntimeAgent | null>()
    for (const agent of runtimeAgents(ctx) ?? []) {
      for (const pid of agent.pids ?? []) map.set(pid, map.has(pid) ? null : agent)
    }
    return map
  })
  const samples = createMemo(() => selectedProcesses(ctx, runtime()))
  const localRows = createMemo(() => (samples() ?? []).map(process => {
    const extra = info().get(process.pid)
    const candidate = liveOwners().get(process.pid)
    const owner = (process.session_id ? historical().get(process.session_id) : undefined) ??
      (candidate ? historical().get(candidate.session_id) ?? historical().get(candidate.native_session_id ?? '') : undefined)
    const mem = number(process.memory_rss_bytes)
    return { ...extra, ...process, name: process.name ?? extra?.name, ppid: process.ppid ?? extra?.ppid,
      mem_mb: mem == null ? extra?.mem_mb : mem / 1048576, owner: owner?.title ?? candidate?.title,
      anomaly_text: extra?.anomalies?.length ? extra.anomalies.map(item => `${item.severity}: ${item.text}`).join('; ')
        : extra?.anomalies ? 'None reported' : undefined,
      owner_id: owner?.id }
  }))
  const tree = createMemo(() => procTree(localRows(), row => row.pid, row => row.ppid))
  const activeTree = createMemo(() => {
    const blocked = new Set<number>()
    return tree().flatMap(({ x, parent, children, depth }) => {
      if (closed().has(x.pid) || (parent != null && blocked.has(parent))) blocked.add(x.pid)
      return parent != null && blocked.has(parent) ? [] :
        [{ ...x, name: `${'↳ '.repeat(Math.min(depth, 8))}${x.name}`, children }]
    })
  })
  const rows = createMemo(() => rowsFrom(mode() === 'tree' ? activeTree() : localRows(), row => identity(row.pid, row.created_at)))
  const result = () => withRows(runtime(), rows())
  const samplesForRank = createMemo(() => samples() && rowsFrom(samples()!.map(process => {
    const extra = info().get(process.pid)
    const rss = number(process.memory_rss_bytes)
    return { ...process, name: process.name ?? extra?.name, mem_mb: rss == null ? extra?.mem_mb : rss / 1048576 }
  }), row => identity(row.pid, row.created_at)))
  const processLabel = ({ row }: Entry) => `${text(row.name) ?? 'Process'} · PID ${row.pid}`
  const memory = createMemo(() => topRows(samplesForRank(), 'mem_mb', processLabel))
  const cpu = createMemo(() => topRows(samplesForRank(), 'cpu_percent', processLabel))
  const cpuField = def.columns.find(column => column.path === 'cpu_percent')!
  const ramField = def.columns.find(column => column.path === 'mem_mb')!
  const selectedRow = createMemo(() => rows().find(entry => entry.id === selected())?.row as Row | undefined)
  const toggle = (pid: number) => setClosed(value => {
    const next = new Set(value)
    if (next.has(pid)) next.delete(pid)
    else next.add(pid)
    return next
  })
  return <div class={styles.stack}>
    <StatStrip label="Process summary" items={[{ label: 'Live processes', value: samples()?.length }]} />
    <Comparisons>
      <Bars label="Top processes by CPU" items={cpu()} format={displayField(ctx, cpuField).format} />
      <Bars label="Top processes by resident memory" items={memory()} format={displayField(ctx, ramField).format} />
    </Comparisons>
    <View result={result} retry={ctx.refresh} empty={def.empty}>
    <p class={styles.note}>Live processes. The time range does not apply.</p>
    <Segmented label="Show processes as" value={mode()} onChange={setMode}
      options={[{ id: 'list', label: 'List' }, { id: 'tree', label: 'Tree' }]} />
    <Show when={selectedRow()}>{row =>
      <div class={styles.actions} role="group" aria-label={`Actions for process ${row().pid}`}>
        <Show when={mode() === 'tree' && row().children}>
          <button type="button" aria-expanded={closed().has(Number(row().pid)) ? 'false' : 'true'}
            onClick={() => toggle(Number(row().pid))}>{closed().has(Number(row().pid)) ? 'Unfold children' : 'Fold children'}</button>
        </Show>
        <Show when={text(row().owner_id)}>{id =>
          <button type="button" onClick={() => ctx.openAgent(id())}>Open owner</button>}
        </Show>
        <Show when={text(row().cleanup_cmd)}>{command =>
          <button type="button" onClick={() => ctx.copy(command())}>Copy cleanup command</button>}
        </Show>
        <Show when={text(row().cmdline)}>{command => <p class={styles.previewPath}>{command()}</p>}</Show>
      </div>}
    </Show>
    <DataTable ctx={ctx} label={mode() === 'tree' ? 'Process tree' : def.title} columns={def.columns}
      rows={rows()} action={{
        label: ({ row }) => row.children || row.owner_id || row.cleanup_cmd || row.cmdline ? `Inspect process ${row.pid}` : '',
        run: ({ id }) => setSelected(value => value === id ? undefined : id),
      }} />
    </View>
  </div>
}

export function Traffic(props: PanelProps) {
  const local = () => props.ctx.scope() === 'local'
  const remote = useMachine(untrack(() => props.ctx))
  const live = () => props.ctx.read(props.def.sources[0])
  const rows = createMemo(() => local() ? rowsFrom(((live().value ?? []) as MachineLocal['monitor']['per_tool']).map(row => ({
    ...row, label: toolName(props.ctx, row.tool), workspace_list: join(row.workspaces),
  })), row => identity(row.tool)) : [])
  const hosts = () => remote.data()?.hosts
  const estimates = () => local() ? rows().some(({ row }) => number(row.est_tokens) != null) : hosts()?.some(host => host.ai_token_rate != null)
  return <View result={() => local() ? live() : remote.result(hosts())} retry={props.ctx.refresh} empty={props.def.empty}>
    <p class={styles.note}>{local() ? 'Live network and file measurements.' : 'Each node’s last whole-machine report, independent of the Tool filter and time range.'}
      {estimates() ? ' Token values are network estimates, not tool-reported counts.' : ''}</p>
    <Show when={local()} fallback={<div class={system.nodeGrid} aria-label="Machine reports" role="group">
      <For each={hosts()} keyed={host => host.node_id}>{host => <HostCard host={host()} />}</For>
    </div>}>
      <DataTable ctx={props.ctx} label={props.def.title} columns={props.def.columns} rows={rows()} />
    </Show>
  </View>
}

function NodeCard(props: {
  node: string; kind: 'Machine' | 'Daemon'; status: string; at?: number | null; facts: InfoFact[]; children: JSX.Element
}) {
  const state = () => props.status === 'reported' ? 'Current' : props.status === 'stale' ? 'Stale' : 'No current report'
  return <V2HoverCard class={system.nodeCard} title={`${props.kind} · ${nodeName(props.node)}`}
    time={props.at != null ? stampSec(props.at) : undefined} detail={<InfoFacts rows={[
      { label: 'Report', value: props.status === 'stale' ? 'Stale · older than five minutes' : state() }, ...props.facts,
    ]} />}>
    <header class={system.nodeHead}>
      <span class={system.nodeIcon}><Icon glyph={props.kind === 'Machine' ? 'resources' : 'health'} /></span>
      <strong>{nodeName(props.node)}</strong>
      <InfoBadge tone={props.status === 'reported' ? 'ok' : props.status === 'stale' ? 'warn' : 'neutral'}>{state()}</InfoBadge>
    </header>
    <Show when={props.at != null}><time class={system.reportTime} datetime={new Date(props.at! * 1000).toISOString()}>
      Last report · {reportTime(props.at, true)}</time></Show>
    {props.children}
  </V2HoverCard>
}

const fact = (label: string, value: number | string | null | undefined, unit = ''): InfoFact[] =>
  value == null ? [] : [{ label, value: `${typeof value === 'number' ? value.toLocaleString('en-US', { maximumSignificantDigits: 21 }) : value}${unit}`, mono: true }]

function HostCard(props: { host: ReportedMachine['hosts'][number] }) {
  const h = () => props.host
  const memory = () => {
    const used = fmtBytes(h().host_memory_used_mb! * 1048576)
    if (h().host_memory_total_mb == null) return used
    const total = fmtBytes(h().host_memory_total_mb! * 1048576)
    const [amount, unit] = used.split(' ')
    return `${total.endsWith(` ${unit}`) ? amount : used} / ${total}`
  }
  const net = () => [
    h().live_in_rate != null && `${fmtBps(h().live_in_rate)} ↓`,
    h().live_out_rate != null && `${fmtBps(h().live_out_rate)} ↑`,
  ].filter(Boolean).join(' · ')
  return <NodeCard kind="Machine" node={h().node_id} status={h().status} at={h().ts} facts={[
    ...fact('Machine CPU', h().host_cpu_percent, '%'), ...fact('Memory used', h().host_memory_used_mb, ' MiB'),
    ...fact('Memory capacity', h().host_memory_total_mb, ' MiB'), ...fact('Live sessions', h().live_sessions),
    ...fact('Active processes', h().active_processes), ...fact('Received', h().live_in_rate, ' B/s'),
    ...fact('Sent', h().live_out_rate, ' B/s'), ...fact('Estimated tokens per second', h().ai_token_rate),
    ...fact('Files', h().files),
  ]}>
    <div class={system.gauges}>
      <Show when={h().host_cpu_percent != null}><Meter compact label="CPU" max={100} value={h().host_cpu_percent} display={fmtPct(h().host_cpu_percent)} /></Show>
      <Show when={h().host_memory_used_mb != null}>
        <Show when={(h().host_memory_total_mb ?? 0) > 0} fallback={<span class={system.quiet}>Memory used · {memory()}</span>}>
          <Meter compact label="Memory" value={h().host_memory_used_mb} max={h().host_memory_total_mb!} display={memory()} />
        </Show>
      </Show>
    </div>
    <div class={system.badges}>
      <Show when={h().live_sessions != null}><InfoBadge>{fmtN(h().live_sessions)} live</InfoBadge></Show>
      <Show when={h().active_processes != null}><InfoBadge>{fmtN(h().active_processes)} procs</InfoBadge></Show>
      <Show when={net()}>{rate => <InfoBadge label={`Network: ${rate()}`}>{rate()}</InfoBadge>}</Show>
      <Show when={h().ai_token_rate != null}><InfoBadge>≈ {fmtN(h().ai_token_rate)} tokens/s</InfoBadge></Show>
    </div>
  </NodeCard>
}

const historyFields = [
  metric('history_live_bytes', 'board.self.history', 'Live history size'), metric('history_bytes', 'board.self.history', 'History on disk'),
  metric('history_limit_bytes', 'board.self.history', 'History size limit'), field('retention_days', 'Retention (days)'),
]
const streamFields = [field('connected_clients', 'Stream clients'), metric('snapshot_age_s', 'board.self.stream', 'Snapshot age')]

/** In node and fleet scope: each node's aictl daemon as its last health report states it. */
function FleetDaemons(props: PanelProps) {
  const ctx = untrack(() => props.ctx)
  const response = ctx.detail<DetailNodes>(() => healthNodePath(ctx.scope(), ctx.nodeId()))
  const view = () => {
    const value = response()?.data
    return value && value.view === 'health' && value.scope === props.ctx.scope() &&
      (props.ctx.scope() !== 'node' || value.rows.every(row => row.node_id === props.ctx.nodeId())) ? value : undefined
  }
  const rows = createMemo(() => (view()?.rows ?? []).flatMap(node => daemonReports([node]).map(row => ({ ...row, status: node.status }))))
  return <View result={() => withRows(detailRead(response(), view()?.rows, props.ctx.paused()), rows())} retry={props.ctx.refresh} empty={props.def.empty}>
    <p class={styles.note}>Each daemon’s last health report. Store counts are cumulative since start.</p>
    <div class={system.nodeGrid} role="group" aria-label="aictl on each node">
      <For each={rows()} keyed={row => row.node_id}>{row =>
        <NodeCard kind="Daemon" node={row().node_id} status={row().status} at={row().captured_at} facts={[
          ...fact('Daemon CPU', row().cpu, '%'), ...fact('Daemon RAM', row().rss, ' B'), ...fact('Threads', row().threads),
          ...fact('Running for', row().uptime_s, ' s'), ...fact('Store writer', row().writer), ...fact('Rows written', row().rows_sent),
          ...fact('Rows dropped', row().rows_dropped), ...fact('Ingest failures', row().ingest_failures),
        ]}>
          <div class={system.daemonMetrics}>
            <Show when={row().cpu != null}><span><small>CPU</small><strong>{fmtPct(row().cpu)}</strong></span></Show>
            <Show when={row().rss != null}><span><small>RAM</small><strong>{fmtBytes(row().rss)}</strong></span></Show>
            <Show when={row().threads != null}><span><small>Threads</small><strong>{fmtNum(row().threads)}</strong></span></Show>
            <Show when={row().uptime_s != null}><span><small>Running for</small><strong>{fmtDur(row().uptime_s)}</strong></span></Show>
          </div>
          <div class={system.badges}>
            <Show when={row().writer}>{writer => <InfoBadge tone={['ok', 'active'].includes(writer()) ? 'ok' :
              writer() === 'degraded' ? 'warn' : 'neutral'}>Store {writer()}</InfoBadge>}</Show>
            <Show when={row().rows_sent != null}><InfoBadge>{fmtN(row().rows_sent)} rows</InfoBadge></Show>
            <Show when={(row().rows_dropped ?? 0) > 0}><InfoBadge tone="warn">{fmtN(row().rows_dropped)} dropped</InfoBadge></Show>
            <Show when={(row().ingest_failures ?? 0) > 0}><InfoBadge tone="bad">{fmtN(row().ingest_failures)} ingest failures</InfoBadge></Show>
          </div>
        </NodeCard>}
      </For>
    </div>
  </View>
}

export function Daemon(props: PanelProps) {
  const { ctx, def } = untrack(() => props)
  const local = () => ctx.scope() === 'local'
  const read = () => ctx.read(def.sources[1])
  const self = () => ctx.board('self')
  const pipeline = () => read().value as MachinePipeline['self'] | undefined
  const stream = () => ctx.read({ ...health, path: 'pipeline.stream' })
  const helpers = createMemo(() => rowsFrom(self()?.children ?? [], row => identity(row.pid)))
  return <div class={styles.stack}>
    <div class={styles.actions}><button type="button" onClick={() => ctx.navigate({ screen: 'health' })}>Open aictl Health</button></div>
    <Show when={local()} fallback={<FleetDaemons {...props} />}>
      <View result={() => self() && read().state === 'unavailable' ? ctx.read(def.sources[0]) : read()} retry={ctx.refresh} empty={def.empty}>
        <Metrics fixed ctx={ctx} columns={def.columns} value={{ ...pipeline(), cpu: pipeline()?.cpu ?? self()?.cpu_percent,
          rss: pipeline()?.rss ?? self()?.memory_rss_bytes }} />
        <Metrics ctx={ctx} columns={historyFields} value={self()} />
        <Show when={helpers().length}>
          <DataTable ctx={ctx} label="aictl helper processes" rows={helpers()} columns={[field('name', 'Process'), field('pid', 'PID'),
            metric('cpu_percent', 'self.cpu_percent', 'CPU'), metric('memory_rss_bytes', 'self.memory_rss', 'RAM')]} />
        </Show>
      </View>
      <View result={stream} retry={ctx.refresh}><Metrics ctx={ctx} columns={streamFields} value={stream().value} /></View>
    </Show>
  </div>
}
