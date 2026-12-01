import type { BoardAgentRow, FlowSummary } from '../data/contract.gen'
import { fmtDur, fmtMs, fmtN, fmtUsd } from '../design/format'
import { definitions } from './flowSteps'
import { sessionSpan } from './sessionSpan'

export type Figure = { label: string; value: string; title: string; tone?: 'danger' }

type Row = Pick<BoardAgentRow, 'msgs' | 'tool_calls' | 'failures' | 'input' | 'output' | 'cache_read' | 'cache_write'
  | 'cost_usd' | 'started_at' | 'last_activity_at'>

/**
 * The figures row of Flow: the whole session's (or the subagent's) numbers, never those of the events read so far.
 *
 * A long flow is read newest first, so its summary counts the segments read: for a session of 36,000 calls the row
 * showed Turn 68's 1,000 calls as the session's. The agent's row (the header's) is the whole session's, by the same
 * definitions as the header and the other tabs: requests, tool calls, failed tool calls, prompts, tokens, cost and the
 * span from the first to the last recorded activity. The figures only the flow knows (steps, failed requests, time to
 * first token) are shown once the flow is read from its start. Without the row (a subagent's flow shown as its
 * whole session), the summary's figures are shown, said to be of the events read when the flow is not read whole.
 */
export function flowFigures(summary: FlowSummary, options: { agentScope: boolean; complete: boolean; row?: Row }): Figure[] {
  const { agentScope, complete, row } = options
  const scope = agentScope ? 'this subagent' : 'this session'
  const read = complete ? '' : ' Of the events read so far: older events are read on demand.'
  const priced = summary.priced_calls ?? 0
  const known = <T,>(value: T | null | undefined, make: (value: T) => Figure) => value == null ? [] : [make(value)]
  const steps = complete ? [{ label: 'Steps', value: fmtN(summary.total_steps),
    title: `Model rounds with their tool calls, plus prompts, subagents, compactions, skills and errors, in ${scope}.` }] : []
  const task = { label: 'Task', value: summary.total_turns ? fmtN(summary.total_turns) : 'none recorded',
    title: 'The task the main agent gave this subagent: its prompt.' }
  const ttft = complete && summary.ttft_ms != null ? [{ label: 'First token', value: fmtMs(summary.ttft_ms),
    title: `${definitions.ttft} Median over ${fmtN(summary.ttft_calls)} requests.` }] : []
  if (row) {
    const span = sessionSpan(row)
    return [
      ...steps,
      ...known(row.msgs?.assistant, value => ({ label: 'Requests', value: fmtN(value), title: `Model requests of ${scope}, as the header counts them.` })),
      ...known(row.tool_calls, value => ({ label: 'Tool calls', value: fmtN(value), title: `Tool calls of ${scope}, as the Tool calls tab counts them.` })),
      ...known(row.failures, value => ({ label: 'Failed tool calls', value: fmtN(value), tone: value ? 'danger' as const : undefined,
        title: `Failed tool calls of ${scope}, as the Failures tab counts them.` })),
      ...complete && summary.failed_requests ? [{ label: 'Failed requests', value: fmtN(summary.failed_requests), tone: 'danger' as const,
        title: `Failed model requests of ${scope}.` }] : [],
      ...agentScope ? [task] : known(row.msgs?.user, value => ({ label: 'Prompts', value: fmtN(value),
        title: 'Prompts a person gave the agent in this session: its turns, as the Turns tab counts them.' })),
      ...known(row.input, value => ({ label: 'Tokens in', value: fmtN(value), title: definitions.input })),
      ...known(row.output, value => ({ label: 'Tokens out', value: fmtN(value), title: definitions.output })),
      ...known(row.cache_read, value => ({ label: 'Cache read', value: fmtN(value), title: definitions.cacheRead })),
      ...known(row.cache_write, value => ({ label: 'Cache write', value: fmtN(value), title: definitions.cacheWrite })),
      ...known(row.cost_usd, value => ({ label: 'Cost', value: fmtUsd(value), title: `${definitions.cost} The cost of ${scope}, as the header gives it.` })),
      ...known(span.seconds, value => ({ label: 'Wall time', value: fmtDur(value), title: 'From the first to the last activity recorded, as the header gives it.' })),
      ...ttft,
    ]
  }
  const calls = summary.total_api_calls
  return [
    ...steps,
    { label: 'Requests', value: fmtN(calls), title: `Model requests in this flow.${read}` },
    { label: 'Tool calls', value: fmtN(summary.total_tool_uses), title: `Tool calls in this flow.${read}` },
    { label: 'Failures', value: fmtN(summary.errors), title: `Failed model requests, failed tool calls and errors in this flow.${read}`,
      tone: summary.errors ? 'danger' : undefined },
    agentScope ? task
      : { label: 'Prompts', value: summary.total_turns || !calls ? fmtN(summary.total_turns) : 'none recorded',
        title: summary.total_turns || !calls ? `Prompts a person gave the agent in this flow.${read}`
          : 'This flow has model requests but no recorded prompt: the prompt rows are not in the store for this range.' },
    { label: 'Tokens in', value: fmtN(summary.total_input_tokens), title: `${definitions.input}${read}` },
    { label: 'Tokens out', value: fmtN(summary.total_output_tokens), title: `${definitions.output}${read}` },
    { label: 'Cache read', value: fmtN(summary.total_cache_tokens), title: `${definitions.cacheRead}${read}` },
    ...summary.total_cache_creation_tokens != null ? [{ label: 'Cache write', value: fmtN(summary.total_cache_creation_tokens), title: `${definitions.cacheWrite}${read}` }] : [],
    ...summary.total_cost_usd != null ? [{ label: 'Cost', value: fmtUsd(summary.total_cost_usd),
      title: `${definitions.cost} Summed over ${fmtN(priced)} of ${fmtN(calls)} requests that have a price.${read}` }] : [],
    { label: 'Wall time', value: fmtDur(summary.duration_s), title: `Time from the first event of this flow to the end of its last one.${read}` },
    ...ttft,
  ]
}

/** What the figures row counts, said beside it. */
export function figuresScope(options: { agentScope: boolean; complete: boolean; row: boolean }) {
  const whole = options.agentScope ? 'Whole subagent' : 'Whole session'
  return options.row || options.complete ? whole : `${options.agentScope ? 'Subagent' : 'Session'} events read so far`
}
