import { fmtDur, fmtMoney, fmtN, fmtNum, fmtUsd } from '../design/format'

type NumberValue = number | null | undefined
import { isServingNode, nodeNoun } from '../data/nodeNames'
import { recordNode } from './shared'

/** The stored report of one session (investigations/engine.py): a header, a section per analyzer and, read per
 * section, the section's list rows. */
export type FocusPick = { turn: number; value: number; ts?: number | null }
export type Section = {
  section: string; status?: string; outcome?: string; run?: number; items?: number; error?: string
  computed_at?: number | null; duration_ms?: number | null; data?: Record<string, unknown> | null
}
export type Investigation = {
  investigation_id?: string; session_id: string; status: string; run?: number; error?: string
  started_at?: number | null; updated_at?: number | null; finished_at?: number | null; covered_through?: number | null
  covered_requests?: number | null; covered_tool_calls?: number | null; covered_turns?: number | null
  sections_total?: number; sections_computed?: number; sections_reused?: number; sections_failed?: number
  text_kept?: boolean; sections: Section[]
}
export type Item = { ordinal: number; kind: string; ts?: number | null; name: string; agent_id?: string; detail: Record<string, unknown> }
export type Answer = { investigation: Investigation | null; source: string; items?: Item[] }

export const READ_ROUTE = '/api/board/investigation'
export const START_ROUTE = '/api/board/investigations/start'

type Format = (value: NumberValue) => string
/** The exact form of a figure, for a hover: a cost to the cent, a count of tokens to the token. */
const exactOf = (format: Format): Format => format === fmtUsd ? fmtMoney : format
const exactTokens: Format = value => `${fmtNum(value)} tokens`

/** The turns a reader can jump to, each picked by the largest value of one figure (turn 0, before the first prompt,
 * is never one). The value is said in the figure's own unit; `exact` is its hover. */
export const FOCUS: readonly { key: string; label: string; format: Format; exact: Format }[] = ([
  { key: 'costliest', label: 'Costliest', format: fmtUsd },
  { key: 'most_commits', label: 'Most commits', format: value => `${fmtNum(value)} commits` },
  { key: 'most_failures', label: 'Most failed calls', format: value => `${fmtNum(value)} failed` },
  { key: 'longest', label: 'Longest', format: fmtDur },
  { key: 'most_requests', label: 'Most requests', format: value => `${fmtNum(value)} requests` },
  { key: 'most_tool_calls', label: 'Most tool calls', format: value => `${fmtNum(value)} calls` },
  { key: 'largest_context', label: 'Largest context', format: value => `${fmtN(value)} tokens` },
  { key: 'most_subagents', label: 'Most subagents', format: value => `${fmtNum(value)} subagents` },
  { key: 'most_writes', label: 'Most file writes', format: value => `${fmtNum(value)} writes` },
] as { key: string; label: string; format: Format }[]).map(item =>
  ({ ...item, exact: item.key === 'largest_context' ? exactTokens : exactOf(item.format) }))

/** What a bar of the turn chart measures: the field of a turn's row and how its value reads. */
export const TURN_MEASURES: readonly { id: string; label: string; field: string; format: Format; exact: Format }[] = ([
  { id: 'cost', label: 'Cost', field: 'cost_usd', format: fmtUsd },
  { id: 'requests', label: 'Requests', field: 'requests', format: fmtNum },
  { id: 'calls', label: 'Tool calls', field: 'calls', format: fmtNum },
  { id: 'failures', label: 'Failed calls', field: 'failures', format: fmtNum },
  { id: 'commits', label: 'Commits', field: 'commits', format: fmtNum },
  { id: 'writes', label: 'File writes', field: 'writes', format: fmtNum },
  { id: 'duration', label: 'Duration', field: 'duration_s', format: fmtDur },
  { id: 'context', label: 'Context peak', field: 'ctx_peak', format: value => `${fmtN(value)} tokens` },
] as { id: string; label: string; field: string; format: Format }[]).map(item =>
  ({ ...item, exact: item.id === 'context' ? exactTokens : exactOf(item.format) }))

const num = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? value : undefined

/** Every figure of one turn, for its bar's hover: the reader sees the data behind the bar without opening it. */
export function turnText(turn: Record<string, unknown>, when: (ts: number) => string): string {
  const parts = [`Turn ${num(turn.turn) ?? '?'}`]
  const ts = num(turn.ts) ?? num(turn.first_ts)
  if (ts != null) parts.push(when(ts))
  for (const measure of TURN_MEASURES) {
    const value = num(turn[measure.field])
    if (value != null) parts.push(`${measure.label}: ${measure.exact(value)}`)
  }
  const spawns = num(turn.spawns)
  if (spawns) parts.push(`Subagents: ${fmtNum(spawns)}`)
  return parts.join(' · ')
}

/** The heights of the bars, 0..1 of the largest value; a turn without the figure has no bar. */
export function barHeights(turns: readonly Record<string, unknown>[], field: string): number[] {
  const values = turns.map(turn => num(turn[field]) ?? 0)
  const top = Math.max(0, ...values)
  return values.map(value => top > 0 ? value / top : 0)
}

/** The session's milestones in time order, each with how long after the session's start it came. */
const MILESTONES: readonly [string, string][] = [
  ['started_ts', 'Session started'], ['first_prompt_ts', 'First prompt'], ['first_request_ts', 'First model request'],
  ['first_call_ts', 'First tool call'], ['first_write_ts', 'First file write'], ['first_test_ts', 'First test run'],
  ['first_passed_test_ts', 'First passing test run'], ['first_commit_ts', 'First commit'], ['last_prompt_ts', 'Last prompt'],
  ['last_call_ts', 'Last tool call'], ['ended_ts', 'Session ended'],
]
export function milestones(summary: Record<string, unknown> | null | undefined) {
  const start = num(summary?.started_ts)
  return MILESTONES.flatMap(([field, label]) => {
    const ts = num(summary?.[field])
    return ts == null ? [] : [{ id: field, label, ts, after_s: start == null ? undefined : Math.max(0, ts - start) }]
  }).sort((a, b) => a.ts - b.ts)
}

/** The drawer id of a subagent of the session: `session/agent`, qualified by the session's node outside This node. */
export function subagentId(session: string, agent: string): string {
  const node = recordNode(session)
  if (node == null) return `${session}/${agent}`
  const raw = (JSON.parse(session) as string[])[1]
  return JSON.stringify([node, `${raw}/${agent}`])
}

/** Whether this dashboard can investigate the session: an investigation runs on the node that serves the dashboard,
 * over the session's raw id. The reason is the button's hover when it cannot. */
export function startable(scope: 'local' | 'node' | 'fleet', session: string | undefined): { id?: string; reason?: string } {
  if (!session) return { reason: 'The session is still being read.' }
  if (scope === 'local') return { id: session }
  const node = recordNode(session)
  if (node == null) return { id: session }
  if (isServingNode(node)) return { id: (JSON.parse(session) as string[])[1] }
  return { reason: `The session is recorded on ${nodeNoun(node)}: an investigation runs on the node that holds the session, from that node's dashboard.` }
}

export const sectionOf = (investigation: Investigation | null | undefined, name: string) =>
  investigation?.sections.find(section => section.section === name)
export const dataOf = (investigation: Investigation | null | undefined, name: string): Record<string, unknown> =>
  sectionOf(investigation, name)?.data ?? {}
