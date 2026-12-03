/**
 * The model of the Flow diagram: the steps of a session as a sequence diagram. Each actor has a lane (the model, the
 * skills, each kind of tool, the subagents), time goes down, and an arrow goes from the one that acted to what it
 * called. The person has no lane: a prompt heads its turn's row, and a reply is a mark at the end of the model's box.
 * The lane says what a thing is, so no colour has to be decoded. Pure, tested without a browser.
 */
import type { FlowEvent } from '../data/contract.gen'
import { callHeadline, contextOf, programName, shortTarget, workOf } from './chartModel'
import { failedEvent } from './flowModel'
import { firstLine, skillEvidence, stepTitle, toolKey, type Step } from './flowSteps'
import { isShellTool } from './shellCommand'

export type LaneId = 'model' | 'skill' | 'run' | 'read' | 'edit' | 'web' | 'mcp' | 'context' | 'ask' | 'other' | 'agent'

/** The lanes from the start of the row to its end: who decides, then what it used, then whom it handed work. */
export const LANE_ORDER: readonly LaneId[] = ['model', 'skill', 'run', 'read', 'edit', 'web', 'mcp', 'context', 'ask', 'other', 'agent']

/** The name of each lane and, in a few words, what a box in it is. Both are written in the lane's head. */
export const laneText: Record<LaneId, { name: string; what: string }> = {
  model: { name: 'Model', what: 'each request: its time · its context' },
  skill: { name: 'Skills', what: 'skills it invoked' },
  run: { name: 'Commands', what: 'shell commands, and waits on their output' },
  read: { name: 'Read and search', what: 'files it read or searched' },
  edit: { name: 'Edit and write', what: 'files it changed' },
  web: { name: 'Web', what: 'pages it fetched, searched or published' },
  mcp: { name: 'MCP tools', what: 'calls to MCP servers' },
  context: { name: 'Own notes', what: 'its todo list, intent, plan, memory and context' },
  ask: { name: 'To the person', what: 'questions it waits on, files and notices it sends' },
  other: { name: 'Other tools', what: 'tools of no kind above' },
  agent: { name: 'Subagents', what: 'work handed to them' },
}

/** The context of one request: the total the model read, and its parts when reported. */
export interface NodeContext { total: number; input?: number; cacheRead?: number; cacheWrite?: number }

/**
 * One box of a step. `actor`: the one that acted in this step (the model, or a subagent's model). `target`: what it
 * called. `note`: something that happened with no call (a compaction, an error, a session event).
 */
export interface DiagramNode {
  lane: LaneId
  role: 'actor' | 'target' | 'note'
  text: string
  /** Milliseconds from the start of this box's work to its end, when reported. */
  ms?: number
  /** How many calls the box stands for. */
  calls: number
  failed: boolean
  /** The tokens the request read (input, cache read, cache write): on the box of a model request. */
  context?: NodeContext
  /** The model answered in this step: its reply, or '' when its text is not stored. A mark at the end of the box. */
  reply?: string
  /** The model named in the box: it changed here and the box has no arrow to carry the name. */
  model?: string
  /** Source records, including keyed thinking previews and verified per-tool file effects. */
  call?: FlowEvent
  tools?: readonly FlowEvent[]
}

/**
 * An arrow of a step: from the lane that acted to the lane it called. The head is at `to`. `model`: the model that
 * made the call, written on the arrow where it changes (the first request of an agent, a new model, a subagent's model).
 */
export interface DiagramEdge {
  from: LaneId; to: LaneId; model?: string
  /** Sums of the reported sizes on this lane; missing measurements are not zeroes. */
  sentBytes?: number; returnedBytes?: number
  hasReturn?: boolean; failed?: boolean
}

export function edgeStrokeWidth(bytes: number | undefined): number {
  if (bytes == null || !Number.isFinite(bytes) || bytes <= 0) return 1.25
  return Math.round(Math.min(5, Math.max(1.25, 1.25 + Math.log10(Math.max(bytes, 100) / 100) * 1.1)) * 100) / 100
}

export function payloadTier(bytes: number | undefined) {
  return bytes == null ? 'unknown' : bytes >= 16_384 ? 'heavy' : bytes >= 2_048 ? 'medium' : 'small'
}

function toolEdge(from: LaneId, to: LaneId, tools: readonly FlowEvent[], model?: string) {
  let sentBytes: number | undefined, returnedBytes: number | undefined, failed = false
  for (const tool of tools) {
    if (tool.input_bytes != null) sentBytes = (sentBytes ?? 0) + tool.input_bytes
    if (tool.output_bytes != null) returnedBytes = (returnedBytes ?? 0) + tool.output_bytes
    failed ||= failedEvent(tool)
  }
  return { from, to, model, sentBytes, returnedBytes, hasReturn: true, failed }
}

export interface StepDiagram { nodes: DiagramNode[]; edges: DiagramEdge[] }

const rawName = (tool: FlowEvent) => tool.to || tool.name || ''
const TARGETS_NAMED = 2

/** From the first call's start to the last result, when any of the calls reports how long it took. */
function spanMs(tools: readonly FlowEvent[]) {
  const timed = tools.filter(tool => tool.duration_ms != null)
  if (!timed.length) return undefined
  const start = Math.min(...tools.map(tool => tool.ts))
  const end = Math.max(...timed.map(tool => tool.ts + (tool.duration_ms ?? 0) / 1000))
  return Math.max(0, end - start) * 1000
}

/**
 * What the calls of one lane did, in words: one call by its title ("view a.md", "git status"); several calls by
 * their number first ("5 calls · view: a.md, b.md +3"), so a count is never a bare "×5".
 */
export function callsText(tools: readonly FlowEvent[]) {
  if (tools.length === 1) return callHeadline(tools[0])
  const groups = new Map<string, FlowEvent[]>()
  for (const tool of tools) groups.set(programName(tool), [...groups.get(programName(tool)) ?? [], tool])
  const count = `${tools.length} calls`
  if (groups.size > 1) return `${count} · ${[...groups].map(([name, list]) => list.length > 1 ? `${name} (${list.length})` : name).join(', ')}`
  const [name, list] = [...groups][0]
  const targets = isShellTool(rawName(list[0])) ? []
    : [...new Set(list.map(tool => tool.target ? shortTarget(tool.target) : '').filter(Boolean))]
  const named = targets.length ? `: ${targets.slice(0, TARGETS_NAMED).join(', ')}${targets.length > TARGETS_NAMED ? ` +${targets.length - TARGETS_NAMED}` : ''}` : ''
  return `${count} · ${name}${named}`
}

/** The lane of a tool call: the lane of its kind of work. */
export const laneOfTool = (tool: FlowEvent): LaneId => {
  const work = workOf(rawName(tool))
  return work === 'model' ? 'other' : work
}

/** The context of a request, with its parts. */
function contextOfCall(call: FlowEvent | undefined): NodeContext | undefined {
  const total = contextOf(call)
  if (total == null) return undefined
  const tokens = call!.tokens!
  return { total, input: tokens.input ?? undefined, cacheRead: tokens.cache_read ?? undefined, cacheWrite: tokens.cache_creation ?? undefined }
}

/**
 * The boxes and arrows of one step. A model round: the model's box (its time and context), an arrow to a box in each
 * lane it called, and a reply mark on its box when it answered with no call. A prompt heads its turn, so it draws only
 * when it is a subagent's task. A subagent's own step acts from the Subagents lane. Steps with no call are a note on
 * the lane of the agent they belong to.
 */
export function diagramOf(step: Step, scopeAgent = ''): StepDiagram {
  const actor: LaneId = (step.agent || '') === scopeAgent ? 'model' : 'agent'
  const nodes: DiagramNode[] = [], edges: DiagramEdge[] = []
  const node = (lane: LaneId, role: DiagramNode['role'], text: string, more: Partial<DiagramNode> = {}) =>
    nodes.push({ lane, role, text, calls: 0, failed: false, ...more })
  const lead = step.lead
  switch (step.kind) {
    case 'round': case 'tool': case 'reply': {
      const call = step.call
      const shown = step.modelShown && step.model ? step.model : undefined
      node(actor, 'actor', '', { call, ms: call?.duration_ms || undefined, failed: !!call?.is_error, context: contextOfCall(call) })
      const called = new Set(step.skills.map(use => use.call).filter(Boolean))
      const lanes = new Map<LaneId, Step['tools']>()
      for (const tool of step.tools) {
        const lane = called.has(tool) ? 'skill' : laneOfTool(tool)
        lanes.set(lane, [...lanes.get(lane) ?? [], tool])
      }
      for (const lane of LANE_ORDER) {
        const tools = lanes.get(lane)
        if (!tools) continue
        const skills = step.skills.filter(use => use.call && tools.includes(use.call)).map(use => use.name)
        const rest = tools.filter(tool => !called.has(tool))
        const text = [skills.join(', '), rest.length ? callsText(rest) : ''].filter(Boolean).join(' · ')
        if (lane === actor) {
          nodes[0].text = [nodes[0].text, text].filter(Boolean).join(' · '); nodes[0].tools = tools
          nodes[0].calls = tools.length; nodes[0].failed ||= tools.some(failedEvent); continue
        }
        // A call made under another model than its request's says so on its arrow.
        const other = tools.find(tool => tool.model && tool.model !== step.model)?.model
        const edge = toolEdge(actor, lane, tools, other ?? undefined)
        node(lane, 'target', text, { tools, ms: spanMs(tools), calls: tools.length, failed: edge.failed })
        edges.push(edge)
      }
      if (shown) {
        const first = edges.find(edge => !edge.model)
        if (first) first.model = shown
        else if (!edges.length) nodes[0].model = shown
      }
      if (!step.tools.length) {
        const reply = step.reply?.response_preview || (step.kind === 'reply' ? lead.response_preview : '') || ''
        const stopped = call?.finish_reason && !/tool/i.test(call.finish_reason)
        if (reply || stopped || step.kind === 'reply') nodes[0].reply = firstLine(reply, 400)
        else if (call) nodes[0].text = [nodes[0].text, 'tool calls not recorded'].filter(Boolean).join(' · ')
      }
      break
    }
    case 'prompt': {
      // A prompt of the agent in view heads its turn; one inside a subagent is the main model handing it work.
      if (actor === 'model') node('model', 'note', stepTitle(step))
      else { node('model', 'actor', ''); node('agent', 'target', stepTitle(step)); edges.push({ from: 'model', to: 'agent', hasReturn: false }) }
      break
    }
    case 'task': case 'agent': {
      node('agent', 'target', stepTitle(step), { failed: step.failed })
      if (actor === 'agent') {
        node('model', 'actor', '')
        edges.push({ from: 'model', to: 'agent', hasReturn: false, ...step.kind === 'agent' && lead.model ? { model: lead.model } : {} })
      }
      break
    }
    case 'agent_end': {
      node('agent', 'actor', stepTitle(step), { ms: lead.duration_ms ?? undefined, failed: step.failed })
      if (actor === 'agent') { node('model', 'target', 'result'); edges.push({ from: 'agent', to: 'model', hasReturn: false }) }
      break
    }
    case 'skill': {
      const use = step.skills[0]
      const tools = step.tools.filter(tool => laneOfTool(tool) === 'skill' || step.skills.some(skill => skill.call === tool))
      const edge = toolEdge(actor, 'skill', tools)
      node('skill', 'target', use ? `${use.name} · ${skillEvidence(use)}` : stepTitle(step), { failed: edge.failed })
      node(actor, 'actor', '')
      edges.push(edge)
      break
    }
    default: {
      // What the agent said it achieved when it ended a task: its answer to the person, read on the mark.
      const summary = lead.type === 'task_summary'
      node(actor, 'note', summary ? 'task summary' : stepTitle(step), {
        ms: step.kind === 'compaction' ? lead.duration_ms ?? undefined : undefined, failed: step.failed,
        ...summary ? { reply: firstLine(lead.preview, 400) } : {},
      })
    }
  }
  return { nodes, edges }
}

/** The most a lane's width grows over the width of a lane used once. */
const WEIGHT_MORE = 1.2
/** The width of the model's lane: its box is the request's time and context, and only a changed model is named. */
export const MODEL_WEIGHT = 1.6

/** One tool of a lane, with its calls in the loaded steps. */
export interface LaneTool { name: string; calls: number }

/** The lanes of a diagram, the share of the width each takes, and the tools each lane holds in these steps. */
export interface Lanes { ids: LaneId[]; weights: number[]; tools?: Partial<Record<LaneId, LaneTool[]>> }

/**
 * The lanes these steps use, in lane order, each with a width that follows how many boxes it holds: a lane used by
 * a hundred steps gets about twice the room of a lane used once, so the text of the busy lanes is read, and a lane
 * used once still has room for its box. The model's lane is always there, narrow. Each lane lists its tools by name.
 */
export function lanesOf(steps: readonly Step[], scopeAgent = ''): Lanes {
  const used = new Map<LaneId, number>([['model', 0]])
  const tools = new Map<LaneId, Map<string, number>>()
  for (const step of steps) {
    for (const node of diagramOf(step, scopeAgent).nodes) {
      // An untimed subagent can be just a dot, but its lane is still the endpoint of its calls.
      used.set(node.lane, (used.get(node.lane) ?? 0) + (node.text || node.ms != null || node.context ? 1 : 0))
    }
    for (const tool of step.tools) {
      const lane = laneOfTool(tool), name = toolKey(tool) || 'tool name not reported'
      const named = tools.get(lane) ?? new Map<string, number>()
      named.set(name, (named.get(name) ?? 0) + 1)
      tools.set(lane, named)
    }
  }
  const ids = LANE_ORDER.filter(lane => used.has(lane))
  const weightOf = (lane: LaneId) => lane === 'model' ? MODEL_WEIGHT
    // A skill is named in full wherever it is used: its lane always has the most room a lane gets.
    : lane === 'skill' ? 1 + WEIGHT_MORE : +(1 + Math.min(WEIGHT_MORE, Math.log10(1 + used.get(lane)!) * 0.6)).toFixed(2)
  const listed: Partial<Record<LaneId, LaneTool[]>> = {}
  for (const [lane, named] of tools) listed[lane] = [...named].map(([name, calls]) => ({ name, calls })).sort((a, b) => b.calls - a.calls || (a.name < b.name ? -1 : 1))
  return { ids, weights: ids.map(weightOf), tools: listed }
}

/** "bash (4,582), read_bash (12)": the tools of a lane, most calls first; `max` names that many and says how many more. */
export function laneToolsText(tools: readonly LaneTool[] | undefined, count: (value: number) => string, max = Infinity) {
  if (!tools?.length) return ''
  const named = tools.slice(0, max).map(tool => `${tool.name} (${count(tool.calls)})`).join(', ')
  return tools.length > max ? `${named} +${tools.length - max} more` : named
}

/** The least width of a lane whose box is a request's time and context, "22.5 s · 412 k" with a reply mark or a model
 * name: the model's lane and the subagents' lane. Such a box is never cut or run over by its arrow. */
export const MODEL_LEAST = '8.5rem'
const LEAST_LANES: readonly LaneId[] = ['model', 'agent']
/** The grid columns of the lanes: each takes its weight of the width; when the row is narrow, the lanes of the
 * requests keep room for their boxes and the other lanes narrow (their text is cut, the whole text is on hover). */
export const laneColumns = (lanes: Lanes) => lanes.weights.map((weight, index) => `minmax(${LEAST_LANES.includes(lanes.ids[index]) ? MODEL_LEAST : 0}, ${weight}fr)`).join(' ')

/** One connector per visible pair of endpoints. Paint shorter spans last on their shared tracks. */
export function visibleEdges(edges: readonly DiagramEdge[], lanes: Lanes) {
  return edges.flatMap(edge => {
    const from = lanes.ids.indexOf(edge.from), to = lanes.ids.indexOf(edge.to)
    if (from < 0 || to < 0 || from === to) return []
    return [{ ...edge, first: Math.min(from, to), last: Math.max(from, to), dir: from < to ? 'ltr' as const : 'rtl' as const,
      sentWidth: edgeStrokeWidth(edge.sentBytes), returnWidth: edgeStrokeWidth(edge.returnedBytes),
      returnTier: payloadTier(edge.returnedBytes), hasReturn: !!edge.hasReturn, failed: !!edge.failed }]
  }).sort((a, b) => (b.last - b.first) - (a.last - a.first))
}

/** Where the arrow line of a row runs: from the line of the first lane it touches to the line of the last (0-based). */
export function edgeSpan(edges: readonly DiagramEdge[], lanes: Lanes) {
  const at = edges.filter(edge => lanes.ids.includes(edge.from) && lanes.ids.includes(edge.to))
    .flatMap(edge => [lanes.ids.indexOf(edge.from), lanes.ids.indexOf(edge.to)])
  if (at.length < 2) return undefined
  const first = Math.min(...at), last = Math.max(...at)
  return first === last ? undefined : { first, last }
}

/**
 * How wide the last box of a row may be, in widths of its own lane: no box comes after it, so it may run over the
 * lanes after it to the end of the diagram, and its text is read whole more often.
 */
export const roomFrom = (lanes: Lanes, index: number) =>
  +(lanes.weights.slice(index).reduce((total, weight) => total + weight, 0) / lanes.weights[index]).toFixed(2)

/**
 * The side of a box an arrow reaches it from: `start` when the lane that acted is before it in the row. None when
 * the lane that acted is hidden: no line reaches the box then.
 */
export function arrowSide(node: DiagramNode, edges: readonly DiagramEdge[], lanes: readonly LaneId[]) {
  const edge = edges.find(item => item.to === node.lane)
  if (!edge || !lanes.includes(edge.from)) return undefined
  return lanes.indexOf(edge.from) < lanes.indexOf(edge.to) ? 'start' as const : 'end' as const
}

/** The model's name as an arrow carries it: without the vendor's prefix ("claude-opus-4.5" → "opus-4.5"). */
export const modelShort = (model: string) => model.replace(/^(models\/|anthropic\/|openai\/|google\/)/i, '').replace(/^claude-/i, '')

// ─── The reader's lanes: widths and hidden lanes, kept per browser ─────────────────────────────────────────────────

/** The reader's choice of lanes: a width (in shares of the row) for each lane resized, and the lanes hidden. */
export interface LanePrefs { widths: Partial<Record<LaneId, number>>; hidden: LaneId[] }

export const LANE_PREFS_KEY = 'aictl-pref-flow-lanes'
/** The narrowest and widest a lane may be made, in shares of the row (a lane used once has 1). */
export const LANE_WEIGHT = { min: 0.5, max: 6 } as const

export const emptyLanePrefs = (): LanePrefs => ({ widths: {}, hidden: [] })
const isLane = (value: unknown): value is LaneId => typeof value === 'string' && (LANE_ORDER as readonly string[]).includes(value)
export const clampWeight = (weight: number) => +Math.min(LANE_WEIGHT.max, Math.max(LANE_WEIGHT.min, weight)).toFixed(2)

/** The reader's lanes from storage; anything unreadable or unknown is left out, never an error. */
export function readLanePrefs(storage: Pick<Storage, 'getItem'> | undefined): LanePrefs {
  try {
    const raw = JSON.parse(storage?.getItem(LANE_PREFS_KEY) ?? 'null') as { widths?: Record<string, unknown>; hidden?: unknown[] } | null
    if (!raw || typeof raw !== 'object') return emptyLanePrefs()
    const widths: Partial<Record<LaneId, number>> = {}
    for (const [lane, weight] of Object.entries(raw.widths ?? {})) if (isLane(lane) && typeof weight === 'number' && Number.isFinite(weight)) widths[lane] = clampWeight(weight)
    return { widths, hidden: Array.isArray(raw.hidden) ? [...new Set(raw.hidden.filter(isLane))] : [] }
  } catch { return emptyLanePrefs() }
}

/** Keep the reader's lanes; a browser that keeps nothing (private mode, storage off) still draws them for now. */
export function writeLanePrefs(storage: Pick<Storage, 'setItem' | 'removeItem'> | undefined, prefs: LanePrefs) {
  try {
    if (!Object.keys(prefs.widths).length && !prefs.hidden.length) storage?.removeItem(LANE_PREFS_KEY)
    else storage?.setItem(LANE_PREFS_KEY, JSON.stringify(prefs))
  } catch { /* not kept */ }
}

/** The lanes drawn: the hidden ones left out (no empty column stays), each at the reader's width or its own. */
export function shownLanes(lanes: Lanes, prefs: LanePrefs): Lanes & { hidden: LaneId[] } {
  const keep = lanes.ids.map((id, index) => ({ id, weight: prefs.widths[id] ?? lanes.weights[index] }))
  const hidden = lanes.ids.filter(id => prefs.hidden.includes(id))
  // The last lane is never hidden: a diagram with no lane would draw nothing.
  const shown = keep.filter(item => !hidden.includes(item.id))
  const list = shown.length ? shown : keep.slice(0, 1)
  return { ids: list.map(item => item.id), weights: list.map(item => item.weight), tools: lanes.tools, hidden: shown.length ? hidden : hidden.slice(1) }
}

export const resizeLane = (prefs: LanePrefs, lane: LaneId, weight: number): LanePrefs =>
  ({ ...prefs, widths: { ...prefs.widths, [lane]: clampWeight(weight) } })

export const hideLane = (prefs: LanePrefs, lane: LaneId, hide = true): LanePrefs =>
  ({ ...prefs, hidden: hide ? [...new Set([...prefs.hidden, lane])] : prefs.hidden.filter(id => id !== lane) })

/** The boxes of a step that fall in hidden lanes: their calls still count in the row's time, and the row names them. */
export function hiddenNodes(drawn: StepDiagram, lanes: Lanes) {
  return drawn.nodes.filter(node => !lanes.ids.includes(node.lane) && (node.text || node.ms != null || node.context))
}

/**
 * A step's drawing with its model names where the reader sees them: a name on an arrow into or out of a hidden lane
 * moves to the next arrow that is drawn, else to the box of the one that acted, so a model change is never lost.
 */
export function keepModelNames(drawn: StepDiagram, shown: readonly LaneId[]): StepDiagram {
  const drawnEdge = (edge: DiagramEdge) => shown.includes(edge.from) && shown.includes(edge.to)
  const lost = drawn.edges.filter(edge => edge.model && !drawnEdge(edge)).map(edge => edge.model!)
  if (!lost.length) return drawn
  const edges = drawn.edges.map(edge => {
    const copy = { ...edge }
    if (!drawnEdge(edge)) delete copy.model
    return copy
  })
  const nodes = drawn.nodes.map(node => ({ ...node }))
  for (const model of lost) {
    if (edges.some(edge => edge.model === model && drawnEdge(edge))) continue
    const free = edges.find(edge => drawnEdge(edge) && !edge.model)
    const actor = nodes.find(node => node.role === 'actor' && shown.includes(node.lane) && !node.model)
    if (free) free.model = model
    else if (actor) actor.model = model
  }
  return { nodes, edges }
}

