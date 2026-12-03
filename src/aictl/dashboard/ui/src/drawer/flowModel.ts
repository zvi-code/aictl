import type { FlowEvent, FlowSummary } from '../data/contract.gen'
import { dayLabel, fmtMs, fmtN, stampSec } from '../design/format'

const tokens = (event: FlowEvent) => (event.tokens?.input ?? 0) + (event.tokens?.output ?? 0)
/** `_turnUnknown`: the server could not number the turns from the session's start; `_turnIndex` only groups them. */
export type PlacedEvent = FlowEvent & { _turnIndex: number; _turnUnknown?: true }

export type EventKind = 'prompt' | 'model' | 'reply' | 'tool' | 'agent' | 'hook' | 'skill' | 'context' | 'error' | 'other'
const kinds: Record<string, EventKind> = {
  user_message: 'prompt', api_call: 'model', api_response: 'reply', tool_use: 'tool', subagent: 'agent',
  subagent_end: 'agent', hook: 'hook', skill_event: 'skill', compaction: 'context', error: 'error',
}
export const kindLabels: Record<EventKind, string> = {
  prompt: 'Prompt', model: 'Model call', reply: 'Reply', tool: 'Tool use', agent: 'Subagent', hook: 'Hook',
  skill: 'Skill', context: 'Context', error: 'Failure', other: 'Event',
}
export const failedEvent = (event: FlowEvent) => event.type === 'error' || String(event.is_error) === 'true' || String(event.success) === 'false'
export const kindOf = (event: FlowEvent): EventKind => failedEvent(event) ? 'error' : kinds[event.type] ?? 'other'
export const eventTokens = (event: FlowEvent) => event.tokens ? tokens(event) : undefined
export function durationOf(event: FlowEvent) {
  const measured = event.duration_ms ?? event.wall_ms
  if (measured != null && measured > 0) return measured
  return event.end_ts != null && event.end_ts > event.ts ? (event.end_ts - event.ts) * 1000 : undefined
}
const pad = (value: number) => String(value).padStart(2, '0')
/** Local wall-clock time with seconds, for events that are seconds apart. Alone it does not say which day: a row
 * shows it only under a header that names the day (oneDayOf); hovers and labels use fullTime. */
export function clockTime(ts: number) {
  const date = new Date(ts * 1000)
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}
/** The day and local time with seconds, "Dec 1 10:00:41": what a hover, a title or a screen reader says of a time. */
export const fullTime = (ts: number) => stampSec(ts)
/** The day all *times* fall on ("Dec 1"), or undefined when they fall on more than one day (or there are none). */
export function oneDayOf(times: Iterable<number>): string | undefined {
  let first: number | undefined, key: string | undefined
  for (const ts of times) {
    const date = new Date(ts * 1000).toDateString()
    if (first === undefined) { first = ts; key = date } else if (date !== key) return undefined
  }
  return first === undefined ? undefined : dayLabel(first)
}
/** A row's time: the clock alone when every row is on one *day* (its header names the day), else with its day. */
export const rowTime = (ts: number, day: string | undefined) => day ? clockTime(ts) : fullTime(ts)

export function mergeSplitPrompts(events: readonly FlowEvent[]) {
  const merged: FlowEvent[] = []
  for (let index = 0; index < events.length; index++) {
    const first = events[index], second = events[index + 1]
    if (first.type === 'user_message' && second?.type === 'user_message'
        && first.step_key && first.step_key === second.step_key && !!first.redacted !== !!second.redacted) {
      const [metrics, retained] = first.redacted ? [first, second] : [second, first]
      merged.push({
        ...metrics, ...retained, redacted: false,
        tokens: tokens(metrics) >= tokens(retained) ? metrics.tokens : retained.tokens,
        api_calls: metrics.api_calls || retained.api_calls,
        duration_ms: metrics.duration_ms || retained.duration_ms,
        wall_ms: metrics.wall_ms || retained.wall_ms,
        end_ts: metrics.end_ts ?? retained.end_ts,
        model: metrics.model || retained.model,
      })
      index++
    } else merged.push(first)
  }
  return merged
}

export function flowModel(raw: readonly FlowEvent[], summary?: Pick<FlowSummary, 'total_turns' | 'omitted_events'> & Partial<Pick<FlowSummary, 'session_turns'>>) {
  const merged = mergeSplitPrompts(raw)
  const prompts = merged.reduce((count, event) => count + Number(event.type === 'user_message'), 0)
  let turn = Math.max(0, (summary?.total_turns ?? prompts) - prompts)
  if (!turn && merged[0]?.type !== 'user_message' && (summary?.omitted_events ?? 0) > 0) turn = 1
  // The server numbers turns from the session's start; a flow it could not number (its count failed) has no
  // turn_index and states no session_turns: the turns are grouped by their order here, but their numbers are not shown.
  const unknown = summary != null && 'session_turns' in summary && summary.session_turns == null && !merged.some(event => event.turn_index != null)
  const events: PlacedEvent[] = merged.map(event => {
    if (event.type === 'user_message') turn++
    return { ...event, _turnIndex: event.turn_index ?? turn, ...unknown ? { _turnUnknown: true as const } : {} }
  })
  return { events, turnGroups: [...new Set(events.map(event => event._turnIndex))].filter(index => index > 0) }
}

/** Steps among loaded events, counted as the server counts them: one per step identity (`step`) of the flow. */
export function loadedSteps(events: readonly FlowEvent[], fallback: number) {
  const steps = new Set<number>()
  for (const event of events) if (event.step != null) steps.add(event.step)
  return steps.size || fallback
}

/**
 * The line that says what of the session is loaded: "Loaded 970 of 15,372 steps" once the server has read the
 * session from its start (its step count is then the session's); before that the session's step count is not
 * known, so the line counts what is: the loaded steps, and the loaded requests of all the session's requests.
 * Never more loaded than the total: the loaded counts are of events the server sent, and its totals count those.
 */
export function loadedLine(loaded: { steps: number; requests: number }, summary: FlowSummary | undefined, filtered: boolean) {
  if (filtered) return `Loaded ${fmtN(loaded.steps)} matching steps`
  if (summary?.step_numbers && summary.total_steps != null) {
    return `Loaded ${fmtN(Math.min(loaded.steps, summary.total_steps))} of ${fmtN(summary.total_steps)} steps`
  }
  const requests = summary?.session_requests
  return requests == null ? `Loaded ${fmtN(loaded.steps)} steps`
    : `Loaded ${fmtN(loaded.steps)} steps · ${fmtN(Math.min(loaded.requests, requests))} of ${fmtN(requests)} requests`
}

export const skillPhase = (phase?: string | null) => ({
  loaded: 'Loaded', invoked: 'Invoked', reported: 'Reported in context', resolved: 'Resolved',
} as Record<string, string>)[phase ?? ''] ?? (phase || 'Not reported')

export function eventIdentity(event: FlowEvent) {
  return JSON.stringify([event.step_key, event.type, event.ts, event.source, event.phase, event.subtype,
    event.agent_id, event.turn_id, event.tool_call_id, event.name ?? event.to, event.span_id,
    // Parallel calls of one tool in the same instant differ by their arguments.
    event.type === 'tool_use' ? event.target ?? event.params ?? event.input_preview : undefined,
    ...event.type === 'api_call' && (event.request_key || event.api_call_id) ? [event.request_key || event.api_call_id] : []])
}

export function describe(event: FlowEvent) {
  switch (event.type) {
    case 'user_message': return event.redacted ? 'Prompt · text not retained' : event.preview || event.message || 'Prompt'
    case 'api_call': return `${event.model || 'Model call'} · ${fmtN(tokens(event))} tokens${event.ttft_ms != null ? ` · ${fmtMs(event.ttft_ms)} to first token` : ''}`
    case 'api_response': return event.response_preview ? `Reply · ${event.response_preview}` : 'Reply'
    case 'skill_event': return `Skill: ${event.name || 'Not reported'} · ${skillPhase(event.phase)}${event.reported_spans != null ? ` · ${event.reported_spans} distinct spans` : ''}`
    case 'error': return `Error: ${event.error_type || event.error_message || 'Not reported'}`
    default: return event.name || event.to || event.type.replaceAll('_', ' ')
  }
}

export function inputOf(event: FlowEvent) {
  if (event.type === 'user_message' || event.type === 'task_prompt') return event.redacted ? undefined : event.message || event.preview
  return event.request_preview || event.params || event.input_preview || event.prompt || event.hook_input || event.target
}

export function outputOf(event: FlowEvent) {
  return event.response || event.response_preview || event.result_summary || event.result_preview || event.error_message || event.hook_output
}

/** A time (seconds) as the value of a datetime-local input, to the second, in local time. */
export function localInput(ts: number) {
  const date = new Date(ts * 1000), pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

/** The filter Flow opens with when it is asked to show one window of time (a turn): the custom range, applied. The
 * window starts a second early, since a prompt is matched within a second, and ends at the whole second before its
 * end, so the next turn's prompt (its end) stays out. */
export function openingWindow(window: { since: number; until: number } | undefined) {
  if (!window || !(window.until > window.since)) return undefined
  const since = Math.max(0, Math.floor(window.since) - 1), until = Math.max(since + 1, Math.floor(window.until))
  return { draft: { range: 'custom', start: localInput(since), end: localInput(until) }, applied: { since, until } }
}

export function flowBounds(range: string, end?: number | null, startInput = '', endInput = '') {
  if (range === 'whole') return {}
  if (range === 'custom') {
    const since = new Date(startInput).getTime() / 1000, until = new Date(endInput).getTime() / 1000
    if (!Number.isFinite(since) || !Number.isFinite(until) || since < 0 || since >= until) {
      return { error: 'Enter valid local times, with the end after the start.' }
    }
    return { since: Math.floor(since), until: Math.ceil(until) }
  }
  if (end == null) return { error: 'The session end time has not been reported.' }
  return { since: Math.max(0, Math.floor(end - Number(range))), until: Math.ceil(end) }
}
