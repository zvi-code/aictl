import type { FlowEvent } from '../data/contract.gen'
import { parseDrawerSessionIdentity, type V2ThinkingTraceRow } from '../data/v2'
import { eventIdentity } from '../drawer/flowModel'
import { callGroup, skillOfCall, toolKey } from '../drawer/flowSteps'
import { changesOf } from '../drawer/flowEvidenceModel'
import type { Answers, SavedAnswer } from './bundle'
import { CONTENT_READS, missingLayerText } from './layers'

/**
 * Answers an offline copy gives without a saved read of their own, from what the copy holds for the whole session:
 * a model call's thinking and a step's source evidence from the session's bulk reads (/api/board/agent/offline, the
 * server's offline_details), Flow with a filter or a window from the whole loaded flow, and each drawer a step opens
 * (tool, group of calls, skill, file, failure, prompt) from the session's rows. Each answers in the shape of its
 * route, so the page reads it as it reads the route.
 */

const BASE = 'http://offline.invalid'
const json = (value: unknown): SavedAnswer => ({ status: 200, type: 'application/json', body: JSON.stringify(value) })
type Row = Record<string, unknown>
/** The layers the copy holds (OfflineMeta.layers); undefined for a copy saved before layers, which holds what it holds. */
type Layers = readonly string[] | undefined
/** A view whose data is in a layer the copy was saved without: it names that layer. */
const missingLayer = (label: string): SavedAnswer => ({ status: 404, type: 'application/json',
  body: JSON.stringify({ error: missingLayerText(label), offline: true }) })
const lacks = (layers: Layers, id: string) => !!layers && !layers.includes(id)

/** What a derived drawer says of a figure the session's rows cannot give (it is null, and named in `offline_missing`). */
export const NOT_IN_COPY = 'Not in this copy: the live drawer reads it from the store.'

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

const traceIndexes = new WeakMap<Answers, Map<string, Map<string, V2ThinkingTraceRow | null>>>()
const traceKey = (b: Pick<Block, 'thinking_key' | 'block_index' | 'ts'> | V2ThinkingTraceRow) =>
  JSON.stringify([b.thinking_key, b.block_index ?? null, b.ts == null ? null : Math.round(b.ts * 1000)])

/** Older thinking.session bulk answers have only the inline prefix and the call association.
 * Join only an unambiguous block from a saved trace of the same session and node. */
function traceBlocks(answers: Answers, session: string, scopedNode: string | null) {
  const { sessionId, nodeId } = parseDrawerSessionIdentity(session)
  const node = nodeId ?? scopedNode
  const scope = JSON.stringify([sessionId, node])
  let indexes = traceIndexes.get(answers)
  if (!indexes) traceIndexes.set(answers, indexes = new Map())
  let blocks = indexes.get(scope)
  if (blocks) return blocks
  indexes.set(scope, blocks = new Map())
  for (const { params, body } of saved(answers, '/api/v2/session/thinking')) {
    if (params.get('session_id') !== sessionId || !Array.isArray(body.rows)) continue
    for (const b of body.rows as V2ThinkingTraceRow[]) {
      if (b.row_type !== 'block' || b.session_id !== sessionId || (node && node !== b.node_id)) continue
      const key = traceKey(b)
      blocks.set(key, blocks.has(key) ? null : b)
    }
  }
  return blocks
}

/** /api/board/thinking: the blocks of the model call at `ts` of `agent` (within a millisecond, the nearest call), or
 * the one block of `key`; as thinking.call_thinking and one_block give them. */
export function deriveThinking(params: URLSearchParams, answers: Answers, layers?: Layers): SavedAnswer | undefined {
  const source = bulk(answers, 'thinking')
  const all = source?.blocks as Block[] | undefined
  if (!all) return lacks(layers, 'thinking') ? missingLayer('Thinking text') : undefined
  const session = params.get('session_id') ?? ''
  if (session && typeof source?.session_id === 'string') {
    const savedId = parseDrawerSessionIdentity(source.session_id), asked = parseDrawerSessionIdentity(session)
    if (savedId.sessionId !== asked.sessionId || (savedId.nodeId && asked.nodeId && savedId.nodeId !== asked.nodeId)) return
  }
  const traces = traceBlocks(answers, session, params.get('node_id'))
  const strip = (row: Block) => {
    const block: Row = { ...row }
    delete block.call_ts
    delete block.call_agent
    const trace = traces.get(traceKey(row))
    if (!trace) return block
    for (const key of ['provider', 'block_kind', 'visibility_class', 'has_encrypted_content', 'encrypted_bytes',
      'has_signature', 'duration_ms', 'blob_hash'] as const) {
      block[key] ??= trace[key]
    }
    block.content_state ??= trace.text_state
    const withheld = block.text_state === 'not_kept' || block.text_state === 'expired' ||
      block.content_state === 'withheld' || trace.text_state === 'withheld'
    if (withheld || block.visibility_class !== 'visible' || trace.visibility_class !== 'visible') {
      block.text = ''
      if (withheld) block.block_title = ''
    } else {
      block.block_title ||= trace.block_title
      if (trace.text_state === 'reassembled' && trace.text) {
        block.text = trace.text
        block.content_state = 'reassembled'
        block.text_state = 'kept'
      }
    }
    return block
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
export function deriveEvidence(params: URLSearchParams, answers: Answers, layers?: Layers): SavedAnswer | undefined {
  const rows = bulk(answers, 'evidence')?.rows as Row[] | undefined
  if (!rows) return lacks(layers, 'evidence') ? missingLayer('Source evidence') : undefined
  if (params.get('counts') === '1') return evidenceCounts(params, rows)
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

/** /api/session-evidence?counts=1: how many source steps the session has, in all and of each kind, from the bulk
 * rows (session_step_counts). A tool call kind also has its calls: its distinct tool call ids (a call has two steps). */
function evidenceCounts(params: URLSearchParams, rows: readonly Row[]): SavedAnswer {
  const kinds = new Map<string, { steps: number; calls: Set<string> }>()
  for (const row of rows) {
    const kind = str(row.kind)
    if (!kinds.has(kind)) kinds.set(kind, { steps: 0, calls: new Set() })
    const item = kinds.get(kind)!
    item.steps++
    if (row.tool_call_id) item.calls.add(str(row.tool_call_id))
  }
  const list = [...kinds].map(([kind, item]) => ({ kind, steps: item.steps, ...(item.calls.size ? { calls: item.calls.size } : {}) }))
  return json({ session_id: params.get('session_id'), rows: [], has_more: false, offset: 0, limit: 0,
    total: list.reduce((sum, item) => sum + item.steps, 0), kinds: list })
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
/** The events of a flow read without a limit, and the most one read gives (FLOW_DEFAULT_EVENTS, MAX_FLOW_EVENTS). */
const FLOW_DEFAULT = 500
const FLOW_MAX = 10000
const LIFECYCLE = new Set(['session_start', 'session_end', 'session_resumed', 'session_shutdown'])

type Flow = { turns: FlowEvent[]; summary?: Row; scope?: Row } & Row
type Event = FlowEvent & Row

// Mirrors the edit branch of classify_tool_category for copies made before tools had a category.
const legacyEdit = (tool: string) => !/^(?:mcp_|read_|view_|get_file|list_dir)|\//.test(tool) &&
  (/edit|patch|^(?:write_|create_file)/.test(tool) || ['create', 'write', 'str_replace', 'insert', 'replace_string_in_file',
    'multi_replace_string_in_file', 'delete_file', 'rename_file'].includes(tool))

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
    const categoryMatch = category === 'prompts' ? kind === 'user_message'
      : category === 'thinking' ? kind === 'api_call' && !!(event.thinking_preview?.length || event.thinking_tokens || event.reasoning_tokens || event.thinking_chars || event.thinking_dropped_blocks)
      : category === 'edits' ? kind === 'tool_use' && (changesOf(event).length || (event.category ? event.category === 'edit' : legacyEdit((tool ?? '').trim().toLowerCase())))
      : !category || CATEGORY[kind] === category
    if (!categoryMatch || (toolName && tool !== toolName) || (agentName && agent !== agentName)
      || (skillName && (skill ?? '').toLowerCase() !== skillName) || (skillPhase && (!skill || event.phase !== skillPhase))) continue
    if (failed && !(kind === 'error' || [true, 'true'].includes(event.is_error as never) || [false, 'false'].includes(event.success as never))) continue
    if (terms.length) {
      const keys = category === 'prompts' ? (allowText ? ['message'] : []) : [...META, ...(allowText ? TEXT : [])]
      const values = keys.filter(key => event[key] != null).map(key => String(event[key]))
      if (event.thinking_dropped_reasons) values.push(...event.thinking_dropped_reasons)
      if (allowText) {
        for (const b of event.thinking_preview ?? []) if (b.visibility_class === 'visible') values.push(b.excerpt, b.block_title ?? '')
        for (const change of changesOf(event)) values.push(change.path)
      }
      const haystack = values.join(' ').toLowerCase()
      if (!terms.every(term => haystack.includes(term))) continue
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
/** Every event of the saved reads of one flow request, in the server's order, each once, with its position, and the
 * request's head. */
export function wholeFlow(answers: Answers, base: string) {
  let kept = wholeOnce.get(answers)
  if (!kept) wholeOnce.set(answers, kept = new Map())
  if (!kept.has(base)) kept.set(base, readWhole(answers, base))
  return kept.get(base)
}

/** Where a window of the flow starts among the server's positions (flowPages' windowStart). */
const startOf = (flow: Flow) => Number(flow.summary?.offset ?? flow.summary?.omitted_events ?? 0)

/**
 * The flow as the Flow tab assembles it from its windows (flowPages): each window placed at the server's positions,
 * only windows of the head's flow_epoch (another epoch counts positions from another start, so its rows would land on
 * the wrong positions and show twice or not at all), a position read twice kept once with the head's row, then each
 * event once by eventIdentity, at its first position, with the newest row read for it.
 */
function readWhole(answers: Answers, base: string) {
  const windows = saved(answers, '/api/board/agent/flow')
    .filter(item => without(item.params, PAGING) === base && Array.isArray(item.body.turns))
    .map(item => ({ ...item, flow: item.body as Flow, head: !item.params.has('offset') && !item.params.has('at') }))
  if (!windows.length) return
  const head = windows.find(item => item.head)?.flow ?? windows[0].flow
  const epoch = String(head.summary?.flow_epoch ?? '')
  const placed = new Map<number, Event>()
  // The head is placed last: its rows are the ones the tab shows over an older window's (flowPages' events).
  for (const { flow } of windows.filter(item => String(item.flow.summary?.flow_epoch ?? '') === epoch)
    .sort((a, b) => Number(a.flow === head) - Number(b.flow === head) || startOf(a.flow) - startOf(b.flow))) {
    const start = startOf(flow)
    const rows = flow.turns as Event[]
    rows.forEach((event, index) => placed.set(start + index, event))
  }
  const byIdentity = new Map<string, { event: Event; position: number }>()
  for (const position of [...placed.keys()].sort((a, b) => a - b)) {
    const event = placed.get(position)!
    const identity = eventIdentity(event)
    const known = byIdentity.get(identity)
    byIdentity.set(identity, { event, position: known?.position ?? position })
  }
  const kept = [...byIdentity.values()]
  return { head, events: kept.map(item => item.event), positions: kept.map(item => item.position),
    first: kept.length ? kept[0].position : startOf(head) }
}

/** A window of the unfiltered flow by the server's positions, as the route gives it (flow_projection): `offset` and
 * `limit` choose it, without an offset the newest `limit` events; `at` states the position of its event. The copy
 * holds every older event it read, so nothing older is offered. */
function flowWindow(params: URLSearchParams, whole: NonNullable<ReturnType<typeof readWhole>>): SavedAnswer {
  const { events, positions, first, head } = whole
  const limit = Math.max(1, Math.min(Number(params.get('limit') || FLOW_DEFAULT), FLOW_MAX))
  const end = positions.length ? positions.at(-1)! + 1 : first
  const from = params.has('offset') ? Math.max(first, Math.min(Number(params.get('offset')), end)) : Math.max(first, end - limit)
  const shown: Event[] = []
  positions.forEach((position, index) => { if (position >= from && position < from + limit) shown.push(events[index]) })
  const at = params.has('at') ? Number(params.get('at')) : undefined
  let atOffset: number | null | undefined
  if (at !== undefined) {
    const call = events.findIndex(event => event.type === 'api_call' && Math.abs(event.ts - at) < 1e-3)
    const after = events.findIndex(event => event.ts >= at)
    const index = call >= 0 ? call : after >= 0 ? after : events.length - 1
    atOffset = index >= 0 ? positions[index] : null
  }
  const summary = { ...head.summary, offset: from, first_offset: first, matched_events: end, shown_events: shown.length,
    omitted_events: from - first, older_events: false, complete: true,
    ...(at !== undefined ? { at_offset: atOffset ?? null } : {}) }
  return json({ ...head, turns: shown, summary })
}

/** /api/board/agent/flow the copy did not save: a window of the whole flow by position, or with a filter or a clock
 * window, the matching events of the whole flow the copy holds, in one window that starts at the first of them, with
 * the flow's summary. */
export function deriveFlow(params: URLSearchParams, answers: Answers): SavedAnswer | undefined {
  const skills = params.get('category') === 'skills' || params.has('skill_name') || params.has('skill_phase')
  // The skills filters read the session's skill evidence: the saved read of category=skills holds all of it.
  const baseParams = new URLSearchParams(without(params, [...FILTERS, ...WINDOW, ...PAGING]))
  if (skills) baseParams.set('category', 'skills')
  baseParams.sort()
  const whole = wholeFlow(answers, baseParams.toString())
  if (!whole) return
  // Unfiltered, a read gives the very window the server gives: the tab fits it among the windows it has by position.
  if (![...FILTERS, ...WINDOW].some(name => params.has(name))) return flowWindow(params, whole)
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

/** Whether *url* reads an older window of the unfiltered flow by position: the copy makes it from the whole flow of
 * the head's flow_epoch, even when it saved a read of its own (that read may be of another epoch). */
export function olderWindow(url: string) {
  const parsedUrl = new URL(url, BASE)
  return parsedUrl.pathname === '/api/board/agent/flow' && parsedUrl.searchParams.has('offset')
    && ![...FILTERS, ...WINDOW].some(name => parsedUrl.searchParams.has(name))
}

// ── Drawers ────────────────────────────────────────────────────────
//
// A copy reads no drawer at save time: a tool, group of calls, skill, file, failure or prompt drawer is made here from
// the session's saved rows, with the figures the live drawer shows (counts, failures, durations, last use, rows). The
// live drawer covers the board's window; these cover the session alone, and the drawer says so (OtherDetail).

/** The note a drawer made in a copy carries: its rows are this session's. */
export const SESSION_NOTE = "This session's calls (offline copy)"

/** The session's whole flow: the saved head of the unfiltered flow (no filter, window or position) and its windows. */
function sessionFlow(answers: Answers) {
  const head = saved(answers, '/api/board/agent/flow').find(item => Array.isArray(item.body.turns)
    && ![...FILTERS, ...WINDOW, 'offset', 'at'].some(name => item.params.has(name)))
  return head ? wholeFlow(answers, without(head.params, PAGING)) : undefined
}

/** The value at quantile *q* of ascending *sorted* (nearest rank), or null when there is none. */
export const quantile = (sorted: readonly number[], q: number) =>
  sorted.length ? sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))] : null

/** A call that failed, as select_events reads it: the flags may come as booleans or as the strings 'true'/'false'. */
export const failedCall = (event: Event) => [false, 'false'].includes(event.success as never) || [true, 'true'].includes(event.is_error as never)
const durationOf = (event: Event) => typeof event.duration_ms === 'number' ? event.duration_ms : null

/** The figures of a group of calls (ToolDetailRow): calls, failures, total, p50, p95 and longest duration. */
export function callFigures(events: readonly Event[]) {
  const times = events.map(durationOf).filter((value): value is number => value !== null).sort((a, b) => a - b)
  return { calls: events.length, failed: events.filter(failedCall).length,
    total_ms: times.length ? times.reduce((sum, value) => sum + value, 0) : null,
    p50_ms: quantile(times, 0.5), p95_ms: quantile(times, 0.95), max_ms: times.length ? times.at(-1)! : null }
}

/** /api/board/tool: the session's calls of tool `name`, kept to one group (`kind`, `detail`) when it names one. */
export function deriveTool(params: URLSearchParams, answers: Answers): SavedAnswer | undefined {
  const whole = sessionFlow(answers)
  if (!whole) return
  const name = params.get('name') ?? ''
  const title = str(whole.head.title)
  const all = whole.events.filter(event => event.type === 'tool_use' && toolKey(event) === name)
    .map(event => ({ event, group: callGroup(event) ?? { kind: '', detail: '' } }))
  const groups = new Map<string, { kind: string; detail: string; events: Event[] }>()
  for (const { event, group } of all) {
    const id = `${group.kind}\u0000${group.detail}`
    if (!groups.has(id)) groups.set(id, { ...group, events: [] })
    groups.get(id)!.events.push(event)
  }
  const kind = params.get('kind'), detail = params.get('detail')
  const chosen = detail === null ? all : all.filter(({ group }) => group.detail === detail && (kind === null || group.kind === kind))
  const calls = chosen.map(({ event, group }) => ({ ts: event.ts, target: str(event.target), agent_id: str(event.agent_id), title,
    duration_ms: durationOf(event), failed: failedCall(event), confirm: event.confirm ?? null, detail_kind: group.kind, detail: group.detail }))
    .sort((a, b) => b.ts - a.ts)
  const details = [...groups.values()].map(group => ({ kind: group.kind, detail: group.detail, ...callFigures(group.events) }))
    .sort((a, b) => b.calls - a.calls)
  return json({ name, total: chosen.length, kind, detail, details, calls, offline_note: SESSION_NOTE })
}

/** /api/board/skill: the session's uses of skill `name`: its skill events and the Skill tool calls that started it. */
export function deriveSkill(params: URLSearchParams, answers: Answers): SavedAnswer | undefined {
  const whole = sessionFlow(answers)
  if (!whole) return
  const name = params.get('name') ?? ''
  const skills = saved(answers, '/api/board/agent/flow').find(item => item.params.get('category') === 'skills')
  const events = [...((skills?.body.turns as Event[] | undefined) ?? []).filter(event => event.type === 'skill_event' && str(event.name) === name),
    ...whole.events.filter(event => event.type === 'tool_use' && skillOfCall(event) === name)]
  const seen = new Set<string>()
  const uses = events.filter(event => {
    const id = `${event.ts}\u0000${str(event.agent_id)}`
    return !seen.has(id) && !!seen.add(id)
  }).sort((a, b) => b.ts - a.ts)
  const title = str(whole.head.title)
  const calls = uses.map(event => ({ agent_id: str(event.agent_id), project: str(whole.head.project), title,
    tool: str(whole.head.tool), trigger: event.phase ? str(event.phase) : null, ts: event.ts }))
  const times = uses.map(event => event.ts)
  // The skill's file reads and its locations on disk come from the store and the node, not from the session's rows.
  return json({ name, agents: new Set(uses.map(event => str(event.agent_id))).size, file_reads: null,
    first_ts: times.length ? Math.min(...times) : null, last_ts: times.length ? Math.max(...times) : null,
    total_uses: uses.length, uses: uses.length, calls, reads: null, locations: null, offline_note: SESSION_NOTE,
    offline_missing: ['file_reads', 'reads', 'locations'] })
}

/** The path a call wrote, from its input or its target. */
function pathOfCall(event: Event) {
  try {
    const input = JSON.parse(str(event.params) || '{}') as Record<string, unknown>
    for (const key of ['file_path', 'path', 'notebook_path', 'filePath']) if (typeof input[key] === 'string') return input[key] as string
  } catch { /* not JSON */ }
  return str(event.target)
}
const WRITES = /edit|write|patch|notebook|create|replace|insert/i

/** /api/board/file: the session's edits of `path`, from the calls that wrote it. The diff and each edit's line counts
 * are not in the session's rows: they are null, and named in `offline_missing`. */
export function deriveFile(params: URLSearchParams, answers: Answers): SavedAnswer | undefined {
  const whole = sessionFlow(answers)
  const file = params.get('path') ?? (() => { try { return JSON.parse(params.get('record') ?? '[]')[1] as string } catch { return '' } })()
  if (!whole || !file) return
  const title = str(whole.head.title)
  const edits = whole.events.filter(event => event.type === 'tool_use' && WRITES.test(toolKey(event)) && pathOfCall(event) === file)
    .map(event => ({ ts: event.ts, agent_id: str(event.agent_id), title, lines_added: null, lines_removed: null }))
    .sort((a, b) => b.ts - a.ts)
  return json({ path: file, diff_as_of: null, edits, diff: null, offline_note: SESSION_NOTE,
    offline_missing: ['diff', 'lines_added', 'lines_removed'] })
}

/** The text of a failure's first line with numbers removed, as the board groups failures (board_projection
 * _error_key_text). */
const errorKeyText = (text: unknown) => {
  const line = str(text).trim().split(/\r?\n/)[0] ?? ''
  return line.replace(/\d+/g, '#').slice(0, 80)
}

/** The board's key of a failed flow event (_tool_error_key, _api_error_key), or undefined when it did not fail. */
export function failureKey(event: Event) {
  if (event.type === 'tool_use' && failedCall(event)) {
    return `tool:${toolKey(event)}:${errorKeyText(event.error_message ?? event.result_summary ?? event.result_preview)}`
  }
  if (event.type === 'error' || (event.type === 'api_call' && failedCall(event))) {
    return `api:${str(event.error_type) || 'error'}:${str(event.http_status ?? event.status ?? '')}`
  }
}

/** /api/board/error: the session's failures of `key`, from the saved failure list (the "Failures and loops" layer), else
 * from the flow's own failed events. */
export function deriveError(params: URLSearchParams, answers: Answers): SavedAnswer | undefined {
  const key = params.get('key') ?? ''
  const whole = sessionFlow(answers)
  const title = str(whole?.head.title)
  const reads = saved(answers, '/api/board/agent').filter(item => item.params.get('part') === 'errors' || item.params.get('list') === 'errors')
  let items: { ts: number; detail: string; agent_id: string; title: string }[]
  if (reads.length) {
    const seen = new Set<string>()
    items = reads.flatMap(item => (item.body.errors ?? item.body.rows ?? []) as Row[])
      .filter(row => row.key === key && !seen.has(`${row.ts}\u0000${str(row.detail)}`) && !!seen.add(`${row.ts}\u0000${str(row.detail)}`))
      .map(row => ({ ts: Number(row.ts), detail: str(row.detail), agent_id: str(row.agent_id), title }))
  } else if (whole) {
    items = whole.events.filter(event => failureKey(event) === key).map(event => ({ ts: event.ts,
      detail: str(event.error_message ?? event.result_summary ?? event.result_preview ?? event.error_type).split('\n')[0],
      agent_id: str(event.agent_id), title }))
  } else return missingLayer('Failures and loops')
  items.sort((a, b) => b.ts - a.ts)
  return json({ key, label: items[0]?.detail || key, total: items.length, offset: 0, truncated: false, items, offline_note: SESSION_NOTE })
}

/** The MCP server of a tool call: its recorded server, else the server its name carries (mcp__server__tool). */
const mcpServerOf = (event: Event) => str(event.mcp_server) || /^mcp__(.+?)__/.exec(toolKey(event))?.[1] || ''

/** /api/board/mcp/server: the session's calls of the MCP server `id`, from the flow's tool calls (mcp_server_detail's
 * shape). The calls over time and the other sessions are the board's, not in the copy. */
export function deriveMcpServer(params: URLSearchParams, answers: Answers): SavedAnswer | undefined {
  const whole = sessionFlow(answers)
  if (!whole) return
  const id = params.get('id') ?? ''
  const server = id.replace(/^mcp:/, '')
  const calls = whole.events.filter(event => event.type === 'tool_use' && mcpServerOf(event) === server)
  const byTool = new Map<string, Event[]>()
  for (const event of calls) byTool.set(toolKey(event), [...byTool.get(toolKey(event)) ?? [], event])
  const figures = callFigures(calls)
  const group = calls.length ? { kind: 'mcp', label: server, calls: figures.calls, sessions: 1, failures: figures.failed,
    fail_rate: figures.calls ? figures.failed / figures.calls : null, total_ms: figures.total_ms, p50_ms: figures.p50_ms,
    p95_ms: figures.p95_ms, output_bytes: null, est_tokens: null, time_share: null,
    tools: [...byTool].map(([name, events]) => {
      const each = callFigures(events)
      return { name, calls: each.calls, sessions: 1, failures: each.failed, total_ms: each.total_ms, p50_ms: each.p50_ms,
        p95_ms: each.p95_ms, output_bytes: null, est_tokens: null, last_ts: Math.max(...events.map(event => event.ts)) }
    }).sort((a, b) => b.calls - a.calls) } : null
  const errors = new Map<string, Row & { count: number; last_ts: number }>()
  for (const event of calls) {
    const key = failureKey(event)
    if (!key) continue
    const known = errors.get(key) ?? { key, tool: toolKey(event), count: 0, last_ts: event.ts,
      sample: str(event.error_message ?? event.result_summary ?? event.result_preview).split('\n')[0].slice(0, 200) || null }
    known.count++
    known.last_ts = Math.max(known.last_ts, event.ts)
    errors.set(key, known)
  }
  const times = calls.map(event => event.ts)
  return json({ id, label: server, group, series: [], bucket_s: 0,
    errors: [...errors.values()].sort((a, b) => b.count - a.count || b.last_ts - a.last_ts),
    failures_read: figures.failed, failures_total: figures.failed,
    sessions: calls.length ? [{ session_id: str(whole.head.session_id), node_id: null, title: str(whole.head.title) || str(whole.head.session_id),
      calls: figures.calls, failures: figures.failed, total_ms: figures.total_ms, output_bytes: null,
      first_ts: Math.min(...times), last_ts: Math.max(...times), tools: [...byTool.keys()].sort() }] : [],
    sessions_total: calls.length ? 1 : 0, definitions: [], range: null, query: null, offline_note: SESSION_NOTE })
}

/** /api/board/memory/versions: the versions of `path` this session made, from its saved memory changes (Flow's memory
 * part). Versions other sessions made are the store's, not in the copy. */
export function deriveMemoryVersions(params: URLSearchParams, answers: Answers): SavedAnswer | undefined {
  const file = params.get('path') ?? (() => { try { return JSON.parse(params.get('record') ?? '[]')[1] as string } catch { return '' } })()
  const parts = saved(answers, '/api/board/agent').filter(item => item.params.get('part') === 'memory')
  if (!parts.length || !file) return
  const title = str(sessionFlow(answers)?.head.title)
  const session = str(sessionFlow(answers)?.head.session_id)
  const seen = new Set<string>()
  const changes = parts.flatMap(item => (item.body.memory_changes ?? []) as Row[])
    .filter(row => row.path === file && !seen.has(`${row.ts}\u0000${str(row.after_hash)}`) && !!seen.add(`${row.ts}\u0000${str(row.after_hash)}`))
    .sort((a, b) => Number(b.ts) - Number(a.ts))
  return json({ path: file, mechanism: str(changes[0]?.mechanism), offline_note: SESSION_NOTE,
    versions: changes.map(row => ({ ts: Number(row.ts), origin: 'session', session_id: session, title, agent_id: str(row.agent_id),
      actor: str(row.actor), operation: str(row.operation), content_hash: str(row.after_hash),
      size_bytes: typeof row.after_bytes === 'number' ? row.after_bytes : null, before_hash: str(row.before_hash),
      before_source: str(row.before_source), after_source: str(row.after_source),
      lines_added: typeof row.lines_added === 'number' ? row.lines_added : null,
      lines_removed: typeof row.lines_removed === 'number' ? row.lines_removed : null, state: '' })) })
}

/** A memory diff or a rewind point's files the copy did not save: without the memory layer it names the layer; with it,
 * the read was past the cap. */
function deriveContent(layers: Layers): SavedAnswer | undefined {
  if (lacks(layers, 'memory')) return missingLayer('Memory and rewind points')
  if (layers) return { status: 404, type: 'application/json', body: JSON.stringify({ offline: true,
    error: `Left out of this copy: it reads at most ${CONTENT_READS} memory diffs and rewind-point files.` }) }
}

/** /api/board/prompt: the prompt at `ts` and what answering it took, as prompts.detail counts it: every event from the
 * prompt to the main agent's next prompt; its model calls (subagents' too), their token and cost sums (null without a
 * call), the summed duration of the timed calls as reply_ms (null when none is timed), and its tool calls other than
 * permission prompts. */
export function derivePrompt(params: URLSearchParams, answers: Answers): SavedAnswer | undefined {
  const whole = sessionFlow(answers)
  const ts = Number(params.get('ts'))
  if (!whole || !params.has('ts') || !Number.isFinite(ts)) return
  const prompt = whole.events.find(event => event.type === 'user_message' && Math.abs(event.ts - ts) < 1e-3)
  if (!prompt) return missingLayer('Flow')
  const main = str(prompt.agent_id)
  const next = whole.events.find(event => event.type === 'user_message' && event.ts > prompt.ts && str(event.agent_id) === main)
  const inWindow = whole.events.filter(event => event.ts >= prompt.ts && (!next || event.ts < next.ts))
  const calls = inWindow.filter(event => event.type === 'api_call')
  const sum = (pick: (event: Event) => unknown) => calls.reduce((total, event) => {
    const value = pick(event)
    return total + (typeof value === 'number' ? value : 0)
  }, 0)
  const counted = (value: number) => calls.length ? value : null
  const timed = calls.map(durationOf).filter((value): value is number => value !== null && value !== 0)
  const tokens = (event: Event) => (event.tokens ?? {}) as Record<string, unknown>
  const cost = sum(event => event.cost_usd)
  return json({ text: str(prompt.message ?? prompt.preview), prompt_file: null, project: str(whole.head.project),
    title: str(whole.head.title), input: counted(sum(event => tokens(event).input)), output: counted(sum(event => tokens(event).output)),
    cache_read: counted(sum(event => tokens(event).cache_read)), cache_write: counted(sum(event => tokens(event).cache_creation)),
    cost_usd: cost || null, calls: calls.length,
    subagent_calls: counted(calls.filter(event => !!event.parent_agent_id || str(event.agent_id) !== main).length),
    reply_ms: timed.length ? timed.reduce((total, value) => total + value, 0) : null,
    tool_calls: inWindow.filter(event => event.type === 'tool_use' && !toolKey(event).startsWith('permission:')).length,
    offline_note: SESSION_NOTE })
}

/** The derived answer of *url*, when the copy holds what it is made from; else, when a layer the copy was saved
 * without (*layers*) would hold it, a 404 that names that layer. */
export function derive(url: string, answers: Answers, layers?: Layers): SavedAnswer | undefined {
  const parsedUrl = new URL(url, BASE)
  switch (parsedUrl.pathname) {
    case '/api/board/thinking': return deriveThinking(parsedUrl.searchParams, answers, layers)
    case '/api/session-evidence': return deriveEvidence(parsedUrl.searchParams, answers, layers)
    case '/api/board/mcp/server': return deriveMcpServer(parsedUrl.searchParams, answers)
    case '/api/board/memory/versions': return deriveMemoryVersions(parsedUrl.searchParams, answers)
    case '/api/board/memory/diff':
    case '/api/board/agent/checkpoint/files': return deriveContent(layers)
    case '/api/board/agent/flow': return deriveFlow(parsedUrl.searchParams, answers)
    case '/api/board/tool': return deriveTool(parsedUrl.searchParams, answers)
    case '/api/board/skill': return deriveSkill(parsedUrl.searchParams, answers)
    case '/api/board/file': return deriveFile(parsedUrl.searchParams, answers)
    case '/api/board/error': return deriveError(parsedUrl.searchParams, answers)
    case '/api/board/prompt': return derivePrompt(parsedUrl.searchParams, answers)
  }
}
