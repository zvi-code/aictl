import type { FlowEvent } from '../data/contract.gen'
import { eventIdentity } from '../drawer/flowModel'
import type { Answers, SavedAnswer } from './bundle'

/**
 * Answers an offline copy gives without a saved read of their own, from what the copy holds for the whole session:
 * a model call's thinking and a step's source evidence from the session's bulk reads (/api/board/agent/offline, the
 * server's offline_details), and Flow with a filter or a window from the whole loaded flow. Each answers in the
 * shape of its route, so the page reads it as it reads the route.
 */

const BASE = 'http://offline.invalid'
const json = (value: unknown): SavedAnswer => ({ status: 200, type: 'application/json', body: JSON.stringify(value) })
type Row = Record<string, unknown>

// Each saved answer is parsed once: a long session's flow is tens of megabytes.
const parsedOnce = new WeakMap<SavedAnswer, Row | null>()
function parsed(answer: SavedAnswer | undefined): Row | undefined {
  if (!answer || answer.status !== 200) return
  if (!parsedOnce.has(answer)) {
    try { parsedOnce.set(answer, JSON.parse(answer.body) as Row) } catch { parsedOnce.set(answer, null) }
  }
  return parsedOnce.get(answer) ?? undefined
}

/** The saved answers of *route*, with their parameters. */
export function saved(answers: Answers, route: string) {
  const out: { params: URLSearchParams; body: Row }[] = []
  for (const [key, answer] of Object.entries(answers)) {
    const url = new URL(key, BASE)
    if (url.pathname !== route) continue
    const body = parsed(answer)
    if (body) out.push({ params: url.searchParams, body })
  }
  return out
}

function bulk(answers: Answers, part: string) {
  return saved(answers, '/api/board/agent/offline').find(item => item.params.get('part') === part)?.body
}

// ── Thinking ───────────────────────────────────────────────────────

type Block = Row & { call_ts: number; call_agent: string; block_index?: number | null; ts: number; thinking_key: string }

/** /api/board/thinking: the blocks of the model call at `ts` of `agent` (within a millisecond, the nearest call), or
 * the one block of `key`; as thinking.call_thinking and one_block give them. */
export function deriveThinking(params: URLSearchParams, answers: Answers): SavedAnswer | undefined {
  const all = bulk(answers, 'thinking')?.blocks as Block[] | undefined
  if (!all) return
  const strip = (block: Block) => {
    const kept: Row = { ...block }
    delete kept.call_ts
    delete kept.call_agent
    return kept
  }
  const key = params.get('key')
  if (key) {
    const found = all.filter(block => block.thinking_key === key)
    return json({ ts: found[0]?.ts ?? null, agent_id: found[0]?.agent_id ?? '', blocks: found.map(strip) })
  }
  const ts = Number(params.get('ts'))
  if (!params.has('ts') || !Number.isFinite(ts)) return
  const agent = params.get('agent') ?? ''
  const near = all.filter(block => block.call_agent === agent && Math.abs(block.call_ts - ts) < 1e-3)
  const nearest = near.reduce<number | undefined>((best, block) =>
    best === undefined || Math.abs(block.call_ts - ts) < Math.abs(best - ts) ? block.call_ts : best, undefined)
  const blocks = near.filter(block => block.call_ts === nearest)
    .sort((a, b) => (a.block_index ?? -1) - (b.block_index ?? -1) || a.ts - b.ts || a.thinking_key.localeCompare(b.thinking_key))
  return json({ ts, agent_id: agent, blocks: blocks.map(strip) })
}

// ── Source evidence ────────────────────────────────────────────────

const EVIDENCE_FILTERS = ['kind', 'agent_id', 'turn_id', 'round_id', 'tool_call_id', 'request_id', 'step_key', 'message_id', 'trace_id', 'span_id']
const SEARCHED = ['kind', 'name', 'role', 'phase', 'tool_call_id', 'turn_id', 'agent_id', 'text']
const str = (value: unknown) => value == null ? '' : String(value)

/** /api/session-evidence: a page of the session's source steps, as sequence.evidence gives it (session_evidence). */
export function deriveEvidence(params: URLSearchParams, answers: Answers): SavedAnswer | undefined {
  const rows = bulk(answers, 'evidence')?.rows as Row[] | undefined
  if (!rows || params.get('counts') === '1') return
  const limit = Math.min(100, Math.max(1, Number(params.get('limit') || 100)))
  const offset = Math.max(0, Number(params.get('offset') || 0))
  const group = ({ model_input: 'usage', skills_mcp: 'inputs' } as Record<string, string>)[params.get('context_group') ?? '']
    ?? params.get('context_group') ?? ''
  const terms = [...new Set((params.get('q') ?? '').toLowerCase().match(/[^\W_]+/gu) ?? [])]
  const filters = EVIDENCE_FILTERS.flatMap(name => params.get(name) ? [[name, params.get(name)!] as const] : [])
  const array = (value: unknown) => Array.isArray(value) ? value.length : 0
  let matched = rows.filter(row => {
    const kind = str(row.kind), name = str(row.name), phase = str(row.phase)
    if (group === 'usage' && !(['round', 'model_call', 'span'].includes(kind) && (row.input_tokens != null || row.output_tokens != null))) return false
    if (group === 'changes' && !(kind === 'session_command' || (kind === 'context' && (name === 'reset' ||
      ['compact', 'reset', 'truncat'].some(part => phase.toLowerCase().includes(part)))))) return false
    if (group === 'inputs' && !(kind === 'skill' || array(row.reported_skills) || array(row.reported_mcp_servers))) return false
    if (filters.some(([field, value]) => str(row[field]) !== value)) return false
    return terms.every(term => SEARCHED.some(field => str(row[field]).toLowerCase().includes(term)))
  })
  // A context group lists the newest first.
  if (group) matched = [...matched].reverse()
  const detail = params.has('step_key')
  const page = matched.slice(offset, offset + limit).map(row => {
    if (detail) return row
    const rest = { ...row }
    delete rest.text
    return rest
  })
  return json({ session_id: params.get('session_id'), rows: page, has_more: matched.length > offset + limit, offset, limit })
}

// ── Flow ───────────────────────────────────────────────────────────

const CATEGORY: Record<string, string> = {
  user_message: 'messages', api_response: 'messages', api_call: 'models', error: 'models', tool_use: 'tools', subagent: 'agents',
  subagent_end: 'agents', task_prompt: 'agents', compaction: 'context', hook: 'hooks', session_start: 'lifecycle',
  session_end: 'lifecycle', session_resumed: 'lifecycle', session_shutdown: 'lifecycle', task_summary: 'messages',
  session_command: 'lifecycle', context_update: 'context', skill_event: 'skills',
}
const META = ['type', 'subtype', 'agent_id', 'agent_name', 'model', 'from', 'to', 'hook_name', 'source', 'name', 'phase',
  'error_type', 'finish_reason', 'decision', 'turn_id', 'tool_call_id', 'exit_code']
const TEXT = ['message', 'preview', 'prompt', 'response', 'response_preview', 'target', 'params', 'input_preview',
  'request_preview', 'result_summary', 'result_preview', 'error_message', 'hook_input', 'hook_output', 'summary']
/** Parameters that choose which events of the flow a read gives (flow_filters.select_events), and its window. */
const FILTERS = ['q', 'category', 'tool_name', 'flow_agent', 'failed', 'skill_name', 'skill_phase']
const WINDOW = ['since', 'until']
const PAGING = ['limit', 'offset', 'load', 'at']
const LIFECYCLE = new Set(['session_start', 'session_end', 'session_resumed', 'session_shutdown'])

type Flow = { turns: FlowEvent[]; summary?: Row; scope?: Row } & Row
type Event = FlowEvent & Row

/** The events of a flow read that `select_events` keeps for the filters of *params*, and the flow's facts. */
export function selectEvents(events: readonly Event[], params: URLSearchParams, allowText = true) {
  const q = params.get('q') ?? '', category = params.get('category') ?? '', toolName = params.get('tool_name') ?? ''
  const agentName = params.get('flow_agent') ?? '', failed = ['1', 'true'].includes(params.get('failed') ?? '')
  const skillName = (params.get('skill_name') ?? '').toLowerCase(), skillPhase = params.get('skill_phase') ?? ''
  const terms = q.toLowerCase().split(/\s+/).filter(Boolean)
  const tools = new Set<string>(), agents = new Set<string>(), models = new Set<string>(), skills = new Set<string>()
  const visible: Event[] = []
  for (const event of events) {
    const kind = event.type
    const tool = kind === 'tool_use' ? str(event.to) || undefined : undefined
    const agent = str(event.agent_id) || undefined
    const skill = kind === 'skill_event' ? str(event.name) || undefined : undefined
    if (skill) skills.add(skill)
    if (tool) tools.add(tool)
    if (agent) agents.add(agent)
    if (event.model) models.add(String(event.model))
    const categoryMatch = category === 'prompts' ? kind === 'user_message' : !category || CATEGORY[kind] === category
    if (!categoryMatch || (toolName && tool !== toolName) || (agentName && agent !== agentName)
      || (skillName && (skill ?? '').toLowerCase() !== skillName) || (skillPhase && (!skill || event.phase !== skillPhase))) continue
    if (failed && !(kind === 'error' || [true, 'true'].includes(event.is_error as never) || [false, 'false'].includes(event.success as never))) continue
    if (terms.length) {
      const keys = category === 'prompts' ? (allowText ? ['message'] : []) : [...META, ...(allowText ? TEXT : [])]
      const values = keys.filter(key => event[key] != null).map(key => String(event[key])).join(' ').toLowerCase()
      if (!terms.every(term => values.includes(term))) continue
    }
    visible.push(event)
  }
  const fold = (set: Set<string>) => [...set].sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()))
  return { visible, scope: { total: events.length, matched: visible.length, start: events[0]?.ts ?? null,
    end: events.length ? Math.max(...events.map(event => Number(event.end_ts ?? event.ts))) : null,
    tools: fold(tools), agents: [...agents].sort(), models: [...models].sort(), skills: fold(skills) } }
}

const clip = (text: unknown, limit: number) => {
  const words = String(text ?? '').split(/\s+/).filter(Boolean).join(' ')
  return words.length > limit ? words.slice(0, limit - 1) + '…' : words
}

/** Where each turn starts among *events* and what it holds (flow_projection._turn_marks). */
export function turnMarks(events: readonly Event[]) {
  const marks: Row[] = []
  events.forEach((event, index) => {
    const turn = event.turn_index
    if (turn == null) return
    if (!marks.length || marks.at(-1)!.turn !== turn) {
      marks.push({ turn, offset: index, ts: event.ts, end_ts: event.ts, events: 0, tokens: 0, tools: 0, errors: 0, subagents: 0, prompt: '' })
    }
    const mark = marks.at(-1)! as Record<string, number | string | unknown>
    const kind = event.type
    mark.events = Number(mark.events) + 1
    const ofSession = LIFECYCLE.has(kind) || (kind === 'context_update' && event.source === 'session.shutdown')
    if (!ofSession) mark.end_ts = Math.max(Number(mark.end_ts), Number(event.end_ts ?? event.ts))
    mark.tokens = Math.max(Number(mark.tokens), Number(event.rt_tokens ?? 0))
    mark.tools = Number(mark.tools) + Number(kind === 'tool_use')
    mark.subagents = Number(mark.subagents) + Number(kind === 'subagent' && event.counted !== false)
    mark.errors = Number(mark.errors) + Number(kind === 'error' || !!event.is_error || (kind === 'tool_use' && event.success === false))
    if (kind === 'user_message' && !mark.prompt) mark.prompt = clip(event.preview ?? event.message, 120)
  })
  return marks
}

const without = (params: URLSearchParams, names: readonly string[]) => {
  const out = new URLSearchParams()
  for (const [key, value] of params) if (!names.includes(key)) out.append(key, value)
  out.sort()
  return out.toString()
}

const wholeOnce = new WeakMap<Answers, Map<string, ReturnType<typeof readWhole>>>()
/** Every event of the saved reads of one flow request (its windows, oldest first), each once, and its newest head. */
export function wholeFlow(answers: Answers, base: string) {
  let kept = wholeOnce.get(answers)
  if (!kept) wholeOnce.set(answers, kept = new Map())
  if (!kept.has(base)) kept.set(base, readWhole(answers, base))
  return kept.get(base)
}

function readWhole(answers: Answers, base: string) {
  const windows = saved(answers, '/api/board/agent/flow')
    .filter(item => without(item.params, PAGING) === base && Array.isArray(item.body.turns))
    .map(item => ({ ...item, flow: item.body as Flow }))
  if (!windows.length) return
  const head = windows.find(item => !item.params.has('offset') && !item.params.has('at'))?.flow ?? windows[0].flow
  const offsetOf = (flow: Flow) => Number(flow.summary?.offset ?? 0)
  const seen = new Set<string>()
  const events: Event[] = []
  for (const { flow } of [...windows].sort((a, b) => offsetOf(a.flow) - offsetOf(b.flow))) {
    for (const event of flow.turns as Event[]) {
      const identity = eventIdentity(event)
      if (seen.has(identity)) continue
      seen.add(identity)
      events.push(event)
    }
  }
  return { head, events }
}

/** /api/board/agent/flow with a filter, a window or a position the copy did not save: the matching events of the whole
 * flow the copy holds, in one window that starts at the first of them, with the flow's summary. */
export function deriveFlow(params: URLSearchParams, answers: Answers): SavedAnswer | undefined {
  const skills = params.get('category') === 'skills' || params.has('skill_name') || params.has('skill_phase')
  // The skills filters read the session's skill evidence: the saved read of category=skills holds all of it.
  const baseParams = new URLSearchParams(without(params, [...FILTERS, ...WINDOW, ...PAGING]))
  if (skills) baseParams.set('category', 'skills')
  baseParams.sort()
  const whole = wholeFlow(answers, baseParams.toString())
  if (!whole) return
  const since = params.has('since') ? Number(params.get('since')) : -Infinity
  const until = params.has('until') ? Number(params.get('until')) : Infinity
  const inWindow = whole.events.filter(event => event.ts >= since && event.ts < until)
  const filters = new URLSearchParams(params)
  if (skills) filters.delete('category')
  const allowText = whole.head.capture_mode !== 'metadata' && whole.head.capture_mode !== 'off'
  const { visible, scope } = selectEvents(inWindow, filters, allowText)
  const at = params.has('at') ? Number(params.get('at')) : undefined
  // The model call of `at` (within a millisecond), else the first event at or after it, else the last (_position_at).
  let atOffset: number | undefined
  if (at !== undefined && visible.length) {
    const call = visible.findIndex(event => event.type === 'api_call' && Math.abs(event.ts - at) < 1e-3)
    const after = visible.findIndex(event => event.ts >= at)
    atOffset = call >= 0 ? call : after >= 0 ? after : visible.length - 1
  }
  const summary = { ...whole.head.summary, offset: 0, first_offset: 0, matched_events: visible.length, shown_events: visible.length,
    omitted_events: 0, older_events: false, complete: true, turn_marks: turnMarks(visible),
    ...(at !== undefined ? { at_offset: atOffset ?? null } : {}) }
  return json({ ...whole.head, turns: visible, summary, scope: skills ? whole.head.scope : scope })
}

/** The derived answer of *url*, when the copy holds what it is made from. */
export function derive(url: string, answers: Answers): SavedAnswer | undefined {
  const parsedUrl = new URL(url, BASE)
  switch (parsedUrl.pathname) {
    case '/api/board/thinking': return deriveThinking(parsedUrl.searchParams, answers)
    case '/api/session-evidence': return deriveEvidence(parsedUrl.searchParams, answers)
    case '/api/board/agent/flow': return deriveFlow(parsedUrl.searchParams, answers)
  }
}
