import { describe, expect, it } from 'vitest'
import type { DetailAgent, FlowSummary } from '../src/data/contract.gen'
import { sessionFolders, TOP_FOLDER, UNINDEXED_FOLDER } from '../src/drawer/artifactModel'
import { changeFigures, testFigures } from '../src/drawer/changeFigures'
import { curveOf, withFreed } from '../src/drawer/contextView'
import { calledTool, eventDetail, eventSequence, mergePage } from '../src/drawer/eventsModel'
import { stepRows, textStatus } from '../src/drawer/evidenceModel'
import { failureTotals, listedFailures } from '../src/drawer/failureKindsModel'
import { figuresScope, flowFigures } from '../src/drawer/flowFigures'
import { instructionFiles, untokened } from '../src/drawer/instructionFiles'
import { contextCalls } from '../src/drawer/overviewModel'
import { listCounts } from '../src/drawer/tabCounts'
import { numberedTurns, olderTurns } from '../src/drawer/turnModel'

// The newest segment of fcfdd9b0's flow: Turn 68 alone, as the flow's summary counted it before older events were read.
const newest = { total_steps: 972, total_api_calls: 1_000, total_tool_uses: 1_040, errors: 3, total_turns: 1,
  total_input_tokens: 10, total_output_tokens: 20, total_cache_tokens: 30, total_cost_usd: 67.46, priced_calls: 1_000,
  duration_s: 3600, ttft_ms: 900, ttft_calls: 1_000, failed_tool_calls: 2, failed_requests: 1 } as FlowSummary
// The header's row of the same session.
const header = { msgs: { user: 68, assistant: 34_537, tool: 36_419 }, tool_calls: 36_419, failures: 377, input: 70_402,
  output: 30_711_978, cache_read: 6_134_942_415, cache_write: 144_663_335, cost_usd: 2_785.56, started_at: 1_000,
  last_activity_at: 1_000 + 23 * 3600 + 19 * 60 }
const value = (figures: { label: string; value: string }[], label: string) => figures.find(figure => figure.label === label)?.value

describe('DRW-LONG-01 · Flow figures are the whole session, not the newest segment', () => {
  it('draws the header’s turns, calls, failures, cost and span while older events are not read', () => {
    const figures = flowFigures(newest, { agentScope: false, complete: false, row: header })
    expect(value(figures, 'Prompts')).toBe('68')
    expect(value(figures, 'Tool calls')).toBe('36 k')
    expect(value(figures, 'Requests')).toBe('35 k')
    expect(value(figures, 'Failed tool calls')).toBe('377')
    expect(value(figures, 'Cost')).toBe('$2,786')
    expect(value(figures, 'Wall time')).toBe('23 h 19 min')
    // Only the flow counts steps and the time to first token: not shown until the flow is read from its start.
    expect(value(figures, 'Steps')).toBeUndefined()
    expect(value(figures, 'First token')).toBeUndefined()
    expect(figuresScope({ agentScope: false, complete: false, row: true })).toBe('Whole session')
  })

  it('adds the steps, failed requests and time to first token once the flow is read whole', () => {
    const figures = flowFigures(newest, { agentScope: false, complete: true, row: header })
    expect([value(figures, 'Steps'), value(figures, 'Failed requests'), value(figures, 'First token')]).toEqual(['972', '1', '900 ms'])
  })

  it('says a summary without the row is of the events read so far', () => {
    const figures = flowFigures(newest, { agentScope: false, complete: false })
    expect(value(figures, 'Prompts')).toBe('1')
    expect(figures.find(figure => figure.label === 'Requests')?.title).toContain('Of the events read so far')
    expect(figuresScope({ agentScope: false, complete: false, row: false })).toBe('Session events read so far')
  })
})

describe('DRW-LONG-02 · Counts past the 200 rows listed', () => {
  const totals = { turns: 1_068, tool_failures: 377, request_errors: 17, changed_files: 513, lines_added: 56_522, lines_removed: 6_169 }
  const files = Array.from({ length: 200 }, (_, i) => ({ path: `/p/f${i}`, lines_added: 1, lines_removed: 1, edits: 1 }))

  it('counts the files, lines, failures and turns of the session', () => {
    expect(changeFigures(files, totals)).toEqual({ files: 513, listed: 200, partial: true, added: 56_522, removed: 6_169 })
    expect(changeFigures(files, undefined)).toEqual({ files: 200, listed: 200, partial: false, added: 200, removed: 200 })
    expect(failureTotals(totals, 377)).toEqual({ toolCalls: 377, requests: 17, total: 394 })
    expect(listedFailures(200, failureTotals(totals).total)).toEqual({ listed: 200, total: 394, partial: true })
  })

  it('counts every test run, not the 200 newest listed', () => {
    // Changes said "Tests 200" of a session with 3,527 test runs (3,516 passed).
    const runs = Array.from({ length: 200 }, (_, i) => ({ passed: i !== 0 }))
    expect(testFigures(runs, { runs: 3_527, passed: 3_516, failed: 11 }))
      .toEqual({ runs: 3_527, listed: 200, partial: true, passed: 3_516, failed: 11 })
    expect(testFigures(runs, undefined)).toEqual({ runs: 200, listed: 200, partial: false, passed: 199, failed: 1 })
    expect(testFigures(undefined, undefined)).toEqual({ runs: undefined, listed: 0, partial: false, passed: undefined, failed: undefined })
  })

  it('gives the tabs the session’s numbers when a tab’s part is read', () => {
    const data = { turns: Array.from({ length: 200 }, (_, i) => ({ ts: i })), errors: Array.from({ length: 200 }, () => ({})),
      files, memory_changes: [{ path: '/p/f0' }, { path: '/home/u/CLAUDE.md' }], loop: { pattern: 'x' }, totals } as unknown as DetailAgent
    expect(listCounts(data)).toEqual({ turns: 1_068, errors: 394 + 1, changes: 514 })
    // A part without the totals (Overview) holds lists cut at 200 rows: its 200 failures replaced the 394 on the tab.
    expect(listCounts({ ...data, totals: undefined } as DetailAgent)).toEqual({ turns: undefined, errors: undefined, changes: undefined })
    // A list its continuation says is whole, or shorter than a page, counts.
    expect(listCounts({ ...data, totals: undefined, pages: { errors: null, files: null } } as DetailAgent))
      .toEqual({ turns: undefined, errors: 201, changes: 201 })
    expect(listCounts({ ...data, totals: undefined, turns: data.turns.slice(0, 68), errors: data.errors.slice(0, 7) } as DetailAgent))
      .toEqual({ turns: 68, errors: 8, changes: undefined })
  })

  it('numbers the turns read page by page from the session’s start', () => {
    const first = [{ ts: 30 }, { ts: 20 }]
    const turns = olderTurns(first, [{ ts: 20 }, { ts: 10 }, { ts: 5 }])
    expect(turns.map(turn => turn.ts)).toEqual([30, 20, 10, 5])
    expect(numberedTurns(turns, 4)?.map(turn => turn.n)).toEqual([4, 3, 2, 1])
  })

  it('builds the folder table of every artifact from the server', () => {
    const { groups, whole } = sessionFolders([
      { folder: null, count: 89, bytes: 43_000_000, first: null, last: null },
      { folder: 'tool-results', count: 3_000, bytes: 3_000_000, first: 1, last: 9 },
      { folder: '', count: 200, bytes: 200_000, first: 2, last: 3 }], [{ folder: 'tool-results', size_bytes: 1 }])
    expect(whole).toBe(true)
    expect(groups.map(group => [group.folder, group.count])).toEqual([[UNINDEXED_FOLDER, 89], ['tool-results', 3_000], [TOP_FOLDER, 200]])
    expect(sessionFolders(undefined, [{ folder: 'a', size_bytes: 5 }]).whole).toBe(false)
  })
})

describe('DRW-LONG-03 · One figure per measure', () => {
  it('labels each compaction’s fall with what the compaction freed', () => {
    const curve = curveOf([100_000, 520_000, 98_000, 200_000], 1, 4)
    expect(curve.drops).toHaveLength(1)
    const paired = withFreed(curve, [{ freed: 520_013 }])
    expect(paired.drops[0].freed).toBe(520_013)
    // Not as many falls as compactions: the falls keep their own figure.
    expect(withFreed(curve, [{ freed: 1 }, { freed: 2 }]).drops[0].freed).toBeUndefined()
  })

  it('draws the context growth of a sampled series at its model calls', () => {
    const calls = contextCalls(Array.from({ length: 201 }, () => 1), 2)
    expect([calls[0], calls[1], calls.at(-1)]).toEqual([1, 3, 401])
    expect(contextCalls([1, 2], null)).toEqual([1, 2])
  })

  it('says an instruction file that was loaded is in every request, and draws loads on the header’s span', () => {
    expect(untokened({ kind: 'instructions', loads: [{ ts: 1, how: 'system_prompt' }] }).text).toBe('in every request, not measured')
    expect(untokened({ kind: 'skill', loads: [] }).text).toBe('not in the last request')
    const detail = { context_files: { git_root: '/p', read: true, total: 1, files: [{ path: '/p/AGENTS.md', name: 'AGENTS.md' }],
      loaded: [{ path: '/p/AGENTS.md', name: 'AGENTS.md', how: 'system_prompt', detail: '', ts: 50 }] } } as unknown as DetailAgent
    expect(instructionFiles(detail).span).toBeUndefined()
    expect(instructionFiles(detail, { started_at: 10, last_activity_at: 100 }).span).toEqual([10, 100])
  })
})

describe('DRW-LONG-04 · Events and source steps read as the reader reads', () => {
  it('reads the called tool and the real sequence of an event whose detail is JSON text', () => {
    const detail = JSON.stringify({ 'gen_ai.tool.name': 'Read', 'event.sequence': 41 })
    expect(calledTool(detail)).toBe('Read')
    expect(eventSequence({ ts: 1, kind: 'otel:tool_result', seq: '7312345678901234567', detail })).toBe('41')
    expect(eventSequence({ ts: 1, kind: 'otel:x', seq: '7312345678901234567', detail: '{}' })).toBe('7312345678901234567')
    expect(eventDetail({ detail }).text).toBe(JSON.stringify(JSON.parse(detail), null, 2))
    const a = { ts: 5, kind: 'k', tool: 't', seq: '1' }, b = { ts: 5, kind: 'k', tool: 't', seq: '2' }, c = { ts: 4, kind: 'k', tool: 't', seq: '3' }
    expect(mergePage([a, b], [b, c])).toEqual([a, b, c])
  })

  it('says what became of a step’s text in words and names the tool of a tool step only', () => {
    expect(textStatus('not_reported')).toBe('not reported by the source')
    expect(textStatus('captured')).toBe('kept')
    const [call, round] = stepRows([
      { step_key: 'a', session_id: 's', kind: 'tool_call', source: 'otel', tool: 'copilot-cli', ts: 1, text_status: 'not_reported', text_preview: null, name: 'bash' },
      { step_key: 'b', session_id: 's', kind: 'round', source: 'x', tool: 'copilot-cli', ts: 2, text_status: 'captured', text_preview: null, name: 'round' }])
    expect([call.called_tool, round.called_tool, call.text_words]).toEqual(['bash', undefined, 'not reported by the source'])
  })
})

describe('DRW-LONG-CALLS · the calls of later pages', () => {
  it('name a subagent from an earlier listed call of that agent, and keep a name they have', async () => {
    const { namedCalls } = await import('../src/drawer/toolCallsModel')
    const rows = [{ agent_id: 's/a1', agent: 'Code review' }, { agent_id: 's', agent: 'Main agent' },
      { agent_id: 's/a1', agent: null }, { agent_id: 's/a2', agent: null }, { agent_id: 's', agent: 'Main agent' }]
    expect(namedCalls(rows).map(row => row.agent)).toEqual(['Code review', 'Main agent', 'Code review', null, 'Main agent'])
  })
})
