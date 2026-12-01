import { createMemo, Show } from 'solid-js'
import type { DetailAgent, ToolDetailRow } from '../../data/contract.gen'
import { detailText, fmtBytes, fmtMs, fmtN, fmtPct, fmtTimes, mcpServerName, stampSec, toolDetailLabel, toolDisplayName } from '../../design/format'
import { Bars, type BarRow } from '../../panels/insights/Bars'
import { Meter } from '../../ui/Meter'
import { PanelState } from '../../ui/PanelState'
import { Table } from '../../ui/Table'
import type { Field } from '../../ui/tableModel'
import { openAgent, Resource, Rows, rowId, Section, Stats, type TabProps } from '../shared'
import { listPages, MoreRows } from '../listPages'
import { callCounts, FAR_ABOVE_MEDIAN, namedCalls, relativeTarget, spread, telling } from '../toolCallsModel'
import { mcpTotals } from '../toolModel'

type ToolRow = DetailAgent['tool_totals'][number]
type CallRow = DetailAgent['tool_calls'][number]

/** The tools drawn as bars: the busiest ones; the table below lists every tool. */
const BARS = 12

const count = (value: string | number | boolean) => typeof value === 'number' ? fmtN(value) : String(value)
const ms = (value: string | number | boolean) => typeof value === 'number' ? fmtMs(value) : String(value)
const bytes = (value: string | number | boolean) => typeof value === 'number' ? fmtBytes(value) : String(value)
const times = (value: string | number | boolean) => typeof value === 'number' ? fmtTimes(value) : String(value)
const spreadHover = (row: ToolRow) =>
  `${fmtN(row.calls)} calls · P50 ${fmtMs(row.p50_ms)} · P95 ${fmtMs(row.p95_ms)} · slowest ${fmtMs(row.max_ms)}`

/** One group of one tool's calls: its program, subagent type, skill or host (design/format.ts callDetail). */
export type GroupRow = ToolDetailRow & { tool: string; tool_calls: number; label: string }

/** Every group of every tool, busiest first; a tool whose calls have no detail is one group of its own. */
export function groupRows(tools: readonly ToolRow[]): GroupRow[] {
  return tools.flatMap(tool => (tool.details?.length ? tool.details : [{ kind: '', detail: '', calls: tool.calls, failed: tool.failed,
    total_ms: tool.total_ms, p50_ms: tool.p50_ms, p95_ms: tool.p95_ms, max_ms: tool.max_ms }])
    .map(group => ({ ...group, tool: tool.name, tool_calls: tool.calls, label: toolDetailLabel(tool.name, group.kind, group.detail) })))
    .sort((a, b) => b.calls - a.calls || a.label.localeCompare(b.label))
}

export default function Tools(props: TabProps) {
  const openTool = (name: string) => props.shell.open({ type: 'tool', name })
  const openGroup = (row: GroupRow) => props.shell.open(row.kind
    ? { type: 'tool', name: row.tool, group: { kind: row.kind, detail: row.detail } } : { type: 'tool', name: row.tool })
  // The server lists the newest 200 calls; the older ones are read page by page.
  const pages = listPages(props, 'tool_calls', createMemo(() => props.detail()?.data?.tool_calls),
    createMemo(() => props.detail()?.data?.pages?.tool_calls))
  const calls = createMemo(() => namedCalls(pages.rows()))
  return <Resource read={props.detail}>{data => {
    const counts = createMemo(() => callCounts({ ...data(), tool_calls: calls() }))
    const servers = createMemo(() => mcpTotals(data().tool_totals))
    const tools = createMemo(() => data().tool_totals?.slice().sort((a, b) => b.calls - a.calls || a.name.localeCompare(b.name)))
    // The list is the newest calls only; the total says how many calls the session made.
    const shown = () => {
      const { calls, listed } = counts()
      return calls != null && listed != null && listed < calls ? { listed, calls } : undefined
    }
    const toolFields = (): Field<ToolRow>[] => [
      { id: 'name', label: 'Name', read: row => row.name, format: value => toolDisplayName(value),
        action: { label: row => `Open tool ${toolDisplayName(row.name)}: its calls, failures and sessions`, run: row => openTool(row.name) } },
      { id: 'mcp_server', label: 'MCP server', read: row => row.mcp_server == null ? 'built-in' : mcpServerName(row.mcp_server), hint: row => row.mcp_server ?? undefined,
        action: { label: row => row.mcp_server ? `Open MCP server ${mcpServerName(row.mcp_server)}` : undefined, run: row => { if (row.mcp_server) props.shell.open({ type: 'mcp', name: row.mcp_server }) } } },
      { id: 'calls', label: 'Calls', read: row => row.calls, format: count },
      { id: 'failed', label: 'Failed', read: row => row.failed, format: count },
      { id: 'total_ms', label: 'Total time', read: row => row.total_ms, format: ms },
      { id: 'p50_ms', label: 'P50', read: row => row.p50_ms, format: ms },
      { id: 'p95_ms', label: 'P95', read: row => row.p95_ms, format: ms },
      { id: 'max_ms', label: 'Slowest', read: row => row.max_ms, format: ms },
      { id: 'spread', label: 'Slowest ÷ P50', title: `The slowest call as a multiple of the median call; ${fmtN(FAR_ABOVE_MEDIAN)}× or more is marked`,
        read: row => spread(row).max, format: value => `${times(value)}${typeof value === 'number' && value >= FAR_ABOVE_MEDIAN ? ' ▲' : ''}`,
        hint: spreadHover },
      { id: 'input_bytes', label: 'Input', read: row => row.input_bytes, format: bytes },
      { id: 'output_bytes', label: 'Output', read: row => row.output_bytes, format: bytes },
      { id: 'max_output_bytes', label: 'Largest output', read: row => row.max_output_bytes, format: bytes },
    ]
    const root = () => data().agent?.project
    const callFields = (): Field<CallRow>[] => [
      { id: 'ts', label: 'Time', read: row => row.ts, format: value => typeof value === 'number' ? stampSec(value) : String(value) },
      { id: 'agent', label: 'Agent', read: row => row.agent ?? undefined, hint: row => row.agent_id,
        action: { label: row => row.agent_id && row.agent_id !== props.entry.id ? `Open agent ${row.agent ?? row.agent_id}` : undefined,
          run: row => openAgent(props, row.agent_id ?? '', 'overview') } },
      { id: 'name', label: 'Name', read: row => row.name, format: value => toolDisplayName(value),
        action: { label: row => `Open tool ${toolDisplayName(row.name)}: its calls, failures and sessions`, run: row => openTool(row.name) } },
      { id: 'target', label: 'Target', read: row => relativeTarget(row.target, root()) || undefined, hint: row => row.target || undefined },
      { id: 'duration_ms', label: 'Duration', read: row => row.duration_ms, format: ms },
      { id: 'input_bytes', label: 'Input', read: row => row.input_bytes, format: bytes },
      { id: 'output_bytes', label: 'Output', read: row => row.output_bytes, format: bytes },
      // A failed call is marked; a call that succeeded leaves the cell empty.
      { id: 'failed', label: 'Failed', read: row => row.failed ? '✕ Failed' : '', hint: row => row.failed ? 'The call returned an error.' : 'The call succeeded.' },
      { id: 'confirm', label: 'Confirm', read: row => row.confirm ?? undefined },
    ]
    // The calls by tool and detail ("Bash › git"): every group of every tool, busiest first; they add up to the tools'.
    const groups = createMemo(() => groupRows(tools() ?? []))
    const callBars = createMemo((): BarRow[] => groups().slice(0, BARS).map(row => ({
      key: row.label, label: row.label, title: `${row.label}: ${fmtN(row.calls)} of the ${fmtN(row.tool_calls)} calls of ${toolDisplayName(row.tool)}, ${fmtN(row.failed)} failed`,
      open: { label: `Open ${row.label}: its calls only`, run: () => openGroup(row) },
      total: `${fmtN(row.calls)}${row.failed ? ` · ${fmtN(row.failed)} failed` : ''}`,
      parts: [
        { key: 'ok', label: 'Succeeded', value: row.calls - row.failed, text: fmtN(row.calls - row.failed), tone: 0,
          hover: `${row.label}: ${fmtN(row.calls - row.failed)} of ${fmtN(row.calls)} calls succeeded` },
        { key: 'failed', label: 'Failed', value: row.failed, text: fmtN(row.failed), tone: 8,
          hover: `${row.label}: ${fmtN(row.failed)} of ${fmtN(row.calls)} calls failed (${fmtPct(row.failed / Math.max(1, row.calls) * 100)})` },
      ],
    })))
    const groupFields = (): Field<GroupRow>[] => [
      { id: 'tool', label: 'Tool', read: row => toolDisplayName(row.tool), hint: row => `${row.tool}: ${fmtN(row.tool_calls)} calls in all`,
        action: { label: row => `Open tool ${toolDisplayName(row.tool)}: its calls, failures and sessions`, run: row => openTool(row.tool) } },
      { id: 'detail', label: 'Program, agent, skill or host', read: row => detailText(row.kind, row.detail),
        hint: row => `${row.label}: ${fmtN(row.calls)} of the ${fmtN(row.tool_calls)} calls of ${toolDisplayName(row.tool)}`,
        action: { label: row => `Open ${row.label}: its calls only`, run: openGroup } },
      { id: 'calls', label: 'Calls', read: row => row.calls, format: count },
      { id: 'share', label: 'Share of the tool', read: row => row.tool_calls ? row.calls / row.tool_calls * 100 : undefined,
        format: value => typeof value === 'number' ? fmtPct(value) : String(value) },
      { id: 'failed', label: 'Failed', read: row => row.failed, format: count },
      { id: 'total_ms', label: 'Total time', read: row => row.total_ms, format: ms },
      { id: 'p50_ms', label: 'P50', read: row => row.p50_ms, format: ms },
      { id: 'p95_ms', label: 'P95', read: row => row.p95_ms, format: ms },
      { id: 'max_ms', label: 'Slowest', read: row => row.max_ms, format: ms },
    ]
    const timeBars = createMemo((): BarRow[] => (tools() ?? []).filter(row => row.total_ms != null)
      .sort((a, b) => (b.total_ms ?? 0) - (a.total_ms ?? 0)).slice(0, BARS).map(row => {
        const far = spread(row)
        return {
          key: row.name, label: toolDisplayName(row.name), title: spreadHover(row),
          sub: far.far ? `▲ ${[far.p95 != null && `P95 ${fmtTimes(far.p95)}`, far.max != null && `slowest ${fmtTimes(far.max)}`]
            .filter(Boolean).join(' · ')} the P50` : undefined,
          open: { label: `Open tool ${toolDisplayName(row.name)}: its calls, failures and sessions`, run: () => openTool(row.name) },
          total: fmtMs(row.total_ms),
          parts: [{ key: 'time', label: 'Total time', value: row.total_ms, text: fmtMs(row.total_ms), tone: 1,
            hover: `${toolDisplayName(row.name)}: ${fmtMs(row.total_ms)} in all · ${spreadHover(row)}` }],
        }
      }))
    const sum = (key: 'calls' | 'failed' | 'total_ms') => (tools() ?? []).reduce((total, row) => total + (row[key] ?? 0), 0)
    const of = (rows: readonly unknown[]) => (tools()?.length ?? 0) > rows.length ? `, ${fmtN(rows.length)} busiest of ${fmtN(tools()!.length)} tools` : ''
    return <>
      <Section title="Tool calls">
        <Stats items={[
          { label: 'Calls', value: counts().calls },
          { label: 'Failed', value: counts().failed, detail: counts().failed != null && counts().calls
            ? `${fmtPct(counts().failed! / counts().calls! * 100)} of the session's calls` : undefined },
        ]} />
        <Meter label="Failed calls" value={counts().failed} max={Math.max(1, counts().calls ?? 0)} tone="danger"
          display={`${fmtN(counts().failed)} of ${fmtN(counts().calls)}`} />
        <Show when={data().agent?.pending}><p role="status">Confirmation pending. Answer in the tool that requested it.</p></Show>
        <Bars name="tool-calls" title={`Calls by tool and program${groups().length > callBars().length
          ? `, ${fmtN(callBars().length)} busiest of ${fmtN(groups().length)}` : ''}`} axis="Calls, one scale from 0 to the busiest" rows={callBars()}
          legend={[{ label: `Succeeded ${fmtN(sum('calls') - sum('failed'))}`, tone: 0 }, { label: `Failed ${fmtN(sum('failed'))}`, tone: 8 }]} />
        <Bars name="tool-time" title={`Total time by tool${of(timeBars())}`}
          axis={`Recorded run time, one scale from 0 to the longest; ▲ marks a P95 or slowest call ${fmtN(FAR_ABOVE_MEDIAN)}× the P50 or more`}
          rows={timeBars()} legend={[{ label: `Total time ${fmtMs(sum('total_ms'))}`, tone: 1 }]} />
        <Show when={tools()} fallback={<PanelState state="unavailable" />}>{rows =>
          <Table label="Calls by tool" rows={rows()} fields={telling(toolFields(), rows())} rowId={row => rowId(row.mcp_server, row.name)} />
        }</Show>
        <Show when={groups().some(row => row.kind)}>
          <Table label="Calls by tool and program" rows={groups()} fields={groupFields()} rowId={row => rowId(row.tool, row.kind, row.detail)} />
        </Show>
      </Section>
      <Show when={servers()?.length}>
        <Section title="MCP server totals"><Rows label="MCP server totals" rows={servers()?.map(row => ({ ...row, name: mcpServerName(row.server) }))}
          identity={['server']} actionColumn="name" hints={{ name: row => row.server }}
          action={{ label: row => `Open MCP server ${row.name}`, run: row => props.shell.open({ type: 'mcp', name: row.server }) }}
          columns={[['name', 'Server'], 'calls', 'failed', ['total_ms', 'Recorded run time'], ['input', 'Recorded input', 'bytes'],
            ['output', 'Recorded output', 'bytes'], ['partial', 'Some times or sizes unavailable']]} /></Section>
      </Show>
      <Section title={shown() == null ? 'Individual calls' : `Individual calls · newest ${fmtN(shown()!.listed)} of ${fmtN(shown()!.calls)} shown`}>
        <Show when={data().tool_calls && calls()} fallback={<PanelState state="unavailable" />}>{rows =>
          <Table label="Individual calls" rows={rows()} fields={telling(callFields(), rows())}
            rowId={row => rowId(row.ts, row.agent_id, row.name, row.target)} />
        }</Show>
        <MoreRows pages={pages} noun="calls" total={counts().calls} />
      </Section>
    </>
  }}</Resource>
}
