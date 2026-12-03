import { createMemo, createSignal, For, Show, untrack } from 'solid-js'
import type { JSX } from '@solidjs/web'
import type { BoardConfirms, BoardErrors, BoardRange, BoardTools, ToolDetailRow } from '../../../data/contract.gen'
import { Table } from '../../../ui/Table'
import type { Field } from '../../../ui/tableModel'
import { InfoBadge, InfoFacts } from '../../../ui/InfoCard'
import { V2HoverCard } from '../../v2/V2Visuals'
import { compactCount, exact, MetricRail } from '../../kinds/Stats'
import rail from '../../kinds/kinds.module.css'
import { Spark, sparkPoints } from '../../../ui/Spark'
import { at } from '../../data'
import Series from '../../kinds/Series'
import type { FieldRef, KeyedRow, PanelContext, PanelDef, PanelProps, ToolGroup } from '../../types'
import FoldTable from '../../kinds/FoldTable'
import { breakdown, field, metric, stamp } from '../b'
import { Bars, fileName, StatStrip, topRows, usable } from '../Summary'
import { boardFields, displayField, entries, type Entry, identity, number, rowsFrom, styles, text, View } from './View'
import { detailText, fmtN, fmtNum, projectName, tailPath, toolDetailLabel, toolDisplayName } from '../../../design/format'
import { completeSum } from './resources'

export const OUTSIDE_PROJECTS = 'Outside any project'
export const OUTSIDE_HINT = 'not under a known project folder, so in no row of Projects'

const PAGE = 10
type RowAction = { label: (entry: Entry) => string; run: (entry: Entry) => void }
/**
 * A table whose first column opens the row: its cell is the button, named in full for assistive
 * technology, so no separate action column cuts the label to "Open t…".
 */
export function LinkTable(props: {
  ctx: PanelContext; label: string; columns: readonly FieldRef[]; rows: readonly Entry[]; action?: RowAction
  hints?: Record<string, (entry: Entry) => string | undefined>
  render?: Record<string, (entry: Entry) => JSX.Element>
  format?: Record<string, NonNullable<Field<Entry>['format']>>
  defaultHidden?: readonly string[]
}) {
  const fields = createMemo(() => boardFields(props.ctx, props.columns, props.rows, column => ({
    ...column.path === props.columns[0]?.path && props.action ? { action: props.action } : {},
    ...props.hints?.[column.path] ? { hint: props.hints[column.path] } : {},
    ...props.format?.[column.path] ? { format: props.format[column.path] } : {},
    ...props.render?.[column.path] ? { render: props.render[column.path] } : {},
  })))
  // A board panel is not a scroll box: its table pages in the page's flow, so the panel takes the rows' height.
  return <Table label={props.label} fields={fields()} rows={props.rows} rowId={entry => entry.id} pageSize={PAGE}
    defaultHidden={props.defaultHidden} legacyKeys={{ hidden: `aictl-panel-columns-${props.label}` }} />
}

export function ToolCalls(props: PanelProps) {
  const ctx = untrack(() => props.ctx), def = untrack(() => props.def)
  const result = () => ctx.read(def.sources[0])
  const total = () => number(ctx.read(def.sources[1]).value)
  const range = () => ctx.read(def.sources[2]).value as BoardRange | undefined
  // The calls of each twelfth of the range are drawn as a trend; the cell's words give the peak, each point its own value.
  // Each tool folds its calls by detail (the program a command ran, the subagent type...): the tool row keeps the
  // tool's own totals, and its details, which add up to them, are listed under it.
  const rows = createMemo(() => entries(result(), ['name']).flatMap(entry => {
    const trend = Array.isArray(entry.row.trend) ? entry.row.trend.map(value => number(value) ?? null) : undefined
    const known = trend?.filter((value): value is number => value != null) ?? []
    const tool = String(entry.row.name ?? '')
    const details = toolGroups(entry.row.details)
    const server = entry.row.mcp_server === '' ? 'Unknown server' : entry.row.mcp_server
    const parent: KeyedRow = { ...entry, ...details.length ? { folded: true } : {}, row: { ...entry.row, tool, name: toolDisplayName(tool),
      mcp_server: server, trend_values: trend,
      trend: trend ? `Peak ${known.length ? fmtNum(Math.max(...known)) : 'n/a'} calls in one of ${trend.length} equal parts of the range` : undefined } }
    const calls = number(entry.row.calls) ?? 0
    return [parent, ...details.map((group): KeyedRow => ({
      id: identity(tool, group.kind, group.detail), parent: entry.id,
      row: { tool, group: { kind: group.kind, detail: group.detail }, name: detailText(group.kind, group.detail), mcp_server: server,
        calls: group.calls, failed: group.failed, fail_rate: group.calls ? group.failed / group.calls : null,
        p50_ms: group.p50_ms, p95_ms: group.p95_ms, max_ms: group.max_ms,
        hover: `${toolDetailLabel(tool, group.kind, group.detail)}: ${fmtNum(group.calls)} of the ${fmtNum(calls)} calls of ${
          toolDisplayName(tool)}, ${fmtNum(group.failed)} failed` },
    }))]
  }))
  const trendCell = ({ row }: Entry) => {
    const values = (row.trend_values ?? []) as (number | null)[]
    return <Spark values={values} points={sparkPoints(values, range(), fmtNum, 'calls')} />
  }
  const unnamed = () => {
    const calls = total()
    const tools = result().value as BoardTools | undefined
    if (calls == null || !Array.isArray(tools) || tools.some(tool => number(tool.calls) == null)) return
    return Math.max(0, calls - tools.reduce((sum, tool) => sum + tool.calls, 0))
  }
  const state = () => result().state === 'empty' && (unnamed() ?? 0) > 0 ? { state: 'ready' } as const : result()
  const top = createMemo(() => (Array.isArray(result().value) ? result().value as BoardTools : []).reduce<BoardTools[number] | undefined>(
    (best, item) => !best || item.calls > best.calls ? item : best, undefined))
  const rate = () => number(ctx.board('kpis')?.fail_rate)
  return <View result={state} retry={ctx.refresh} empty={def.empty}>
    <MetricRail label="Tool call totals" items={[
      { label: 'Total calls', value: total() },
      ...(rate() == null ? [] : [{ label: 'Failed', value: `${(rate()! * 100).toFixed(1)}%`, description: 'Share of all tool calls in this window that failed.' }]),
      ...(top() ? [{ label: 'Top tool', value: top()!.name, description: `${exact(top()!.calls)} calls` }] : []),
      ...(unnamed() ? [{ label: 'Calls without a tool name', value: unnamed() }] : []),
    ]} />
    <Show when={rows().length} fallback={<p>No named tool calls in this time.</p>}>
      <FoldTable label={def.title} rows={rows()} pageSize={PAGE} legacyKeys={{ hidden: `aictl-panel-columns-${def.title}` }}
        fields={boardFields(ctx, def.columns, rows(), column => ({
          ...column.path === 'trend' ? { render: trendCell, sortable: false } : {},
          ...column.path === 'name' ? { hint: ({ row }: Entry) => text(row.hover) ?? text(row.tool) } : {},
        }))}
        action={({ row }) => {
          const tool = text(row.tool)
          if (!tool) return
          const group = row.group as ToolGroup | undefined
          return group
            ? { label: `Open ${toolDetailLabel(tool, group.kind, group.detail)}: its calls only`, run: () => ctx.openDetail({ type: 'tool', name: tool, group }) }
            : { label: `Open tool ${toolDisplayName(tool)}`, run: () => ctx.openDetail({ type: 'tool', name: tool }) }
        }} />
      <p class={styles.note}>Unfold a tool for its calls by program, subagent type, skill, host or MCP action; these add up to the
        tool's calls. Open one for its calls only.</p>
    </Show>
  </View>
}

const toolAction = (ctx: PanelContext): RowAction => ({
  label: ({ row }) => `Open tool ${row.name}`,
  run: ({ row }) => { const name = text(row.name); if (name) ctx.openDetail({ type: 'tool', name }) },
})

/** A tool's groups of calls as the board lists them under it; none for a tool whose calls have no detail at all. */
export function toolGroups(details: unknown): readonly ToolDetailRow[] {
  const groups = Array.isArray(details) ? details as ToolDetailRow[] : []
  return groups.length === 1 && !groups[0].kind ? [] : groups
}

const pendingColumns = [field('name', 'Tool'), field('target', 'Target'), stamp('since_ts', 'Waiting since')]
const confirmTotals = [
  metric('asked', 'board.confirm.row', 'Asked you'),
  metric('auto', 'board.confirm.row', 'Auto approved'),
  metric('approved', 'board.confirm.row', 'You approved'),
  metric('denied', 'board.confirm.row', 'You denied'),
  metric('blocked', 'board.confirm.row', 'Blocked by a rule'),
  // Calls whose stored row carries no permission decision: with it the parts add up to the tool calls.
  metric('not_reported', 'board.confirm.row', 'Confirmation not reported'),
  field('p95_wait_s', 'p95 wait (s)'),
]

/** The totals the source reports, each as a label with its value; the rest are named once as not reported. */
export function reportedTotals(columns: readonly FieldRef[], value: unknown) {
  const shown = columns.filter(column => number(at(value, column.path)) != null)
  const missing = columns.filter(column => number(at(value, column.path)) == null).map(column => column.label ?? column.path)
  return { shown, missing }
}

export function Confirmations(props: PanelProps) {
  const ctx = untrack(() => props.ctx), def = untrack(() => props.def)
  const result = () => ctx.read(def.sources[0])
  const data = () => result().value as BoardConfirms | undefined
  const pending = createMemo(() => rowsFrom((data()?.pending ?? []).filter(item => !ctx.stopped(item.agent_id)),
    row => identity(row.agent_id, row.name, row.since_ts, row.target)))
  const tools = createMemo(() => rowsFrom(data()?.by_tool ?? [], row => identity(row.name)))
  const totals = createMemo(() => reportedTotals(confirmTotals, data()))
  const outcomes = [...confirmTotals.filter(f => ['auto', 'approved', 'denied', 'blocked'].includes(f.path)), field('other', 'Other')]
  const [expanded, setExpanded] = createSignal(false)
  const bars = createMemo(() => outcomes.flatMap(f => {
    const n = number(at(data(), f.path))
    return n && n > 0 ? [{ key: f.path, label: f.label!, n }] : []
  }))
  const reported = createMemo(() => tools().filter(({ row }) => [...outcomes.map(f => f.path), 'pending', 'asked']
    .some(k => (number(at(row, k)) ?? 0) > 0)))
  const unreported = createMemo(() => tools().filter(({ row }) => (number(row.not_reported) ?? 0) > 0))
  const active = () => bars().length || reported().length || pending().length || (data()?.asked ?? 0) > 0
  const n = () => number(data()?.not_reported)
  const recorded = () => (n() ?? 0) > 0 || ['asked', 'auto', 'approved', 'denied', 'blocked'].some(k => at(data(), k) === 0)
  const barTotal = () => bars().reduce((sum, item) => sum + item.n, 0)
  const unreportedCount = () => <V2HoverCard title="Confirmation not reported"
    detail={<InfoFacts rows={[{ label: 'Calls without a recorded decision', value: exact(n()!) }]} />}>
    <span class={rail.muted}>{compactCount(n()!)} calls did not report confirmation status</span>
  </V2HoverCard>
  return <View result={result} retry={ctx.refresh} empty={def.empty} reserveStaleSpace={false}>
    <Show when={active()} fallback={<div class={rail.confirmationNote}><strong>{recorded() ? 'No confirmation prompts recorded in this window' :
      'No confirmation decisions reported in this window'}</strong>
      <Show when={(n() ?? 0) > 0}><span aria-hidden="true">·</span>{unreportedCount()}</Show></div>}>
      <div class={rail.statusBars} role="group" aria-label="Confirmation outcomes">
        <For each={bars()}>{item => <V2HoverCard title={item.label} detail={<InfoFacts rows={[
          { label: 'Calls', value: exact(item.n) }, { label: 'Reported decisions', value: exact(barTotal()) },
        ]} />}>
          <dl class={rail.metric}><dt>{item.label}</dt><dd>{compactCount(item.n)}</dd></dl>
          <progress aria-label={item.label} value={item.n} max={barTotal()} data-status={item.key} />
        </V2HoverCard>}</For>
      </div>
      <MetricRail label="Confirmation requests" items={[
        ...(data()?.asked ? [{ label: 'Asked you', value: data()!.asked! }] : []),
        ...(data()?.p95_wait_s != null ? [{ label: 'p95 wait (s)', value: data()!.p95_wait_s! }] : []),
      ]} />
      <p class={styles.note}>A rule or hook can block a call without asking you.</p>
    </Show>
    <Show when={active() && (n() ?? 0) > 0}>{unreportedCount()}</Show>
    <Show when={active() && totals().missing.length}><p class={styles.note}>Not reported by this source: {totals().missing.join(', ')}.</p></Show>
    <Show when={pending().length}>
      <LinkTable ctx={ctx} label="Pending confirmations" columns={pendingColumns} rows={pending()} action={{
        label: ({ row }) => `Open waiting agent for ${row.name}`,
        run: ({ row }) => { const id = text(row.agent_id); if (id) ctx.openAgent(id, 'tools') },
      }} />
    </Show>
    <Show when={reported().length}>
      <LinkTable ctx={ctx} label={def.title} columns={def.columns.filter(f => f.path === 'name' ||
        reported().some(({ row }) => (number(at(row, f.path)) ?? 0) > 0))} rows={reported()} action={toolAction(ctx)} />
    </Show>
    <Show when={unreported().length}><details class={rail.confirmationDetails} onToggle={e => setExpanded(e.currentTarget.open)}><summary>Unreported counts by tool</summary>
      <Show when={expanded()}>
      <LinkTable ctx={ctx} label="Unreported confirmations by tool" columns={[field('name', 'Tool'), field('not_reported', 'Unreported calls')]}
        rows={unreported()} action={toolAction(ctx)} />
      </Show></details>
    </Show>
  </View>
}

const breakdownIds = {
  errors: ['key'], latency: ['what'], tests: ['project', 'command'],
} as const
const breakdownLabels = { errors: 'Grouped errors', latency: 'Duration distributions', tests: 'Test commands' }

export const NO_ERROR_TEXT = 'no error text recorded'
const httpWords: Record<string, string> = {
  400: 'bad request', 401: 'not authorized', 403: 'forbidden', 404: 'not found', 408: 'timed out', 413: 'request too large',
  429: 'rate limited', 500: 'server error', 502: 'bad gateway', 503: 'service unavailable', 504: 'gateway timeout',
  529: 'overloaded',
}
const words = (id: string) => {
  const text = id.replaceAll('_', ' ').replace(/\bapi\b/gi, 'API').trim()
  return text.charAt(0).toUpperCase() + text.slice(1)
}
// Markup a tool wraps its error in, such as <tool_use_error>, is not part of the reason.
const plain = (value: unknown) => typeof value === 'string' ? value.replace(/<\/?[A-Za-z_][\w-]*>/g, ' ').replace(/\s+/g, ' ').trim() : ''

/**
 * A grouped error in words: what failed (the tool by its name, or the model API) and why. The
 * grouping key (`tool:<name>:<text>` or `api:<type>:<status>`) stays in the row for the drawer.
 */
export function errorView(row: { key: string; kind?: string; sample?: string | null; label?: string }) {
  if (row.key.startsWith('api:')) {
    const [, type = '', status = ''] = row.key.split(':')
    const http = status ? `HTTP ${status}${httpWords[status] ? ` (${httpWords[status]})` : ''}` : ''
    return { source: 'Model API', reason: [type ? words(type) : 'API error', http].filter(Boolean).join(', ') }
  }
  const rest = row.key.startsWith('tool:') ? row.key.slice(5) : row.key
  const cut = rest.indexOf(':')
  const name = cut < 0 ? rest : rest.slice(0, cut)
  // A key whose text stands for lines that differ in their numbers is a group: its label names the group
  // ("non-zero exit, 6 codes"), where one failure's text ("Exit code 134") would name one of them.
  if (row.label && cut >= 0 && rest.slice(cut + 1).includes('#') && row.label.startsWith(`${name}: `)) {
    return { source: name || 'Unnamed tool', reason: row.label.slice(name.length + 2) }
  }
  return { source: name || 'Unnamed tool', reason: plain(row.sample) || plain(cut < 0 ? '' : rest.slice(cut + 1)) || NO_ERROR_TEXT }
}

export function HistoryBreakdown(props: PanelProps) {
  const ctx = untrack(() => props.ctx), def = untrack(() => props.def)
  const id = def.id as keyof typeof breakdown
  const chartDef: PanelDef = { ...def, columns: breakdown[id] }
  const result = () => ctx.read(def.sources[1])
  const rows = createMemo(() => {
    const read = result()
    const values = !Array.isArray(read.value) ? read.value
      : id === 'tests' ? read.value.map(row => ({ ...row, project: row.project ?? null }))
        : id === 'errors' ? read.value.map(row => ({ ...row, ...errorView(row) })) : read.value
    return entries({ ...read, value: values }, breakdownIds[id])
  })
  const piped = () => id === 'tests' ? number(ctx.read(def.sources[3]).value) : undefined
  const openError = (row: BoardErrors[number]) => ctx.openDetail({ type: 'error', key: row.key })
  const ratio = createMemo(() => {
    if (id !== 'tests') return
    const value = ctx.read(def.sources[0]).value
    const passed = at(value, 'passed'), failed = at(value, 'failed')
    if (!Array.isArray(passed) || !Array.isArray(failed) || passed.length !== failed.length) return
    const p = completeSum(passed), f = completeSum(failed)
    if (p == null || f == null) return
    const total = p + f
    if (total) return `${exact(p)} / ${exact(total)} passed · ${(p / total * 100).toFixed(1)}%`
  })
  return <div class={styles.stack}>
    <Show when={ratio()}>{badge => <header class={rail.testHeader} aria-label="Test outcomes"><InfoBadge tone="accent">{badge()}</InfoBadge></header>}</Show>
    <div class={id === 'tests' ? rail.testingChart : undefined}><Series {...props} def={chartDef} /></div>
    <Show when={(piped() ?? 0) > 0}>
      <p class={styles.note}>{fmtNum(piped())} passed runs use a pipe without pipefail. A failed test can count as passed.</p>
    </Show>
    <View result={result} retry={ctx.refresh} empty={def.empty}>
      <LinkTable ctx={ctx} label={breakdownLabels[id]} columns={def.columns} rows={rows()} action={id === 'errors' ? {
        label: ({ row }) => `Open failures of ${row.source}: ${row.reason}`,
        run: ({ row }) => openError(row as BoardErrors[number]),
      } : id === 'tests' ? testAction(ctx) : undefined} />
    </View>
  </div>
}

/** A test command is run in a project: its name shows the board, this panel included, for that project. A command
 *  run outside any project has nothing more to land on. */
const testAction = (ctx: PanelContext): RowAction => ({
  label: ({ row }) => text(row.project) ? `Show the board for project ${text(row.project)}` : '',
  run: ({ row }) => { const project = text(row.project); if (project) ctx.navigate({ project: [project] }) },
})

const fileAction = (ctx: PanelProps['ctx']): RowAction => ({
  label: ({ row }) => `Open file ${row.path}`,
  run: ({ row }) => {
    const path = text(row.path)
    if (path) ctx.openDetail({ type: 'file', path, record: text(row.record) ?? text(row.id) })
  },
})

export function Changes(props: PanelProps) {
  const ctx = untrack(() => props.ctx), def = untrack(() => props.def)
  const result = () => ctx.read(def.sources[0])
  const files = () => ctx.board('changes')?.files
  // A file under no known project is said to be so; the board never guesses its project from the session.
  const rows = createMemo(() => rowsFrom((files() ?? []).slice(0, 40).map(row => row.project ? row : { ...row, project: OUTSIDE_PROJECTS }),
    row => identity(row.node_id, row.record ?? row.path, row.project)))
  const totals = () => at(result().value, 'totals')
  const outside = () => at(totals(), 'outside_projects') as { files?: number; lines_added?: number | null; lines_removed?: number | null } | undefined
  const total = (key: string) => number(at(totals(), key))
  const signed = (value: number | undefined, minus: boolean) => value == null ? '—' : `${minus ? '−' : '+'}${compactCount(value)}`
  const diff = (key: string, minus: boolean) => (entry: Entry) => <InfoBadge tone={minus ? 'bad' : 'ok'}>{signed(number(entry.row[key]), minus)}</InfoBadge>
  const action = fileAction(ctx)
  return <View result={result} retry={ctx.refresh} empty={def.empty} reserveStaleSpace={false}>
    <Show when={totals()}><V2HoverCard title="Change summary" tone="change" class={rail.diffstat} detail={<InfoFacts rows={
      [['Files', 'files'], ['Edits', 'edits'], ['Lines added', 'lines_added'], ['Lines removed', 'lines_removed']].map(([label, key]) =>
        ({ label, value: total(key) == null ? 'Not reported' : exact(total(key)!) }))} />}>
      <span><strong>{total('files') == null ? '—' : compactCount(total('files')!)}</strong> files</span> ·
      <span><strong>{total('edits') == null ? '—' : compactCount(total('edits')!)}</strong> edits</span> ·
      <span class={rail.added}>{signed(total('lines_added'), false)}</span> / <span class={rail.removed}>{signed(total('lines_removed'), true)}</span>
      <Show when={total('lines_added') != null && total('lines_removed') != null && (total('lines_added')! + total('lines_removed')!) > 0}>
        <span class={rail.diffBar} aria-hidden="true"><i style={{ flex: total('lines_added') }} /><i style={{ flex: total('lines_removed') }} /></span>
      </Show>
    </V2HoverCard></Show>
    <Show when={outside()?.files}>{n => <p class={styles.note}>
      {OUTSIDE_PROJECTS}: {fmtN(n())} files
      {outside()?.lines_added != null ? `, +${fmtN(outside()!.lines_added!)}` : ''}
      {outside()?.lines_removed != null ? ` −${fmtN(outside()!.lines_removed!)}` : ''}
      {' '}({OUTSIDE_HINT})</p>}</Show>
      <Show when={(files()?.length ?? 0) > 40}><p class={styles.note}>Showing the first 40 reported files.</p></Show>
      <Show when={rows().length} fallback={<p>{files() ? def.empty : 'Files are not available from this source.'}</p>}>
        <div class={rail.fileTable}><LinkTable ctx={ctx} label="Changed files" columns={def.columns} rows={rows()}
          defaultHidden={['sessions', 'last_ts']}
          format={{ project: projectName }}
          hints={{ project: ({ row }) => row.project === OUTSIDE_PROJECTS ? `${OUTSIDE_PROJECTS}: ${OUTSIDE_HINT}.` : text(row.project) }}
          render={{ path: entry => <V2HoverCard title="Changed file" tone="change" tabIndex={-1}
            detail={<InfoFacts rows={[{ label: 'Full path', value: String(entry.row.path) }, { label: 'Project', value: String(entry.row.project) },
              { label: 'Lines added', value: entry.row.lines_added == null ? 'Not reported' : exact(Number(entry.row.lines_added)) },
              { label: 'Lines removed', value: entry.row.lines_removed == null ? 'Not reported' : exact(Number(entry.row.lines_removed)) }]} />}>
            <button type="button" class={rail.textLink} aria-label={action.label(entry)} onClick={() => action.run(entry)}>{tailPath(entry.row.path, 2)}</button>
          </V2HoverCard>, lines_added: diff('lines_added', false), lines_removed: diff('lines_removed', true) }} /></div>
      </Show>
  </View>
}

export function MemoryFiles(props: PanelProps) {
  const ctx = untrack(() => props.ctx), def = untrack(() => props.def)
  const result = () => ctx.read(def.sources[0])
  const agents = createMemo(() => new Map((ctx.board('agents') ?? []).map(agent => [agent.id, agent.title])))
  const rows = createMemo(() => entries(result(), ['path', 'declared_for']).map(entry => {
    const id = text(entry.row.changed_by)
    // Read only when a session's own record shows the load; else the file is only declared for a tool.
    const sessions = number(entry.row.loaded_sessions)
    const tools = Array.isArray(entry.row.loaded_by) ? entry.row.loaded_by.join(', ') : ''
    return { ...entry, row: { ...entry.row, editor: id ? agents().get(id) ?? id : undefined,
      loaded_text: sessions ? `${sessions} ${sessions === 1 ? 'session' : 'sessions'}${tools ? ` (${tools})` : ''}` : 'no load recorded' } }
  }))
  const reported = () => usable(result()) && Array.isArray(result().value) ? rows() : undefined
  const ranked = createMemo(() => topRows(reported(), 'tokens', ({ row }) => fileName(row.path)))
  return <div class={styles.stack}>
    <StatStrip label="Memory and instruction file summary" items={[{ label: 'Listed file records', value: reported()?.length }]} />
    <Bars label="Top listed files by tokens per call" items={ranked()} format={displayField(ctx, def.columns[3]).format} />
    <View result={result} retry={ctx.refresh} empty={def.empty}>
      <LinkTable ctx={ctx} label={def.title} columns={def.columns} rows={rows()} action={fileAction(ctx)} />
    </View>
  </div>
}
