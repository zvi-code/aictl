// @vitest-environment jsdom
// The board's presentation rules in fleet scope: a failed read in words (F2), tables that keep the column naming the
// row (F9), a trend drawn as a trend (F10), hovers with detail (F11), names that land on what they name, and one
// number and time format (F16).
import { flush } from 'solid-js'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { setNodes } from '../../src/data/nodeNames'
import { stamp } from '../../src/design/format'
import { roleRows } from '../../src/panels/overview/agentRows'
import { Coverage } from '../../src/panels/overview/b/Effects'
import { Changes, HistoryBreakdown, LinkTable, ToolCalls } from '../../src/panels/overview/b/History'
import Kpis from '../../src/panels/overview/Kpis'
import { overviewA } from '../../src/panels/overview/a'
import type { PanelContext, PanelDef, PanelProps } from '../../src/panels/types'
import { READING, sectionSummary } from '../../src/shell/railSummary'
import { errorParts } from '../../src/ui/errorParts'
import { PanelState } from '../../src/ui/PanelState'
import { sparkPoints } from '../../src/ui/Spark'
import { installDom, layoutHeaders, mount } from './dom'
import { def, pairs, panel } from './overviewPanel'

beforeEach(() => { installDom(); layoutHeaders() })

/** A board context whose board fields answer from `board`. */
function boardContext(scope: 'local' | 'fleet', _routes: Record<string, unknown>, board: Record<string, unknown> = {}) {
  const navigate = vi.fn()
  const ctx = {
    scope: () => scope, nodeId: () => null, tools: () => null, paused: () => false, revision: () => 0,
    filters: () => ({ projects: [], repos: [] }), refresh() {}, copy() {}, navigate, openAgent() {}, openDetail() {},
    metadata: () => undefined, board: (key: string) => board[key], stopped: () => false,
    detail: () => Object.assign(() => undefined, { retry() {} }),
    read: (source: { field?: string }) => source.field && board[source.field] !== undefined
      ? { state: 'ready', value: board[source.field] } : { state: 'unavailable' },
  } as unknown as PanelContext
  return { ctx, navigate }
}

const kusto = 'Kusto view board.kpis failed: (KustoServiceError) Query execution has exceeded the allowed limits (80DA0003): ' +
  'the query timed out after 00:01:00 (client request ID: aictl.board.kpis;4f0c2b1e-8d2a-4c1f-9e7a-0b1c2d3e4f50)'

describe('F2 · a failed read says why in words, with the full text and request id one click away', () => {
  // The panel's error display is shared (ui/errorParts.ts, PanelState); its own tests are in panel_state_error.test.tsx.
  it('turns the store text into a short summary and keeps the request id', () => {
    expect(errorParts(kusto)).toEqual({ summary: 'The board.kpis read failed (timed out).', full: kusto,
      requestId: 'aictl.board.kpis;4f0c2b1e-8d2a-4c1f-9e7a-0b1c2d3e4f50' })
  })

  it('shows the summary and Retry in the panel, and the full text in a disclosure', () => {
    const retry = vi.fn()
    const { host, dispose } = mount(() => <PanelState state="error" message={kusto} onRetry={retry} />)
    expect(host.querySelector('[role="alert"]')!.textContent).toBe('The board.kpis read failed (timed out).')
    const details = host.querySelector('details')!
    expect(details.hasAttribute('open')).toBe(false)
    expect(details.textContent).toContain('80DA0003')
    expect(details.textContent).toContain('Client request ID: aictl.board.kpis;4f0c2b1e')
    ;[...host.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === 'Retry')!.click()
    expect(retry).toHaveBeenCalled()
    dispose()
  })
})

const changeRow = (node: string, path: string) => ({ path, project: '/repo', node_id: node, record: path, lines_added: 2,
  lines_removed: 0, edits: 1, sessions: 1, last_ts: 1_800_000_000 })

describe('F9 · a table keeps the column that names the row', () => {
  beforeEach(() => { setNodes('desk-1', ['desk-1', 'cpc-2']); flush() })
  const headers = (host: Element) => Array.from(host.querySelectorAll('thead th')).map(th => th.getAttribute('data-col'))

  it('shows a file by its last folders and name, the full path on hover', () => {
    const path = '/Users/someone/Library/Application Support/Code/User/prompts/review.prompt.mjs'
    const { props } = panel('changesT', { scope: 'fleet', reads: [{ state: 'ready', value: { totals: { files: 1 } } }],
      board: { changes: { files: [changeRow('desk-1', path)] } } })
    const { host, dispose } = mount(() => <Changes {...props} />)
    const cell = host.querySelector('tbody td[data-col="path"]')!
    expect(cell.querySelector('button')?.textContent).toBe('…/prompts/review.prompt.mjs')
    expect(cell.getAttribute('title')).toBe(path)
    expect(cell.querySelector('[dir="ltr"]')).toBeNull()
    dispose()
  })

  it('leaves the Node column out when one node reports, and names the nodes, never "[0]", when several do', () => {
    const one = panel('changesT', { scope: 'fleet', reads: [{ state: 'ready', value: { totals: { files: 2 } } }],
      board: { changes: { files: [changeRow('desk-1', '/repo/a.ts'), changeRow('desk-1', '/repo/b.ts')] } } })
    const single = mount(() => <Changes {...one.props} />)
    expect(headers(single.host)).not.toContain('node_id')
    single.dispose()

    const two = panel('changesT', { scope: 'fleet', reads: [{ state: 'ready', value: { totals: { files: 2 } } }],
      board: { changes: { files: [changeRow('desk-1', '/repo/a.ts'), changeRow('cpc-2', '/repo/b.ts')] } } })
    const several = mount(() => <Changes {...two.props} />)
    expect(headers(several.host)[0]).toBe('node_id')
    const nodes = Array.from(several.host.querySelectorAll('tbody td[data-col="node_id"]'))
    expect(nodes.map(cell => cell.textContent).sort()).toEqual(['cpc-2', 'desk-1'])
    expect(nodes.map(cell => cell.getAttribute('title')).sort()).toEqual(['Node [0] desk-1', 'Node [1] cpc-2'])
    several.dispose()
  })

  it('keeps each tool\'s full name over its column, even when the tools share a first word', () => {
    const exact = { state: 'Exact', why: 'The tool’s own records state this.' }
    const guess = { state: 'Estimate', why: 'Computed by aictl.' }
    const tools = [['copilot-cli', 'Copilot CLI'], ['copilot-desktop', 'Copilot Desktop'], ['copilot-vscode', 'Copilot VS Code']]
    const coverage = { notes: [], rows: [{ key: 'cost', label: 'Cost', cells: Object.fromEntries(tools.map(([id], i) => [id, i ? exact : guess])) }] }
    const { ctx } = boardContext('fleet', {}, { coverage, options: { tools: tools.map(([id, label]) => ({ id, label, agents: 1 })) } })
    const coverageDef = def('coverage')
    const { host, dispose } = mount(() => <Coverage ctx={ctx} def={coverageDef} {...({} as Omit<PanelProps, 'ctx' | 'def'>)} />)
    expect(tools.map(([id]) => host.querySelector(`thead th[data-col="${id}"]`)?.textContent)).toEqual(
      tools.map(([, label]) => expect.stringContaining(label)))
    dispose()
  })

  it('pages a board table in the page flow instead of a scroll box of its own', () => {
    const rows = Array.from({ length: 12 }, (_, i) => ({ id: String(i), row: { name: `tool-${i}` } }))
    const { ctx } = boardContext('local', {})
    const { host, dispose } = mount(() => <LinkTable ctx={ctx} label="Tools" columns={[{ path: 'name', label: 'Tool' }]} rows={rows} />)
    expect(host.querySelectorAll('tbody tr')).toHaveLength(10)
    expect(host.querySelector('[aria-label="Tools pages"]')).not.toBeNull()
    dispose()
  })
})

describe('F10 · Tool calls draws its trend and keeps its totals apart', () => {
  const range = { since: 1_800_000_000, until: 1_800_000_000 + 12 * 3600, bucket_s: 3600, bucket_starts: [], partial_bucket: null }
  const tools = [{ name: 'Bash', mcp_server: null, calls: 11_671, failed: 3, fail_rate: 0.0003, p50_ms: 10, p95_ms: 90, max_ms: 900,
    avg_output_bytes: 100, trend: [0, 445, 11_226, 0, 0, 0, 0, 0, 0, 0, 0, null] }]

  it('draws calls by bucket as a trend with a hover per bucket, not a list of numbers', () => {
    const { props } = panel('toolCalls', { reads: [{ state: 'ready', value: tools }, { state: 'ready', value: 175_419 }, { state: 'ready', value: range }] })
    const { host, dispose } = mount(() => <ToolCalls {...props} />)
    const cell = host.querySelector('tbody td[data-col="trend"]')!
    expect(cell.textContent).not.toContain('0, 445')
    const points = Array.from(cell.querySelectorAll('svg[data-spark] rect title')).map(title => title.textContent)
    expect(points).toHaveLength(12)
    expect(points[2]).toBe(`${stamp(range.since + 2 * 3600, true)} – ${stamp(range.since + 3 * 3600, true)}: 11,226 calls`)
    expect(points[11]).toContain('n/a calls')
    expect(pairs(host, 'Tool call totals')).toEqual([['Total calls', '175.4 K'], ['Top tool', 'Bash'], ['Calls without a tool name', '163.7 K']])
    dispose()
  })

  it('folds each tool\'s calls by program under the tool, adding up to it, and opens the tool kept to one program', () => {
    const groups = [{ kind: 'program', detail: 'git', calls: 8_000, failed: 1, total_ms: null, p50_ms: 10, p95_ms: 50, max_ms: 90 },
      { kind: 'program', detail: 'dotnet', calls: 3_670, failed: 2, total_ms: null, p50_ms: 900, p95_ms: 9_000, max_ms: 9_900 },
      { kind: 'program', detail: '', calls: 1, failed: 0, total_ms: null, p50_ms: null, p95_ms: null, max_ms: null }]
    const read = [{ ...tools[0], calls: 11_671, details: groups },
      { name: 'Read', mcp_server: null, calls: 40, failed: 0, fail_rate: 0, p50_ms: 1, p95_ms: 2, max_ms: 3, avg_output_bytes: 1, trend: [],
        details: [{ kind: '', detail: '', calls: 40, failed: 0, total_ms: null, p50_ms: 1, p95_ms: 2, max_ms: 3 }] }]
    const opened: unknown[] = []
    const { props } = panel('toolCalls', { reads: [{ state: 'ready', value: read }, { state: 'ready', value: 11_711 }, { state: 'ready', value: range }] })
    const { host, dispose } = mount(() => <ToolCalls {...props} ctx={{ ...props.ctx, openDetail: (detail: unknown) => opened.push(detail) }} />)
    const names = () => Array.from(host.querySelectorAll('tbody td[data-col="name"]')).map(cell => cell.textContent?.replace(/^[▸▾]/, ''))
    // Folded: the tool rows only; a tool whose calls name nothing (Read) has nothing to unfold.
    expect(names()).toEqual(['Bash', 'Read'])
    expect(host.querySelectorAll('tbody button[aria-expanded]')).toHaveLength(1)
    host.querySelector<HTMLButtonElement>('tbody button[aria-expanded]')!.click(); flush()
    expect(names()).toEqual(['Bash', 'git', 'dotnet', 'no command recorded', 'Read'])
    const calls = Array.from(host.querySelectorAll('tbody td[data-col="calls"]')).map(cell => Number(cell.textContent?.replace(/,/g, '')))
    expect(calls[1] + calls[2] + calls[3]).toBe(calls[0])
    const dotnet = host.querySelectorAll('tbody tr')[2]
    expect(dotnet.querySelector('td[data-col="name"]')?.getAttribute('title')).toContain('Bash › dotnet: 3,670 of the 11,671 calls of Bash, 2 failed')
    dotnet.querySelector<HTMLButtonElement>('td[data-col="name"] button:not([aria-expanded])')!.click(); flush()
    expect(opened).toEqual([{ type: 'tool', name: 'Bash', group: { kind: 'program', detail: 'dotnet' } }])
    dispose()
  })

  it('names each point of a trend over the range, or by its part when the range is unknown', () => {
    expect(sparkPoints([1, 2], undefined, String)).toEqual(['Part 1 of 2: 1', 'Part 2 of 2: 2'])
  })
})

describe('F11 · hover gives the detail', () => {
  it('shows compact totals, with the exact count, trend change and source on keyboard focus', () => {
    const { ctx } = boardContext('fleet', {}, { kpis: { tokens: 3_420_000_123, cached_share: .936, spark: { tokens: [100, 150] } } })
    const { host, dispose } = mount(() => <Kpis ctx={ctx} def={overviewA.find(d => d.id === 'kpis')!} params={{}} />)
    const tile = host.querySelector('[data-metric="tokens"]')!
    expect(host.querySelectorAll('[data-metric]')).toHaveLength(6)
    expect(tile.querySelector('dl')!.textContent).toBe('Tokens3.42 B93.6% cached')
    tile.querySelector<HTMLElement>('[role="button"]')!.focus(); flush()
    const tip = tile.querySelector('[role="tooltip"]')!
    expect(tip.textContent).toContain('3,420,000,123')
    expect(tip.textContent).toContain('100 → 150 (+50)')
    expect(tip.textContent).toContain('Board history · tokens')
    dispose()
  })

  it('gives a board cell its column, its value as shown and what the column means', () => {
    const rows = [{ id: 'a', row: { name: 'Bash', calls: 1234 } }]
    const { ctx } = boardContext('local', {})
    const described = { ...ctx, metadata: (key: string) => key === 'board.kpi.tool_calls'
      ? { unit: 'count', description: 'Tool calls in the range.' } : undefined } as PanelContext
    const { host, dispose } = mount(() => <LinkTable ctx={described} label="Calls"
      columns={[{ path: 'name', label: 'Tool' }, { path: 'calls', label: 'Calls', datapoint: 'board.kpi.tool_calls' }]} rows={rows} />)
    expect(host.querySelector('tbody td[data-col="calls"]')!.getAttribute('title')).toBe('Calls: 1,234\nTool calls in the range.')
    expect(host.querySelector('tbody td[data-col="name"]')!.getAttribute('title')).toBe('Tool: Bash')
    dispose()
  })
})

describe('F15 · the rail reads while a section is still to come', () => {
  it('says the figures are being read, not n/a, until their section answers', () => {
    const board = (kpis: unknown) => ((field: string) => field === 'kpis' ? kpis : undefined) as never
    expect(sectionSummary('tools', board({ messages: 3, tokens: 9 }))).toBe(READING)
    expect(sectionSummary('tools', board({ tool_calls: 1200, fail_rate: 0.1 }))).toBe('1.2 k · 10% err')
    // A figure the source reports as missing is n/a, not being read.
    expect(sectionSummary('tools', board({ tool_calls: null, fail_rate: null }))).toBe('n/a · n/a err')
  })
})

describe('F16 · counts in sentences use the shared formatters', () => {
  it('writes the passed runs of a pipe with a thousands separator, and a test command shows its project', () => {
    const tests = [{ command: 'pytest test/', full_command: 'pytest test/ -q', command_lines: 1, runs: 5000, failed: 2,
      median_ms: 1000, state: 'passed', last_ts: 1_800_000_000, project: '/repo' }]
    const { props } = panel('tests', { reads: [{ state: 'unavailable' }, { state: 'ready', value: tests }, { state: 'unavailable' },
      { state: 'ready', value: 4206 }] })
    const navigate = vi.fn()
    const ctx = { ...props.ctx, navigate } as PanelContext
    const { host, dispose } = mount(() => <HistoryBreakdown {...props} ctx={ctx} params={{}} />)
    expect(host.textContent).toContain('4,206 passed runs use a pipe without pipefail')
    const command = host.querySelector<HTMLButtonElement>('tbody td[data-col="command"] button')!
    expect(command.textContent).toBe('pytest test/')
    command.click()
    expect(navigate).toHaveBeenCalledWith({ project: ['/repo'] })
    dispose()
  })
})

describe('Names that land on what they name', () => {
  it('opens the agents table from a kind of agent', () => {
    const jump = vi.fn()
    const ctx = { jump, read: () => ({ state: 'ready', value: [] }) } as unknown as PanelContext
    const options = roleRows({ ctx, def: { sources: [{ field: 'by_role' }] } as unknown as PanelDef, params: {} })
    const action = options.action({ id: 'main', row: { kind: 'Main agents' } })!
    expect(action.label).toContain('Main agents')
    action.run()
    expect(jump).toHaveBeenCalledWith('agents')
    expect(options.action({ id: 'x', row: {} })).toBeUndefined()
  })
})
