// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { flush } from 'solid-js'
import { beforeEach, describe, expect, it } from 'vitest'
import AfterFailure from '../../src/panels/insights/AfterFailure'
import ContextCarry from '../../src/panels/insights/ContextCarry'
import PauseTax from '../../src/panels/insights/PauseTax'
import Rereads from '../../src/panels/insights/Rereads'
import Subagents from '../../src/panels/insights/Subagents'
import TimeSplit from '../../src/panels/insights/TimeSplit'
import ContextWeight from '../../src/panels/insights/ContextWeight'
import Orientation from '../../src/panels/insights/Orientation'
import FixedContext from '../../src/panels/insights/FixedContext'
import ProblemSessions from '../../src/panels/insights/ProblemSessions'
import { fmtHours } from '../../src/design/format'
import { orientationLine, orientationUnpriced } from '../../src/panels/insights/orientationModel'
import { problemLine } from '../../src/panels/insights/problemsModel'
import {
  carryFinding, causeText, failureFinding, flowBands, insightWindow, learnToolLabels, pauseFinding, pauseHero, toolLabel, rereadFinding, subagentFinding,
  type PauseCauseLead,
  contextFinding, fixedFinding, fixedHero, problemHero, timeFinding, type FixedBody,
  type ProblemBody, type CarryBody, type ContextBody, type OrientationBody, type FailureBody, type InsightBody, type PauseBody, type RereadBody, type SubagentBody,
  type TimeBody,
} from '../../src/panels/insights/insightsModel'
import type { DetailState, PanelContext } from '../../src/panels/types'
import { failureText } from '../../src/panels/insights/failure'
import { drawerPatch, nextAddress } from '../../src/shell/viewState'
import { createBoxes } from '../../src/ui/Box'
import { installDom, layoutHeaders, mount } from './dom'

const shown = (cell: Element) => cell.querySelector('button')!.textContent
const tip = (cell: Element) => cell.querySelector('[role="tooltip"]')!.textContent
const base = {
  view: 'insights.x', range: { since: 1_700_000_000, until: 1_700_086_400 },
  data_range: { first_ts: 1_700_000_100, last_ts: 1_700_080_000 }, computed_at: 1_700_086_000,
  query: { view: 'insights.x', kql: '// aictl view insights.x\nrequests | take 1', kusto_url: 'https://c.kusto.windows.net/db' },
}
/** The cause sentence of the pause tax, as the card and the findings summary both end with it. */
const PAUSE_CAUSE_TEXT = 'Of the $25.00 after these pauses, the largest part by what the pause recorded is a call still ' +
  'running: $12.00 (48%). Pauses with a call running or another agent working: $19.00 (76%); pauses with a new prompt, an ' +
  'approval or an answer: $5.00 (20%).'
const PAUSE_TEXT = '25 claude-code requests followed a pause of 5 minutes or more and cost $31.75 at list price. Estimate for ' +
  "the same requests at each tool's average cost per request after a pause under 1 minute: $3.00, a difference of $28.75."
const cell = (bucket: string, requests: number, avg: number | null, hit: number | null) =>
  ({ bucket, requests, priced: requests, cache_hit_share: hit, avg_cost_usd: avg, cost_usd: avg == null ? null : avg * requests })
const pause = {
  ...base, card: 'pause',
  tools: [
    { tool: 'claude-code', cache_reported: true, buckets: [cell('under_1m', 1000, 0.12, 0.95), cell('1_5m', 50, 0.2, 0.9),
      cell('5_60m', 20, 0.66, 0.5), cell('over_60m', 5, 3.71, 0.1)] },
    { tool: 'copilot-vscode', cache_reported: false, buckets: [cell('under_1m', 10, 0.3, null), cell('1_5m', 2, 0.3, null),
      cell('5_60m', 1, 0.4, null), cell('over_60m', 1, 0.4, null)] },
  ],
  summary: { tools: ['claude-code'], requests: 25, cost_usd: 31.75, baseline_usd: 3, extra_usd: 28.75, not_reported: ['copilot-vscode'] },
  sessions: [{ session_id: 's-pause', node_id: 'n', tool: 'claude-code', requests: 25, cost_usd: 31.75 }],
} as unknown as PauseBody
const carry = {
  ...base, card: 'carry',
  tool_names: [{ tool: 'claude-code', tool_name: 'Bash', calls: 1000, output_bytes: 457_000_000, carried_bytes: 74e9, avg_later_requests: 162 }],
  tools: [{ tool: 'claude-code', calls: 1000, reported: 1000, output_bytes: 457_000_000, carried_bytes: 74e9 },
    { tool: 'codex-cli', calls: 4, reported: 0, output_bytes: null, carried_bytes: null }],
  summary: { output_bytes: 457_000_000, carried_bytes: 74e9,
    top: { tool: 'claude-code', tool_name: 'Bash', calls: 1000, output_bytes: 457_000_000, carried_bytes: 74e9, avg_later_requests: 162 },
    not_reported: ['codex-cli'] },
  sessions: [],
} as unknown as CarryBody
const subagents = {
  ...base, card: 'subagents',
  tools: [{ tool: 'claude-code', main: { requests: 100, priced: 100, cost_usd: 37 }, subagents: { requests: 300, priced: 300, cost_usd: 63, agents: 4 }, subagent_share: 0.63 },
    { tool: 'codex-cli', main: { requests: 3, priced: 0, cost_usd: null }, subagents: { requests: 0, priced: 0, cost_usd: null, agents: 0 }, subagent_share: null }],
  summary: { main_cost_usd: 37, subagent_cost_usd: 63, subagent_share: 0.63, subagents: 4, subagent_requests: 30 },
  sessions: [{ session_id: 's-sub', node_id: 'n', tool: 'claude-code', requests: 30, cost_usd: 63, main_cost: 37, agents: 4 }],
} as unknown as SubagentBody
const outcomes = { identical_failed: 1233, identical_succeeded: 400, changed_failed: 300, changed_succeeded: 2000, other_tool: 1000 }
const failures = {
  ...base, card: 'failures',
  tools: [{ tool: 'claude-code', calls: 9000, failures: 5000, last_failures: 67, outcomes, streaks: 71, streak_calls: 245, longest: 8 }],
  summary: { failures: 5000, followed: 4933, ...outcomes, streaks: 71, streak_calls: 245, longest: 8 },
  sessions: [{ session_id: 's-fail', node_id: 'n', tool: 'claude-code', longest: 8, streaks: 2, streak_calls: 11 }],
} as unknown as FailureBody
const rereads = {
  ...base, card: 'rereads',
  tools: [{ tool: 'copilot-cli', reads: 100, repeat_reads: 42, repeat_share: 0.42, files: 58, files_5plus: 3, most_reads: 9, repeat_bytes: null, unmatched: 0 }],
  summary: { reads: 100, repeat_reads: 42, repeat_share: 0.42, files_5plus: 3, repeat_bytes: null, unmatched: 0 },
  sessions: [],
} as unknown as RereadBody
const H = 3_600_000
const time = {
  ...base, card: 'time',
  tools: [
    { tool: 'claude-code', requests: 1000, untimed_requests: 0, overlong_requests: 0, model_ms: 732 * H, thinking_ms: 175 * H,
      calls: 200, untimed_calls: 4, overlong_calls: 3, overlong_ms: 815 * H, tool_ms: 377 * H },
    { tool: 'copilot-cli', requests: 500, untimed_requests: 0, overlong_requests: 0, model_ms: 450 * H, thinking_ms: null,
      calls: 60, untimed_calls: 0, overlong_calls: 0, overlong_ms: 0, tool_ms: 152 * H },
    { tool: 'codex-cli', requests: 3, untimed_requests: 3, overlong_requests: 0, model_ms: null, thinking_ms: null,
      calls: 0, untimed_calls: 0, overlong_calls: 0, overlong_ms: 0, tool_ms: null },
  ],
  programs: [
    { group: 'shell', program: null, calls: 24000, untimed: 0, overlong: 1, duration_ms: 89 * H, p50_ms: 997, p95_ms: 46_400, failure_share: 0.065 },
    { group: 'program', program: 'cargo', calls: 5812, untimed: 0, overlong: 0, duration_ms: 63.4 * H, p50_ms: 8372, p95_ms: 175_864, failure_share: 0.009 },
    { group: 'waiting', program: null, calls: 3367, untimed: 0, overlong: 0, duration_ms: 56 * H, p50_ms: 3440, p95_ms: 385_259, failure_share: 0.13 },
  ],
  summary: { model_ms: 1182 * H, thinking_ms: 175 * H, tool_ms: 529 * H, thinking_reported: ['claude-code'], untimed_requests: 3,
    untimed_calls: 4, overlong: 3, overlong_ms: 815 * H,
    top_program: { group: 'program', program: 'cargo', calls: 5812, untimed: 0, overlong: 0, duration_ms: 63.4 * H, p50_ms: 8372, p95_ms: 175_864, failure_share: 0.009 } },
  sessions: [{ session_id: 's-time', node_id: 'n', tool: 'claude-code', tool_ms: 78 * H, calls: 36000, model_ms: 96 * H, requests: 34000 }],
} as unknown as TimeBody
const ctxCell = (bucket: string, requests: number, cost: number | null, reported: number, total: number | null) =>
  ({ bucket, requests, priced: cost == null ? 0 : requests, cost_usd: cost, request_share: requests / reported, cost_share: cost == null || !total ? null : cost / total })
const contextBody = {
  ...base, card: 'context',
  tools: [
    { tool: 'claude-code', requests: 1000, reported: 1000, p50_context: 193_526, p90_context: 416_710, cost_usd: 100,
      buckets: [ctxCell('under_50k', 30, 1, 1000, 100), ctxCell('50_100k', 150, 7, 1000, 100), ctxCell('100_200k', 340, 23, 1000, 100),
        ctxCell('200_500k', 430, 52, 1000, 100), ctxCell('over_500k', 50, 17, 1000, 100)],
      heavy_requests: 480, heavy_cost_usd: 69, small_requests: 150, small_cost_usd: 14.6 },
    { tool: 'codex-cli', requests: 83, reported: 0, p50_context: null, p90_context: null, cost_usd: null,
      buckets: ['under_50k', '50_100k', '100_200k', '200_500k', 'over_500k'].map(bucket => ({ bucket, requests: 0, priced: 0, cost_usd: null, request_share: null, cost_share: null })),
      heavy_requests: 0, heavy_cost_usd: null, small_requests: null, small_cost_usd: null },
  ],
  summary: { reported: 1000, heavy_requests: 480, heavy_share: 0.48, cost_usd: 100, heavy_cost_usd: 69, heavy_cost_share: 0.69,
    small_requests: 150, small_cost_usd: 14.6, not_reported: ['codex-cli'] },
  sessions: [{ session_id: 's-ctx', node_id: 'n', tool: 'claude-code', requests: 300, cost_usd: 40 }],
} as unknown as ContextBody
const orientation = {
  ...base, card: 'orientation',
  projects: [
    { project_path: '/work/alpha', sessions: 89, tools: ['copilot-cli'], p50_requests: 4, p50_cost_usd: 0.21 },
    { project_path: '/work/beta/', sessions: 22, tools: ['claude-code', 'copilot-vscode'], p50_requests: 35, p50_cost_usd: null },
  ],
  tools: [
    { tool: 'claude-code', sessions: 378, edited: 106, no_project: 0, p50_requests: 16, never: 272, never_requests: 2207, never_cost_usd: 159.47 },
    { tool: 'codex-cli', sessions: 1, edited: 0, no_project: 0, p50_requests: null, never: 1, never_requests: 83, never_cost_usd: null },
  ],
  summary: { sessions: 379, edited: 106, projects: 2, never: 273, never_cost_usd: 159.47, no_project: 0 },
  sessions: [{ session_id: 's-orient', node_id: 'n', tool: 'claude-code', requests: 399, before_cost: 86.64 }],
} as unknown as OrientationBody
const kinds = (found: Record<string, [number, number, number, number]>, sessions: number) =>
  ['instruction_file', 'memory_file', 'system_prompt_other', 'skills', 'mcp_instructions', 'custom_agents', 'tools_listed'].map(kind => {
    const cell = found[kind]
    return cell ? { kind, reported: true, sessions: cell[0], session_share: cell[0] / sessions, p50_tokens: cell[1], avg_tokens: cell[2],
      p50_items: cell[3], estimated: true }
      : { kind, reported: false, sessions: null, session_share: null, p50_tokens: null, avg_tokens: null, p50_items: null, estimated: false }
  })
const fixed = {
  ...base, card: 'fixed',
  tools: [
    { tool: 'copilot-desktop', sessions: 362, p50_tokens: 51_176, p90_tokens: 53_552, avg_tokens: 50_292, p50_skills: null, estimated: true,
      kinds: kinds({ instruction_file: [362, 37_677, 36_772, 2], system_prompt_other: [362, 13_499, 13_520, 25] }, 362) },
    { tool: 'claude-code', sessions: 364, p50_tokens: 7260, p90_tokens: 16_715, avg_tokens: 9109, p50_skills: 63, estimated: true,
      kinds: kinds({ memory_file: [198, 3530, 1767, 3], skills: [247, 6215, 3721, 63], mcp_instructions: [348, 1856, 1576, 3],
        custom_agents: [251, 1748, 1115, 14], tools_listed: [253, 1583, 931, 171] }, 364) },
  ],
  skills: [
    { tool: 'claude-code', listed: 135, used: 22, listing_tokens: 1_354_622, unused_tokens: 980_051, uses: 57, skills_used: 23, triggers: ['agent-invoked'] },
    { tool: 'copilot-cli', listed: null, used: null, listing_tokens: null, unused_tokens: null, uses: 1885, skills_used: 35, triggers: ['context-load'] },
  ],
  top_skills: [{ tool: 'claude-code', name: 'dataviz', sessions: 237, tokens: 82_830, uses: 5 },
    { tool: 'claude-code', name: 'office:xlsx', sessions: 242, tokens: 50_188, uses: 0 }],
  files: [{ tool: 'copilot-desktop', file: 'CLAUDE.md', sessions: 357, loads: 357, avg_tokens: 29_617, max_tokens: 31_961, tokens: 10_573_400 }],
  summary: { sessions: 726, heaviest: { tool: 'copilot-desktop', p50_tokens: 51_176 }, listed: 135, never_used: 113, never_used_share: 113 / 135,
    listing_tokens: 1_354_622, unused_tokens: 980_051, listing_not_reported: ['copilot-cli'] },
  sessions: [{ session_id: 's-fixed', node_id: 'n', tool: 'copilot-desktop', tokens: 53_971, skills: 0 }],
} as unknown as FixedBody
const signalCells = (found: Record<string, [number, number, number]>) =>
  ['compaction', 'failure_streak', 'failed_delegation', 'api_error', 'open_todos', 'hook_failure'].map(signal => {
    const cell = found[signal]
    return cell ? { signal, reported: true, sessions: cell[0], share: cell[1], cost_usd: cell[2] }
      : { signal, reported: false, sessions: null, share: null, cost_usd: null }
  })
const problems = {
  ...base, card: 'problems',
  tools: [
    { tool: 'copilot-cli', sessions: 2159, reports: true, flagged: 802, multi: 683, flagged_cost_usd: 6014.21, cost_usd: 16_304.07,
      signals: signalCells({ compaction: [48, 0.022, 344.6], failure_streak: [742, 0.344, 1591.4], failed_delegation: [428, 0.198, 1399.9],
        open_todos: [15, 0.007, 4198.4], hook_failure: [675, 0.313, 463.6] }) },
    { tool: 'claude-code', sessions: 378, reports: true, flagged: 66, multi: 26, flagged_cost_usd: 29_947.3, cost_usd: 31_759.24,
      signals: signalCells({ compaction: [20, 0.053, 19_457.6], failure_streak: [39, 0.103, 23_122], failed_delegation: [9, 0.024, 7974.9],
        api_error: [32, 0.085, 21_599.6], hook_failure: [0, 0, 0] }) },
    { tool: 'codex-cli', sessions: 1, reports: false, flagged: null, multi: null, flagged_cost_usd: null, cost_usd: 0, signals: signalCells({}) },
  ],
  signals: [],
  pairs: [{ signals: ['failure_streak', 'hook_failure'], sessions: 670, cost_usd: 437.7 },
    { signals: ['failed_delegation', 'failure_streak'], sessions: 430, cost_usd: null }],
  projects: [{ project: 'alpha', sessions: 673, all_sessions: 836, tools: ['copilot-cli'], cost_usd: 632.02,
    signals: { compaction: 40, failure_streak: 600, failed_delegation: 300, api_error: 0, open_todos: 10, hook_failure: 418 } },
  { project: 'tiny', sessions: 2, all_sessions: 3, tools: ['claude-code'], cost_usd: 500,
    signals: { compaction: 2, failure_streak: 0, failed_delegation: 0, api_error: 0, open_todos: 0, hook_failure: 0 } }],
  other_projects: { sessions: 193, cost_usd: 34_829.49, signals: { compaction: 26, failure_streak: 181, failed_delegation: 137, api_error: 32,
    open_todos: 5, hook_failure: 257 } },
  summary: { sessions: 2537, flagged: 868, flagged_share: 868 / 2537, multi: 709, flagged_cost_usd: 35_961.51, not_reporting: ['codex-cli'] },
  sessions: [{ session_id: 's-prob', node_id: 'n', tool: 'claude-code', signals: 3, names: ['compaction', 'failure_streak', 'api_error'],
    project_name: 'alpha', cost_usd: 1200 }],
} as unknown as ProblemBody
const bodies: Record<string, InsightBody> = { pause, carry, subagents, failures, rereads, time, context: contextBody, orientation, fixed, problems }

type State = DetailState<unknown> | undefined
function context(states: (card: string) => State, opened: string[] = []) {
  const requested: string[] = []
  const ctx = {
    scope: () => 'local', tools: () => null, nodeId: () => null, paused: () => false, copy() {}, board: () => undefined, filters: () => ({ projects: [], repos: [] }),
    openAgent(id: string, tab = 'flow') {
      opened.push(`${id}:${tab}`)
      history.pushState(null, '', nextAddress(drawerPatch({ type: 'agent', id, tab })))
    },
    detail: (path: () => string | undefined) => {
      const read = () => {
        const value = path()
        if (!value) return undefined
        requested.push(value)
        return states(/insights\/(\w+)/.exec(value)![1])
      }
      return Object.assign(read, { retry() {} })
    },
  } as unknown as PanelContext
  return { ctx, requested }
}
const ready = (card: string): State => ({ data: bodies[card], status: 'ready', error: null })
// What the store answered when a view ran past its time limit, as the route passes it on.
const RAW_TIMEOUT = 'Kusto view insights.after_failure failed: (503-ServiceUnavailable) Query timed out during the query planning ' +
  'phase. https://c.kusto.windows.net/v2/rest/query (client request ID: aictl.insights.after_failure;0b6f)'
const props = (ctx: PanelContext) => ({ ctx, boxes: createBoxes('test-insights'), since: base.range.since, until: base.range.until })
const card = (host: Element, id: string) => host.querySelector(`#insight-${id}`)!

beforeEach(() => { installDom(); layoutHeaders(); history.replaceState(null, '', '/?screen=insights&range=all') })

describe('INS-01 · Each card states its finding from the numbers of its own response', () => {
  it('builds every sentence from the summary and never reads a missing figure as zero', () => {
    const label = (tool: string) => tool
    expect(pauseFinding(pause, label)).toBe(PAUSE_TEXT)
    expect(carryFinding(carry, label)).toBe('Tool results in the period: 457 MB. Estimate of the bytes sent again with later ' +
      'requests of the same agent (upper bound): 74 GB. Bash (claude-code), the tool name with the largest estimate: 457 MB of ' +
      'results, up to 74 GB sent again.')
    expect(subagentFinding(subagents, label)).toBe('4 subagents made 30 requests; they cost $63.00 at list price, 63% of the cost ' +
      'of all requests (main agents and subagents). claude-code (the tool with the most requests): subagents 63% of its cost.')
    expect(failureFinding(failures, label)).toBe('Of 5,000 failed tool calls (claude-code), 4,933 had a next call by the same ' +
      'agent: identical call, failed: 1,233; identical call, succeeded: 400; changed call, failed: 300; changed call, succeeded: ' +
      '2,000; another tool: 1,000. 71 runs of 3 or more failed calls in a row, 245 calls in all, the longest 8 calls.')
    expect(rereadFinding(rereads)).toContain('42% of file reads (42 of 100)')
    expect(rereadFinding(rereads)).toContain('3 files were read 5 times or more; the size of the repeated reads is not reported.')
    const unreported = { ...pause, tools: [pause.tools[1]], summary: { ...pause.summary, tools: [], requests: 0, cost_usd: null } }
    expect(pauseFinding(unreported, label)).toContain('do not report cache writes (copilot-vscode)')
  })

  it('says next to each cost how many requests it leaves out because their model has no list price', () => {
    const label = (tool: string) => tool
    expect(pauseFinding({ ...pause, summary: { ...pause.summary, unpriced_requests: 3 } }, label))
      .toMatch(/difference of \$28\.75\. 3 requests with no known cost are left out of the cost\.$/)
    expect(subagentFinding({ ...subagents, summary: { ...subagents.summary, unpriced_requests: 1 } }, label))
      .toMatch(/of its cost\. 1 request with no known cost is left out of the cost\.$/)
    expect(contextFinding({ ...contextBody, summary: { ...contextBody.summary, unpriced_requests: 12 } }, label))
      .toMatch(/ 12 requests with no known cost are left out of the cost\.$/)
    expect(orientationUnpriced({ ...orientation, summary: { ...orientation.summary, never: 2, unpriced_requests: 4 } }))
      .toBe('4 requests with no known cost are left out of the cost.')
    expect(subagentFinding({ ...subagents, summary: { ...subagents.summary, unpriced_requests: 0 } }, label)).not.toContain('left out')
  })

  it('renders each card with its sentence, its visual, its KQL and its period', () => {
    const { ctx, requested } = context(ready)
    const { host, dispose } = mount(() => <>
      <PauseTax {...props(ctx)} /><ContextCarry {...props(ctx)} /><Subagents {...props(ctx)} />
      <AfterFailure {...props(ctx)} /><Rereads {...props(ctx)} /><TimeSplit {...props(ctx)} />
      <ContextWeight {...props(ctx)} /><Orientation {...props(ctx)} /><FixedContext {...props(ctx)} />
      <ProblemSessions {...props(ctx)} />
    </>)
    for (const id of Object.keys(bodies)) {
      const box = card(host, id)
      expect(box.querySelector('[data-finding]')?.textContent?.length, id).toBeGreaterThan(20)
      // A card with a lead figure says what it is a figure of; the method is folded away. Orientation has none: its
      // medians are per project, and no one of them is the view's total.
      if (id !== 'orientation') {
        expect(box.querySelector('[data-hero] strong')?.textContent, id).toMatch(/\d/)
        expect(box.querySelector('[data-hero] span')?.textContent?.length, id).toBeGreaterThan(10)
      }
      // One closed line holds the sessions, the data table, the KQL and the method, each closed inside it.
      expect(box.querySelectorAll(':scope details[data-more]:not([open])').length, id).toBe(1)
      expect(box.querySelectorAll('details[data-more] > details:not([open])').length, id).toBe(4)
      expect(box.querySelector('[data-period]')?.textContent, id).toMatch(/^Period: .* · read Last updated /)
      expect(box.textContent, id).toContain('Show KQL (insights.x)')
      expect(box.querySelector('a[href^="https://c.kusto.windows.net/db?"]'), id).not.toBeNull()
    }
    expect(new Set(requested.map(path => path.split('?')[0]))).toEqual(new Set(Object.keys(bodies).map(id => `/api/board/insights/${id}`)))
    expect(requested[0]).toContain(`since=${base.range.since}&until=${base.range.until}`)
    // Pause: the buckets as columns per tool; copilot-vscode (14 requests, under the minimum of 200) is named, not charted.
    const pauseBox = card(host, 'pause')
    expect([...pauseBox.querySelectorAll('[data-tool]')].map(row => row.getAttribute('data-tool'))).toEqual(['claude-code'])
    expect(pauseBox.querySelector('[data-few]')?.textContent).toBe('copilot-vscode: 14 requests, too few to compare.')
    expect(pauseBox.textContent).toContain('$3.71')
    // Carry: a produced and a carried bar per tool name; a tool without sizes is named, not drawn as zero.
    const carryBox = card(host, 'carry')
    expect(carryBox.textContent).toContain('457 MB')
    expect(carryBox.textContent).toContain('74 GB')
    expect(carryBox.textContent).toContain('Result size not reported by: codex-cli.')
    expect(carryBox.textContent).toContain('upper bound')
    const carried = carryBox.querySelector('[data-chart="carry-names"] [data-lane="1"]')!
    expect(carried.querySelector('[data-total]')!.textContent).toBe('up to 74 GB')
    expect(carried.querySelector('[role="tooltip"]')!.textContent).toBe('Bash (claude-code): 1,000 calls ' +
      'returned 457 MB. Estimate, upper bound: each result × the later requests of the same session and agent (162 on average) = ' +
      '74 GB; compaction and truncation are not taken into account. All tools: 457 MB of results, up to 74 GB sent again ' +
      '(162× the result bytes, estimate).')
    expect([...carryBox.querySelectorAll('[data-chart="carry-tools"] [data-row="claude-code"] [data-total]')].map(total => total.textContent))
      .toEqual(['457 MB', 'up to 74 GB'])
    // Subagents: cost and requests split per tool, values on the segments; the sessions with the largest subagent cost.
    const subBox = card(host, 'subagents')
    const subCost = subBox.querySelector('[data-chart="subagent-cost"] [data-row="claude-code"]')!
    expect([...subCost.querySelectorAll('[data-part] button')].map(part => part.textContent)).toEqual(['$37.00', '$63.00'])
    expect(subCost.querySelector('[data-total]')!.textContent).toBe('$100')
    expect(subCost.querySelector('[data-part="subagents"] [role="tooltip"]')!.textContent).toBe('claude-code, subagents (4 subagents): ' +
      '300 requests (75% of 400; 300 priced), $63.00 at list price (63% of $100).')
    expect([...subBox.querySelectorAll('[data-chart="subagent-requests"] [data-row="claude-code"] [data-part] button')]
      .map(part => part.textContent)).toEqual(['100', '300'])
    expect(subBox.querySelector('[data-chart="subagent-sessions"] [role="tooltip"]')!.textContent).toBe('Session s-sub (claude-code): ' +
      '4 subagents made 30 requests costing $63.00 at list price; its main agent cost $37.00.')
    expect(subBox.querySelector('[data-few]')?.textContent).toBe('codex-cli: 3 requests, too few to compare.')
    // Failures: a stacked bar of what followed each failed call, a segment per outcome and one for no next call.
    const flow = card(host, 'failures')
    const outcomes = flow.querySelector('[data-chart="failure-next"] [data-row="claude-code"]')!
    expect([...outcomes.querySelectorAll('[data-part] button')].map(part => part.textContent))
      .toEqual(['1,233', '', '', '2,000', '1,000', ''])
    expect(outcomes.querySelector('[data-part="identical_failed"] [role="tooltip"]')!.textContent).toBe('claude-code, identical call, ' +
      'failed: 1,233 calls, 25% of the 4,933 failed calls with a next call, 25% of all 5,000 failed calls. Next call: same tool ' +
      'name and same target (command, path or URL), and it failed.')
    expect(outcomes.querySelector('[data-part="last"] [role="tooltip"]')!.textContent).toBe('claude-code, no next call: 67 failed ' +
      'calls (1% of 5,000 failed calls) were the last call of their agent in the period.')
    expect(flow.querySelector('[data-chart="failure-calls"] [data-total]')!.textContent).toBe('5,000 · 56% of calls')
    expect(flow.querySelector('[data-chart="failure-runs"] [role="tooltip"]')!.textContent).toBe('claude-code: 71 runs of 3 or more ' +
      'failed calls in a row by one agent, 245 calls in them (5% of 5,000 failed calls); the longest 8 calls.')
    expect(card(host, 'failures').querySelector('[data-hero]')!.textContent).toBe('5,000failed tool calls in the period, every tool')
    // Rereads: bytes not reported stays not reported.
    const reads = card(host, 'rereads').querySelector('[data-chart="reread-reads"] [data-row="copilot-cli"]')!
    expect([...reads.querySelectorAll('[data-part] button')].map(part => part.textContent)).toEqual(['58', '42'])
    expect(reads.querySelector('[data-total]')!.textContent).toBe('42 again · 42%')
    expect(card(host, 'rereads').querySelector('[data-chart="reread-bytes"] [data-total]')!.textContent).toBe('not reported')
    expect(reads.querySelector('[data-part="again"] [role="tooltip"]')!.textContent).toBe('copilot-cli, read of a file the same ' +
      'agent had already read: 42 reads, 42% of 100 reads with a recorded path over 58 files; not reported returned again.')
    expect(card(host, 'rereads').querySelector('[data-chart="reread-files"] [data-total]')!.textContent).toBe('3 of 58 files')
    dispose()
  })
})

describe('INS-02 · A card loads and fails on its own', () => {
  it('shows loading on one card and an error on another while the others are ready', () => {
    const { ctx } = context(id => id === 'carry' ? { data: undefined, status: 'loading', error: null }
      : id === 'failures' ? { data: undefined, status: 'error', error: new Error(RAW_TIMEOUT) } : ready(id))
    const { host, dispose } = mount(() => <>
      <PauseTax {...props(ctx)} /><ContextCarry {...props(ctx)} /><Subagents {...props(ctx)} />
      <AfterFailure {...props(ctx)} /><Rereads {...props(ctx)} />
    </>)
    expect(card(host, 'carry').textContent).toContain('Waiting for the Context carry query')
    expect(card(host, 'carry').querySelector('[data-finding]')).toBeNull()
    // The store's own text (its endpoint and request id) is not the card's message: it is folded under it.
    const failed = card(host, 'failures')
    expect(failed.querySelector('[role="alert"]')?.textContent).toBe('Could not load After a failure: The store took too long to answer.')
    expect(failed.querySelector('[role="alert"]')?.textContent).not.toContain('kusto.windows.net')
    expect([...failed.querySelectorAll('button')].map(button => button.textContent)).toContain('Retry')
    const detail = failed.querySelector('details[data-error-detail]:not([open])')
    expect(detail?.querySelector('summary')?.textContent).toBe('Full error')
    expect(detail?.textContent).toContain(RAW_TIMEOUT)
    for (const id of ['pause', 'subagents', 'rereads']) expect(card(host, id).querySelector('[data-finding]'), id).not.toBeNull()
    dispose()
  })

  it('names the kind of a failure in plain words', () => {
    expect(failureText(RAW_TIMEOUT)).toBe('The store took too long to answer.')
    expect(failureText('Kusto view insights.kql failed: Failed to process network request for the endpoint: ' +
      'https://x.kusto.windows.net/v2/rest/query (client request ID: aictl.insights.kql;1)')).toBe('The store could not be reached.')
    expect(failureText('History result for insights.repositories is incomplete: no advancing continuation'))
      .toBe('The store gave an incomplete answer.')
    expect(failureText(undefined)).toBe('The request failed.')
  })

  it('says how old every answer is, from when the server read it', () => {
    const generated = Math.floor(Date.now() / 1000) - 120
    const { ctx } = context(id => ({ status: 'ready', error: null, data: { ...bodies[id], generated_at: generated } }))
    const { host, dispose } = mount(() => <PauseTax {...props(ctx)} />)
    const read = card(host, 'pause').querySelector('[data-period] [data-read]')
    expect(read?.textContent).toMatch(/read Last updated .*2 minutes ago/)
    expect(read?.querySelector('time')?.getAttribute('datetime')).toBe(new Date(generated * 1000).toISOString())
    dispose()
  })
})

describe('INS-03 · Open sessions opens the drawer for a listed session', () => {
  it('writes the agent and the tab of the card to the URL', () => {
    const opened: string[] = []
    const { ctx } = context(ready, opened)
    const { host, dispose } = mount(() => <AfterFailure {...props(ctx)} />)
    const sessions = host.querySelector<HTMLDetailsElement>('[data-sessions]')!
    expect(sessions.querySelector('summary')?.textContent).toBe('Open sessions: 1 session')
    sessions.open = true
    flush()
    host.querySelector<HTMLButtonElement>('button[aria-label="Open session s-fail"]')!.click()
    flush()
    expect(opened).toEqual(['s-fail:errors'])
    const url = new URLSearchParams(location.search)
    expect([url.get('agent'), url.get('tab'), url.get('screen')]).toEqual(['s-fail', 'errors', 'insights'])
    dispose()
  })
})

describe('INS-04 · The period and the flow geometry', () => {
  it('names a tool by the label the answer carried, and by its id until one arrives', () => {
    expect(toolLabel('invented-tool')).toBe('invented-tool')
    learnToolLabels({ 'invented-tool': 'Invented Tool' })
    flush()
    expect(toolLabel('invented-tool')).toBe('Invented Tool')
    expect(pauseFinding({ ...pause, tools: pause.tools.map(tool => ({ ...tool, tool: 'invented-tool' })),
      summary: { ...pause.summary, tools: ['invented-tool'] } } as PauseBody, toolLabel)).toContain('Invented Tool requests')
  })

  it('reads all history or the board range from the URL key range', () => {
    expect(insightWindow('?range=all', 1000)).toEqual({ id: 'all', since: 0, until: 3600 })
    const day = insightWindow('?range=24h', 86_400 * 10)
    expect([day.id, day.until - day.since]).toEqual(['24h', 86_400])
    expect(insightWindow('', 86_400 * 10).id).toBe('24h')
  })

  it('gives each outcome the same thickness on both sides and keeps labels apart', () => {
    const bands = flowBands({ identical_failed: 1, identical_succeeded: 0, changed_failed: 1, changed_succeeded: 98, other_tool: 0 }, 0, 100)
    expect(bands.map(band => band.outcome)).toEqual(['identical_failed', 'changed_failed', 'changed_succeeded'])
    for (const band of bands) expect(band.left[1] - band.left[0]).toBeCloseTo(band.right[1] - band.right[0])
    expect(bands[1].labelY - bands[0].labelY).toBeGreaterThanOrEqual(13)
    expect(flowBands({ identical_failed: 0, identical_succeeded: 0, changed_failed: 0, changed_succeeded: 0, other_tool: 0 }, 0, 100)).toEqual([])
  })
})

describe('INS-05 · Where the time goes', () => {
  it('states model against tool time, the thinking inside it and the program with the most time', () => {
    expect(timeFinding(time, tool => tool)).toBe('Summed durations in the period: model requests 1,182 h, tool calls 529 h. ' +
      'claude-code (1,000 requests, 200 calls): model 732 h, of it thinking 175 h; tool calls 377 h. Program with the largest ' +
      'summed time: cargo, 63.4 h over 5,812 calls, 95th percentile 2 min 56 s.')
    const unreported = { ...time, tools: [time.tools[1]] } as TimeBody
    expect(timeFinding(unreported, tool => tool)).toContain('copilot-cli (500 requests, 60 calls): model 450 h, thinking time not ' +
      'recorded; tool calls 152 h')
    const empty = { ...time, tools: [], programs: [], summary: { ...time.summary, model_ms: null, tool_ms: null, top_program: null } } as TimeBody
    expect(timeFinding(empty, tool => tool)).toBe('No request or tool call with a recorded duration in this period.')
  })

  it('draws one stacked bar per tool, the program rows with their p95, and says what was not counted', () => {
    const { ctx } = context(ready)
    const { host, dispose } = mount(() => <TimeSplit {...props(ctx)} />)
    const box = card(host, 'time')
    const tools = box.querySelector('[data-chart="time-tools"]')!
    // A tool with 3 requests is too few to draw; a tool that records no thinking time gets no thinking segment.
    expect([...tools.querySelectorAll('[data-row]')].map(row => row.getAttribute('data-row'))).toEqual(['claude-code', 'copilot-cli'])
    const claude = tools.querySelector('[data-row="claude-code"]')!
    expect([...claude.querySelectorAll('[data-part] button')].map(part => part.textContent)).toEqual(['175 h', '557 h', '377 h'])
    expect(claude.querySelector('[data-total]')!.textContent).toBe('1,109 h')
    expect(claude.querySelector('[data-part="thinking"] [role="tooltip"]')!.textContent).toBe('claude-code, model, thinking: 175 h, ' +
      '16% of its summed 1,109 h (model 732 h + tool calls 377 h), over 1,000 requests; 0 without a duration and 0 over 24 hours not counted.')
    const copilot = tools.querySelector('[data-row="copilot-cli"]')!
    expect(copilot.querySelectorAll('[data-part]')).toHaveLength(2)
    expect(copilot.textContent).toContain('thinking time not recorded by this tool')
    expect(box.querySelector('[data-few]')?.textContent).toBe('codex-cli: 3 requests, too few to compare.')
    // No tool reports reasoning tokens in this answer: no reasoning chart.
    expect(box.querySelector('[data-chart="time-reasoning"]')).toBeNull()
    const programs = box.querySelector('[data-chart="time-programs"]')!
    expect([...programs.querySelectorAll('[data-row]')].map(row => row.getAttribute('data-row'))).toEqual(['shell:', 'program:cargo', 'waiting:'])
    expect(programs.textContent).toContain('Shell construct, program not identified')
    expect(programs.textContent).toContain('Waiting or polling (sleep, until, while, wait)')
    expect(programs.querySelector('[data-row="program:cargo"] [data-total]')!.textContent).toBe('63.4 h')
    // The median and 95th percentile of one call: marks on a strip beside the ranking.
    const calls = box.querySelector('[data-chart="time-program-calls"] [data-row="program:cargo"]')!
    expect(calls.querySelector('[data-text]')!.textContent).toBe('median 8.4 s · p95 2 min 56 s')
    expect([...calls.querySelectorAll('[data-mark]')].map(mark => mark.getAttribute('data-mark'))).toEqual(['p50', 'p95'])
    expect(programs.querySelector('[data-row="program:cargo"] [role="tooltip"]')!.textContent).toBe('cargo: 63.4 h summed over 5,812 ' +
      'calls (30% of the 208 h of the programs listed); median 8.4 s, 95th percentile 2 min 56 s; 1% failed; 0 without a duration ' +
      'and 0 over 24 hours not counted.')
    const counted = box.querySelector('[data-counted]')!.textContent!
    expect(counted).toContain('Not counted: 3 requests and 4 calls without a recorded duration')
    expect(counted).toContain('3 requests or calls recorded as over 24 hours (815 h in all)')
    expect(counted).toContain('Thinking time not recorded by: copilot-cli.')
    dispose()
  })

  it('shows reasoning tokens as a token measure for a tool that reports them, beside a tool with thinking time only', () => {
    const reasoning = { ...time, tools: [
      { ...time.tools[0], reasoning_requests: 0, reasoning_tokens: null, reasoning_output_tokens: null, reasoning_share: null },
      { ...time.tools[1], reasoning_requests: 2, reasoning_tokens: 400, reasoning_output_tokens: 1600, reasoning_share: 0.25 },
    ] } as TimeBody
    const { ctx } = context(id => id === 'time' ? { data: reasoning, status: 'ready', error: null } : ready(id))
    const { host, dispose } = mount(() => <TimeSplit {...props(ctx)} />)
    const chart = card(host, 'time').querySelector('[data-chart="time-reasoning"]')!
    expect([...chart.querySelectorAll('[data-row]')].map(row => row.getAttribute('data-row'))).toEqual(['copilot-cli'])
    const row = chart.querySelector('[data-row="copilot-cli"]')!
    expect(row.querySelector('[data-total]')!.textContent).toBe('Reasoning tokens: 400 of 1,600 output tokens (25%) in 2 requests that report them')
    expect(row.textContent).toContain('thinking time not recorded by this tool')
    expect([...row.querySelectorAll('[data-part] button')].map(part => part.textContent)).toEqual(['400', '1.2 k'])
    expect(row.querySelector('[data-part="reasoning"] [role="tooltip"]')!.textContent).toBe('copilot-cli: 400 reasoning tokens and ' +
      '1,600 output tokens in 2 requests that report reasoning tokens; reasoning is 25% of their output. The share covers only ' +
      'requests that report reasoning tokens, not all 500 requests of the tool.')
    // The tool with thinking time only keeps its thinking segment and has no reasoning line.
    expect(card(host, 'time').querySelector('[data-chart="time-tools"] [data-row="claude-code"] [data-part="thinking"]')).not.toBeNull()
    dispose()
  })

  it('keeps its own loading and error state', () => {
    const { ctx } = context(id => id === 'time' ? { data: undefined, status: 'error', error: new Error('Kusto view insights.time_split failed') } : ready(id))
    const { host, dispose } = mount(() => <><TimeSplit {...props(ctx)} /><Rereads {...props(ctx)} /></>)
    expect(card(host, 'time').textContent).toContain('Could not load Where the time goes: The request failed.')
    expect(card(host, 'rereads').querySelector('[data-finding]')).not.toBeNull()
    dispose()
    const loading = context(id => id === 'time' ? { data: undefined, status: 'loading', error: null } : ready(id))
    const second = mount(() => <TimeSplit {...props(loading.ctx)} />)
    expect(card(second.host, 'time').textContent).toContain('Waiting for the Where the time goes query')
    second.dispose()
  })

  it('shows summed time in hours, never in days', () => {
    expect(fmtHours(732 * H)).toBe('732 h')
    expect(fmtHours(1200 * H)).toBe('1,200 h')
    expect(fmtHours(63.44 * H)).toBe('63.4 h')
    expect(fmtHours(30 * 60_000)).toBe('30 min')
    expect(fmtHours(null)).toBe('n/a')
  })
})

describe('INS-06 · Context weight', () => {
  it('states the share of heavy requests, the share of cost they carry and the small steps with their limit', () => {
    expect(contextFinding(contextBody, tool => tool)).toBe('48% of requests with token counts (480 of 1,000) read a context of 200k ' +
      'tokens or more; they cost $69.00 of $100 at list price (69%). Requests with under 150 output tokens and no thinking time: ' +
      '150, costing $14.60.')
    const none = { ...contextBody, tools: [contextBody.tools[1]], summary: { ...contextBody.summary, reported: 0, heavy_requests: 0,
      heavy_share: null, cost_usd: null, heavy_cost_usd: null, heavy_cost_share: null, small_requests: null, small_cost_usd: null } } as ContextBody
    expect(contextFinding(none, tool => tool)).toBe('The sources in this period do not report token counts (codex-cli).')
  })

  it('draws a request column and a cost column per context size, and a tool without token counts as not reported', () => {
    const { ctx } = context(ready)
    const { host, dispose } = mount(() => <ContextWeight {...props(ctx)} />)
    const box = card(host, 'context')
    const requests = box.querySelector('[data-chart="context-requests-claude-code"]')!
    expect([...requests.querySelectorAll('[data-column] [data-total]')].map(total => total.textContent)).toEqual(['30', '150', '340', '430', '50'])
    expect([...requests.querySelectorAll('[data-column] small')].map(sub => sub.textContent)).toEqual(['3%', '15%', '34%', '43%', '5%'])
    expect(requests.querySelector('[data-part="200_500k"] [role="tooltip"]')!.textContent).toBe('claude-code, context 200k–500k ' +
      'tokens: 430 requests (43% of 1,000 with token counts), $52.00 at list price (52% of $100), 430 priced. All tools, context of ' +
      '200k tokens or more: 480 of 1,000 requests (48%), $69.00 of $100 at list price (69%).')
    const cost = box.querySelector('[data-chart="context-cost-claude-code"] [data-column="over_500k"]')!
    expect([cost.querySelector('[data-total]')!.textContent, cost.querySelector('small')!.textContent]).toEqual(['$17.00', '17%'])
    const percentiles = box.querySelector('[data-chart="context-percentiles"]')!
    expect(percentiles.querySelector('[data-row="claude-code"] [data-total]')!.textContent).toBe('194 k · 417 k')
    expect(percentiles.querySelector('[data-row="claude-code"] [data-mark="p90"] [role="tooltip"]')!.textContent).toBe('claude-code: ' +
      '90th percentile context 417 k tokens (input + cache read + cache write) over 1,000 requests with token counts.')
    expect(box.querySelector('[data-tool="codex-cli"] [data-no-tokens]')!.textContent).toBe('Token counts not reported by this source.')
    expect(box.querySelector('[data-chart="context-requests-codex-cli"]')).toBeNull()
    const small = box.querySelector('[data-chart="context-small"]')!
    expect(small.querySelector('[data-row="claude-code"] [data-total]')!.textContent).toBe('150 requests · $14.60')
    expect(small.querySelector('[data-row="codex-cli"] [data-total]')!.textContent).toBe('not reported')
    dispose()
  })

  it('keeps its own loading and error state', () => {
    const { ctx } = context(id => id === 'context' ? { data: undefined, status: 'error', error: new Error('Kusto view insights.context_weight failed') } : ready(id))
    const { host, dispose } = mount(() => <><ContextWeight {...props(ctx)} /><TimeSplit {...props(ctx)} /></>)
    expect(card(host, 'context').textContent).toContain('Could not load Context weight: The request failed.')
    expect(card(host, 'time').querySelector('[data-finding]')).not.toBeNull()
    dispose()
  })
})

describe('INS-07 · Orientation cost by repository', () => {
  it('says under the title what is measured, with no figure and no lead number', () => {
    expect(orientationLine(orientation)).toBe("Main-agent requests, and their list-price cost, before a session's first edit; medians " +
      'per project over the sessions that edit, and per tool the sessions with and without an edit.')
    expect(orientationLine({ ...orientation, summary: { ...orientation.summary, sessions: 0 } } as OrientationBody)).toBe('No session started in this period.')
  })

  it('draws a dot row per project with its median requests and cost, and an unpriced cost as not reported', () => {
    const { ctx } = context(ready)
    const { host, dispose } = mount(() => <Orientation {...props(ctx)} />)
    const box = card(host, 'orientation')
    expect(box.querySelector('[data-hero]')).toBeNull()
    const projects = box.querySelector('[data-dots="orientation-projects"]')!
    expect([...projects.querySelectorAll('[data-row]')].map(row => row.getAttribute('data-row'))).toEqual(['/work/alpha', '/work/beta/'])
    expect([...projects.querySelectorAll('[data-row="/work/alpha"] [data-value]')].map(value => value.textContent)).toEqual(['4 requests', '$0.21'])
    expect(projects.querySelector('[data-row="/work/alpha"] [data-dot="requests"]')!.getAttribute('title')).toBe('/work/alpha: median 4 main-agent ' +
      'requests costing $0.21 at list price before the first edit, over 89 sessions that edit (copilot-cli).')
    expect(projects.querySelectorAll('[data-row="/work/beta/"] [data-value]')[1].textContent).toBe('not reported')
    expect(projects.querySelector('[data-row="/work/beta/"] [data-dot="cost"]')).toBeNull()
    expect(box.querySelector('[title="/work/alpha"]')).not.toBeNull()
    const tools = box.querySelector('[data-chart="orientation-tools"]')!
    expect([...tools.querySelectorAll('[data-row]')].map(row => row.getAttribute('data-row'))).toEqual(['claude-code'])
    expect([...tools.querySelectorAll('[data-part] button')].map(part => part.textContent)).toEqual(['106', '272'])
    expect(tools.querySelector('[data-part="never"] [role="tooltip"]')!.textContent).toBe('claude-code: 272 of 378 sessions (72%) ' +
      'recorded no edit; their main agents made 2,207 requests costing $159 at list price.')
    expect(box.querySelector('[data-chart="orientation-never"] [data-row="claude-code"] [role="tooltip"]')!.textContent).toBe('claude-code: ' +
      '272 of 378 sessions (72%) recorded no edit; their main agents made 2,207 requests costing $159 at list price. All tools: 273 ' +
      'sessions with no edit, $159 at list price.')
    expect(box.querySelector('[data-few]')?.textContent).toBe('codex-cli: 1 session, too few to compare.')
    dispose()
  })

  it('opens a session from its list and keeps its own error state', () => {
    const opened: string[] = []
    const { ctx } = context(ready, opened)
    const { host, dispose } = mount(() => <Orientation {...props(ctx)} />)
    const sessions = host.querySelector<HTMLDetailsElement>('[data-sessions]')!
    sessions.open = true
    flush()
    host.querySelector<HTMLButtonElement>('button[aria-label="Open session s-orient"]')!.click()
    flush()
    expect(opened).toEqual(['s-orient:flow'])
    dispose()
    const failing = context(id => id === 'orientation' ? { data: undefined, status: 'error', error: new Error('Kusto view insights.orientation failed') } : ready(id))
    const second = mount(() => <><Orientation {...props(failing.ctx)} /><ContextWeight {...props(failing.ctx)} /></>)
    expect(card(second.host, 'orientation').textContent).toContain('Could not load Orientation cost by repository: The request failed.')
    expect(card(second.host, 'context').querySelector('[data-finding]')).not.toBeNull()
    second.dispose()
  })
})

describe('INS-08 · Fixed context overhead', () => {
  it('states the heaviest fixed context, the skills never used and the costliest file from the response', () => {
    // The headline tool is the one with the most sessions (claude-code, 364), not the one with the largest median.
    expect(fixedFinding(fixed, tool => tool)).toBe('claude-code sessions carry a median 7.3 k tokens ' +
      'before any work over 364 sessions, skill listing a median 6.2 k tokens of it (estimated). Of 135 skills claude-code listed, ' +
      '113 were never used in the period; listing them took 980 k tokens of 1.35 M tokens. Instruction or memory file with the ' +
      'most tokens in all: CLAUDE.md in copilot-desktop, 30 k tokens per load in 357 sessions.')
    expect(fixedHero(fixed)).toEqual({ value: '84%',
      label: "of the 135 skills listed in sessions' fixed context were never used in the period: listing them took 980 k tokens" })
    // No tool lists its skills: the sentence says so and the figure falls back to the heaviest median, never to 0%.
    const unlisted = { ...fixed, top_skills: [], skills: [fixed.skills[1]], summary: { ...fixed.summary, listed: null, never_used: null,
      never_used_share: null, listing_tokens: null, unused_tokens: null } } as FixedBody
    expect(fixedFinding(unlisted, tool => tool)).toContain('No tool in this period reports the skills it lists.')
    expect(fixedHero(unlisted)?.value).toBe('7.3 k tokens')
    const empty = { ...unlisted, tools: [], files: [], summary: { ...unlisted.summary, sessions: 0, heaviest: null } } as FixedBody
    expect(fixedFinding(empty, tool => tool)).toBe('No session in this period records its fixed context.')
    expect(fixedHero(empty)).toBeUndefined()
  })

  it('stacks each tool by kind on one scale and names the kinds a tool does not report', () => {
    const { ctx } = context(ready)
    const { host, dispose } = mount(() => <FixedContext {...props(ctx)} />)
    const box = card(host, 'fixed')
    const kinds = box.querySelector('[data-chart="fixed-kinds"]')!
    const desktop = kinds.querySelector('[data-row="copilot-desktop"]')!
    expect([...desktop.querySelectorAll('[data-part] button')].map(part => part.textContent)).toEqual(['37 k', '14 k'])
    expect(desktop.querySelector('[data-part="instruction_file"] [role="tooltip"]')!.textContent).toBe('copilot-desktop, instruction ' +
      'files: average 37 k tokens per session (362 sessions of the tool); median 38 k tokens and 2 items in the 362 sessions that ' +
      'record it (100%); estimated from item sizes.')
    expect(desktop.textContent).toContain('not reported: Memory files, Skill listing, MCP instructions, Custom agents, Deferred tool list')
    expect(desktop.textContent).toContain('362 sessions · estimated')
    // The median and 90th percentile of the whole are marks on one axis, their values beside them.
    const spread = box.querySelector('[data-chart="fixed-spread"] [data-row="copilot-desktop"]')!
    expect(spread.querySelector('[data-total]')!.textContent).toBe('51 k · 54 k')
    expect(spread.querySelector('[data-mark="p90"] [role="tooltip"]')!.textContent).toBe('copilot-desktop, 90th percentile fixed ' +
      'context per session: 54 k tokens (estimated). copilot-desktop: average 50 k tokens per session over 362 sessions (estimated); ' +
      'median 51 k tokens, 90th percentile 54 k tokens.')
    const claude = kinds.querySelector('[data-row="claude-code"]')!
    expect(claude.querySelectorAll('[data-part]')).toHaveLength(5)
    expect(claude.textContent).toContain('not reported: Instruction files, Other system prompt')
    const listing = box.querySelector('[data-chart="fixed-listing"] [data-row="claude-code"]')!
    expect([...listing.querySelectorAll('[data-part] button')].map(part => part.textContent)).toEqual(['375 k', '980 k'])
    const file = box.querySelector('[data-chart="fixed-files"] [data-row]')!
    expect(file.textContent).toContain('copilot-desktop · instruction file · largest 32 k tokens · 357 sessions')
    expect(file.querySelector('[data-total]')!.textContent).toBe('30 k tokens per load')
    const skills = box.querySelectorAll('[data-chart="fixed-skills"] [data-row]')
    expect(skills[0].textContent).toContain('5 uses')
    expect(skills[1].textContent).toContain('no use in the period')
    expect(box.textContent).toContain('Skill listing not reported by copilot-cli; their uses are not compared.')
    dispose()
  })

  it('keeps its own loading and error state', () => {
    const { ctx } = context(id => id === 'fixed' ? { data: undefined, status: 'error', error: new Error('Kusto view insights.fixed_context failed') }
      : id === 'orientation' ? { data: undefined, status: 'loading', error: null } : ready(id))
    const { host, dispose } = mount(() => <><FixedContext {...props(ctx)} /><Orientation {...props(ctx)} /><ContextWeight {...props(ctx)} /></>)
    expect(card(host, 'fixed').textContent).toContain('Could not load Fixed context overhead: The request failed.')
    expect(card(host, 'orientation').querySelector('[data-finding]')).toBeNull()
    expect(card(host, 'context').querySelector('[data-finding]')).not.toBeNull()
    dispose()
  })
})

describe('INS-09 · Problem sessions', () => {
  it('says under the title what is counted, and leads with the share of sessions that recorded a signal', () => {
    expect(problemLine(problems)).toBe('Sessions of the period counted by the signals they recorded (repeated compaction, failure ' +
      'streak, failed delegation, API error, open todos, hook failure), per tool, per pair of signals and per project.')
    expect(problemLine(problems)).not.toMatch(/problem|costliest|\d/)
    expect(problemHero(problems)).toEqual({ value: '34%', label: 'of 2,537 sessions recorded one or more signals (868; 709 two or ' +
      'more) · $36 k at list price' })
    const none = { ...problems, tools: [problems.tools[2]], pairs: [], projects: [],
      summary: { sessions: 0, flagged: 0, flagged_share: null, multi: 0, flagged_cost_usd: null, not_reporting: ['codex-cli'] } } as ProblemBody
    expect(problemLine(none)).toBe('No session in this period is of a tool that reports a problem signal.')
    expect(problemHero(none)).toBeUndefined()
  })

  it('draws signals by tool, pairs and projects as heat grids, the small project marked too few, and the counts per tool as 100% bars', () => {
    const { ctx } = context(ready)
    const { host, dispose } = mount(() => <ProblemSessions {...props(ctx)} />)
    const box = card(host, 'problems')
    const projects = box.querySelector('[data-heat="problem-projects"]')!
    const header = [...projects.querySelectorAll('[role="columnheader"]')].map(th => th.textContent)
    // A project with 3 sessions is under the card's minimum of 10: it keeps its column, marked too few and unshaded.
    expect(header).toEqual(['signal ↓ · project →', 'alpha673 of 836 sessions · $632', 'tiny2 of 3 sessions · $500 · too few to compare',
      'Other projects193 sessions flagged · $35 k'])
    const streak = projects.querySelectorAll('[data-row="failure_streak"] [role="cell"]')
    expect(shown(streak[0])).toBe('60072%')
    expect(streak[0].getAttribute('style')).toContain('color-mix(in srgb, var(--color-chart-1) 45%, var(--color-surface))')
    // The rest has no session count of its own to take a share of: a count, no shade.
    expect(shown(streak[2])).toBe('181')
    expect(streak[2].getAttribute('style')).toBeNull()
    // A project under the minimum keeps its column with its count, unshaded.
    expect(streak[1].getAttribute('style')).toBeNull()
    expect(shown(projects.querySelectorAll('[data-row="compaction"] [role="cell"]')[2])).toBe('26')
    expect(box.querySelector('[data-few-projects]')!.textContent).toBe('Drawn unshaded, too few sessions to compare: tiny (3 sessions).')
    expect(box.querySelector('[data-not-reporting]')!.textContent).toBe('No signal is recorded by codex-cli; left out.')
    expect(tip(streak[0])).toBe('alpha, failure streak: 600 sessions, 72% of its 836 sessions. Rule: 3 or more ' +
      'failed tool calls in a row by one agent.')
    const pairs = box.querySelector('[data-heat="problem-pairs"]')!
    const both = pairs.querySelector('[data-cell="failure_streak+hook_failure"]')!
    expect(shown(both)).toBe('670$438')
    expect(tip(both)).toBe('Failure streak and hook failure in the same session: ' +
      '670 sessions (77% of the 868 flagged sessions), their requests cost $438 at list price.')
    expect(shown(pairs.querySelector('[data-cell="failure_streak+failed_delegation"]')!)).toBe('430not reported')
    expect(shown(pairs.querySelector('[data-cell="compaction+api_error"]')!)).toBe('0')
    expect(pairs.querySelectorAll('[data-blank]').length).toBe(10)
    // Per tool: sessions by number of signals, and a grid of the six signals with a signal not recorded hatched.
    const counts = box.querySelector('[data-chart="problem-counts"] [data-row="copilot-cli"]')!
    expect([...counts.querySelectorAll('[data-part] button')].map(part => part.textContent)).toEqual(['683', '', '1,357'])
    expect(counts.querySelector('[data-part="one"] [role="tooltip"]')!.textContent).toBe('copilot-cli: 119 sessions with exactly one ' +
      'signal, 6% of its 2,159 sessions; 802 (37%) recorded one or more, costing $6,014 of $16 k at list price.')
    const tools = box.querySelector('[data-heat="problem-tools"]')!
    expect([...tools.querySelectorAll('[role="columnheader"]')].map(th => th.textContent))
      .toEqual(['signal ↓ · tool →', 'copilot-cli2,159 sessions', 'claude-code378 sessions'])
    expect(shown(tools.querySelector('[data-cell="copilot-cli:failure_streak"]')!)).toBe('74234%')
    expect(shown(tools.querySelector('[data-cell="copilot-cli:api_error"]')!)).toBe('not recorded')
    expect(tip(tools.querySelector('[data-cell="copilot-cli:failure_streak"]')!)).toBe('copilot-cli, failure streak: ' +
      '742 of 2,159 sessions (34%); their requests cost $1,591 at list price. Rule: 3 or more failed tool calls in a row by one agent.')
    expect(tools.querySelector('[data-column="codex-cli"]')).toBeNull()
    dispose()
  })

  it('opens a flagged session in the drawer and keeps its own error state', () => {
    const opened: string[] = []
    const { ctx } = context(ready, opened)
    const { host, dispose } = mount(() => <ProblemSessions {...props(ctx)} />)
    const sessions = host.querySelector<HTMLDetailsElement>('[data-sessions]')!
    sessions.open = true
    flush()
    expect(sessions.textContent).toContain('Repeated compaction, Failure streak, Ended on an API error')
    host.querySelector<HTMLButtonElement>('button[aria-label="Open session s-prob"]')!.click()
    flush()
    expect(opened).toEqual(['s-prob:errors'])
    dispose()
    const failing = context(id => id === 'problems' ? { data: undefined, status: 'error', error: new Error('Kusto view insights.problem_sessions failed') }
      : id === 'fixed' ? { data: undefined, status: 'loading', error: null } : ready(id))
    const second = mount(() => <><ProblemSessions {...props(failing.ctx)} /><FixedContext {...props(failing.ctx)} /><Orientation {...props(failing.ctx)} /></>)
    expect(card(second.host, 'problems').textContent).toContain('Could not load Problem sessions: The request failed.')
    expect(card(second.host, 'fixed').querySelector('[data-finding]')).toBeNull()
    expect(card(second.host, 'orientation').querySelector('[data-finding]')).not.toBeNull()
    second.dispose()
  })
})

describe('INS-PAUSE-CAUSE · The pause tax says what each long pause was', () => {
  const cause = { top: 'tool_running', top_usd: 12, top_share: 0.48, cost_usd: 25, busy_usd: 19, busy_share: 0.76, person_usd: 5, person_share: 0.2 }
  const row = (tool: string, name: string, requests: number, cost: number, share: number) =>
    ({ tool, cause: name, requests, priced: requests, cost_usd: cost, share, buckets: [] })
  const withCauses = {
    ...pause,
    causes: [row('claude-code', 'tool_running', 3, 12, 0.48), row('claude-code', 'other_agent_working', 4, 7, 0.28),
      row('claude-code', 'new_prompt', 2, 5, 0.2), row('claude-code', 'nothing_recorded', 1, 1, 0.04),
      row('copilot-vscode', 'tool_running', 2, 9, 1)],
    cause_tools: [{ tool: 'claude-code', tool_name: 'Bash', program: 'cargo', requests: 2, cost_usd: 8, p50_call_s: 420, max_call_s: 600 },
      { tool: 'copilot-vscode', tool_name: 'run_in_terminal', program: null, requests: 2, cost_usd: 9, p50_call_s: 400, max_call_s: 400 }],
    summary: { ...pause.summary, cause },
  } as unknown as PauseBody

  it('states the cost per recorded cause and the busy and prompt parts, the estimate labelled as one', () => {
    expect(pauseFinding(withCauses, tool => tool)).toBe(`${PAUSE_TEXT} ${PAUSE_CAUSE_TEXT}`)
    expect(causeText(cause as PauseCauseLead)).toBe(` ${PAUSE_CAUSE_TEXT}`)
    // Without a priced long pause, the sentence names no cause; no sentence assigns blame.
    expect(pauseFinding({ ...withCauses, summary: { ...withCauses.summary, cause: null } }, tool => tool)).not.toContain('largest part')
    expect(pauseFinding(withCauses, tool => tool)).not.toMatch(/blame|waited for the person|busy for/)
    expect(pauseHero(withCauses)).toEqual({ value: '$31.75', label: 'at list price for the 25 requests that followed a pause of 5 ' +
      'minutes or more' })
  })

  it('draws buckets as columns per tool, causes as 100% bars, the estimate in its own lane, with the figures on hover', () => {
    const { ctx } = context(id => id === 'pause' ? { data: withCauses, status: 'ready', error: null } : ready(id))
    const { host, dispose } = mount(() => <PauseTax {...props(ctx)} />)
    const box = card(host, 'pause')
    const chart = (name: string) => box.querySelector(`[data-chart="${name}"]`)!
    // Buckets: four columns over the ordered pause lengths, the count over each and its share of the tool under it.
    const requests = chart('pause-requests-claude-code')
    expect([...requests.querySelectorAll('[data-column] [data-total]')].map(total => total.textContent)).toEqual(['1,000', '50', '20', '5'])
    expect([...requests.querySelectorAll('[data-column] small')].map(sub => sub.textContent)).toEqual(['93%', '5%', '2%', '0%'])
    expect(requests.querySelector('[data-part="5_60m"] [role="tooltip"]')!.textContent).toBe('claude-code, pause from 5 to under ' +
      '60 minutes: 20 requests (2% of 1,075), $13.20 at list price (8% of $162), $0.66 per request over 20 priced, cache hits 50% of input.')
    expect(chart('pause-cost-claude-code').querySelector('[data-column="over_60m"] [data-total]')!.textContent).toBe('$18.55')
    // Causes: copilot-vscode is under the card's minimum, so only claude-code is drawn; each segment says its cost and share.
    const causes = chart('pause-causes').querySelectorAll('[data-row]')
    expect([...causes].map(row => row.getAttribute('data-row'))).toEqual(['claude-code'])
    expect(causes[0].querySelectorAll('[data-part]')).toHaveLength(4)
    expect(causes[0].querySelector('[data-part="tool_running"] button')!.textContent).toBe('$12.00 · 48%')
    expect(causes[0].querySelector('[data-total]')!.textContent).toBe('$25.00')
    expect(causes[0].querySelector('[data-part="tool_running"] [role="tooltip"]')!.textContent).toBe('claude-code, A call still ' +
      "running: 3 requests (3 priced), $12.00 at list price, 48% of the tool's $25.00 after pauses of 5 minutes or more. Recorded " +
      `in the pause: a call of the agent ran for at least half the pause. ${PAUSE_CAUSE_TEXT}`)
    // The estimate is drawn beside the measured cost on one scale, named as an estimate, its formula on hover.
    const estimate = chart('pause-estimate').querySelector('[data-row="claude-code"] [data-lane="1"]')!
    expect(estimate.hasAttribute('data-estimate')).toBe(true)
    expect(estimate.querySelector('[data-total]')!.textContent).toBe('$3.00 (estimate)')
    expect(chart('pause-estimate').querySelector('[role="columnheader"][data-estimate]')!.textContent).toBe('Estimate, not measured')
    expect(estimate.querySelector('[role="tooltip"]')!.textContent).toBe(
      'claude-code, estimate: 25 priced requests after a pause of 5 minutes or more × $0.12, the tool\'s average cost per request ' +
      'after a pause under 1 minute = $3.00. Measured cost of the same requests: $31.75; difference $28.75. All compared tools: ' +
      '25 requests after a pause of 5 minutes or more, measured $31.75, estimate $3.00, difference $28.75.')
    // The calls that ran through a pause: one bar per call, its durations beside it.
    const calls = chart('pause-calls').querySelectorAll('[data-row]')
    expect(calls).toHaveLength(1)
    expect(calls[0].textContent).toContain('Bash › cargo')
    expect(calls[0].textContent).toContain('claude-code · 2 pauses · ran 7 min median, 10 min at most')
    expect(calls[0].querySelector('[role="tooltip"]')!.textContent).toBe('Bash › cargo in claude-code: the longest-running call in ' +
      '2 pauses of 5 minutes or more with a call still running; the requests after them cost $8.00 at list price; the call ran ' +
      '7 min at the median, 10 min at most.')
    // Average cost per request by bucket for the compared tool.
    expect(chart('pause-average-claude-code').querySelector('[data-column="over_60m"] [data-total]')!.textContent).toBe('$3.71')
    expect(box.querySelector('[data-few]')?.textContent).toBe('copilot-vscode: 14 requests, too few to compare.')
    dispose()
  })
})

describe('INS-NAME · the subagent sessions and every card session table name a session, never the JSON of its id', () => {
  it('labels a session bar by its title and branch, and its table row by name and branch', () => {
    const pair = JSON.stringify(['host-b', 'abcdef12-3456-7890-abcd-ef1234567890'])
    const named = {
      ...subagents, sessions: [
        { ...subagents.sessions[0], session_id: pair, node_id: 'host-b', title: 'Fix the login page', git_branch: 'feature/login',
          project_path: '/work/app' },
        { ...subagents.sessions[0], session_id: JSON.stringify(['host-b', 'fedcba98-0000-1111-2222-333344445555']), node_id: 'host-b',
          cost_usd: 10, title: null, git_branch: null },
      ],
    }
    const { ctx } = context(id => id === 'subagents' ? { data: named, status: 'ready', error: null } : ready(id))
    const { host, dispose } = mount(() => <Subagents {...props(ctx)} />)
    const names = [...card(host, 'subagents').querySelectorAll('[data-chart="subagent-sessions"] [data-row] > span:first-child')]
    expect(names.map(name => name.firstChild!.textContent)).toEqual(['claude-code · Fix the login page · on feature/login',
      'claude-code · fedcba98'])
    // The name opens the session: its hover keeps the session's title, branch and folder, then says what a click does.
    const hover = names[0].querySelector('[data-open]')!.getAttribute('title')!
    expect(hover.startsWith('Fix the login page\nBranch: feature/login')).toBe(true)
    expect(hover.endsWith('\nClick: Open session Fix the login page')).toBe(true)
    const sessions = card(host, 'subagents').querySelector<HTMLDetailsElement>('[data-sessions]')!
    sessions.open = true
    flush()
    const cells = (col: string) => [...sessions.querySelectorAll(`td[data-col="${col}"]`)]
      .map(cell => cell.querySelector('[data-missing]') ? 'missing' : cell.textContent)
    expect(cells('session_id')).toEqual(['Fix the login page', 'fedcba98'])
    expect(cells('git_branch')).toEqual(['feature/login', 'missing'])
    expect(sessions.querySelector('td[data-col="session_id"]')!.getAttribute('title')).toContain('Branch: feature/login')
    expect(sessions.textContent).not.toContain('["')
    dispose()
  })
})

describe('INS-NAME · a file and a flagged session drawn on a card open their detail', () => {
  /** The card's context with the details it opened recorded. */
  function opening(data: Record<string, InsightBody>) {
    const opened: string[] = []
    const { ctx } = context(card => ({ data: data[card] ?? bodies[card], status: 'ready', error: null }), opened)
    Object.assign(ctx, { openDetail: (detail: { type: string; path?: string }) => opened.push(`${detail.type}:${detail.path}`) })
    return { ctx, opened }
  }
  const click = (host: Element, selector: string) => {
    const name = host.querySelector<HTMLButtonElement>(`${selector} [data-open]`)
    expect(name, selector).toBeTruthy()
    name!.click()
    flush()
  }

  it('opens an instruction file from its fixed-context bar, its kind and tool under its name', () => {
    const withPath = { ...fixed, files: fixed.files.map(file => ({ ...file, path: '/work/app/CLAUDE.md', kind: 'instruction_file' })) } as FixedBody
    const { ctx, opened } = opening({ fixed: withPath })
    const { host, dispose } = mount(() => <FixedContext {...props(ctx)} />)
    click(host, '[data-chart="fixed-files"] [data-row]')
    expect(opened).toEqual(['file:/work/app/CLAUDE.md'])
    dispose()
  })

  it('draws the files read again the most, each opening its detail', () => {
    const files = [{ path: '/work/app/src/big.py', tool: 'copilot-cli', node_id: 'n', nodes: 1, reads: 12, repeat_reads: 9, sessions: 3 }]
    const { ctx, opened } = opening({ rereads: { ...rereads, files } as RereadBody })
    const { host, dispose } = mount(() => <Rereads {...props(ctx)} />)
    const row = host.querySelector('[data-chart="reread-top-files"] [data-row]')!
    expect(row.textContent).toContain('src/big.py')
    click(host, '[data-chart="reread-top-files"] [data-row]')
    expect(opened).toEqual(['file:/work/app/src/big.py'])
    dispose()
  })

  it('takes no room under the title for a stale note that is not shown', () => {
    const { ctx } = opening({})
    const { host, dispose } = mount(() => <Rereads {...props(ctx)} />)
    // The line kept for a stale note follows the title, hidden from readers while the answer is current; the
    // stylesheet gives it no room then (Insights.module.css).
    const kept = card(host, 'rereads').querySelector('h1')!.nextElementSibling!
    expect(kept.getAttribute('aria-hidden')).toBe('true')
    expect(readFileSync(join(__dirname, '../../src/panels/insights/Insights.module.css'), 'utf8'))
      .toContain('.view > h1 + [aria-hidden="true"] { display: none; }')
    dispose()
  })

  it('draws the flagged sessions, most signals first, each opening its errors', () => {
    const { ctx, opened } = opening({})
    const { host, dispose } = mount(() => <ProblemSessions {...props(ctx)} />)
    expect(host.querySelectorAll('[data-chart="problem-sessions"] [data-row]')).toHaveLength(1)
    click(host, '[data-chart="problem-sessions"] [data-row]')
    expect(opened).toEqual(['s-prob:errors'])
    dispose()
  })
})
