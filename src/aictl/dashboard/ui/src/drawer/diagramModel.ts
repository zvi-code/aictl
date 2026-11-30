/**
 * The model of the Flow diagram: the steps of a session as a sequence diagram. Each actor has a lane (the person, the
 * model, the skills, each kind of tool, the subagents), time goes down, and an arrow goes from the one that acted to
 * what it called or answered. The lane says what a thing is, so no colour has to be decoded. Pure, tested without a browser.
 */
import type { FlowEvent } from '../data/contract.gen'
import { callHeadline, programName, shortTarget, workOf } from './chartModel'
import { failedEvent } from './flowModel'
import { firstLine, skillEvidence, stepTitle, type Step } from './flowSteps'
import { isShellTool } from './shellCommand'

export type LaneId = 'person' | 'model' | 'skill' | 'run' | 'read' | 'edit' | 'web' | 'mcp' | 'other' | 'agent'

/** The lanes from the start of the row to its end: who asks, who decides, then what it used. */
export const LANE_ORDER: readonly LaneId[] = ['person', 'model', 'skill', 'run', 'read', 'edit', 'web', 'mcp', 'other', 'agent']

/** The name of each lane and, in a few words, what a box in it is. Both are written in the lane's head. */
export const laneText: Record<LaneId, { name: string; what: string }> = {
  person: { name: 'Person', what: 'prompts and replies' },
  model: { name: 'Model', what: 'time each request took' },
  skill: { name: 'Skills', what: 'skills it invoked' },
  run: { name: 'Commands', what: 'shell commands it ran' },
  read: { name: 'Read and search', what: 'files it read or searched' },
  edit: { name: 'Edit and write', what: 'files it changed' },
  web: { name: 'Web', what: 'pages it fetched or searched' },
  mcp: { name: 'MCP tools', what: 'calls to MCP servers' },
  other: { name: 'Other tools', what: 'any other tool call' },
  agent: { name: 'Subagents', what: 'work handed to them' },
}

/**
 * One box of a step. `actor`: the one that acted in this step (the model, or a subagent's model). `target`: what it
 * called or whom it answered. `note`: something that happened with no call (a compaction, an error, a session event).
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
}

/** An arrow of a step: from the lane that acted to the lane it called or answered. The head is at `to`. */
export interface DiagramEdge { from: LaneId; to: LaneId }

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

const laneOfTool = (tool: FlowEvent): LaneId => {
  const work = workOf(rawName(tool))
  return work === 'model' || work === 'context' ? 'other' : work
}

/**
 * The boxes and arrows of one step. A model round: the model's box, an arrow to a box in each lane it called, or to
 * the person when it answered with no call. A prompt: the person's box and an arrow to the model. A subagent's own
 * step acts from the Subagents lane. Steps with no call are a note on the lane of the agent they belong to.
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
      node(actor, 'actor', step.modelShown && step.model ? step.model : '', { ms: call?.duration_ms || undefined, failed: !!call?.is_error })
      const called = new Set(step.skills.map(use => use.call).filter(Boolean))
      const lanes = new Map<LaneId, FlowEvent[]>()
      for (const tool of step.tools) {
        const lane = called.has(tool) ? 'skill' : laneOfTool(tool)
        lanes.set(lane, [...lanes.get(lane) ?? [], tool])
      }
      for (const lane of LANE_ORDER) {
        const tools = lanes.get(lane)
        if (!tools) continue
        const text = lane === 'skill'
          ? step.skills.filter(use => use.call).map(use => use.name).join(', ')
          : callsText(tools)
        if (lane === actor) { nodes[0].text = [nodes[0].text, text].filter(Boolean).join(' · '); nodes[0].calls = tools.length; continue }
        node(lane, 'target', text, { ms: spanMs(tools), calls: tools.length, failed: tools.some(failedEvent) })
        edges.push({ from: actor, to: lane })
      }
      if (!step.tools.length) {
        const reply = step.reply?.response_preview || (step.kind === 'reply' ? lead.response_preview : '') || ''
        const stopped = call?.finish_reason && !/tool/i.test(call.finish_reason)
        if (reply || stopped || step.kind === 'reply') {
          const to: LaneId = actor === 'model' ? 'person' : 'model'
          node(to, 'target', reply ? `Reply: ${firstLine(reply, 120)}` : 'Reply', {})
          edges.push({ from: actor, to })
        } else if (call) nodes[0].text = [nodes[0].text, 'tool calls not recorded'].filter(Boolean).join(' · ')
      }
      break
    }
    case 'prompt': {
      const from: LaneId = actor === 'model' ? 'person' : 'model'
      node(from, 'actor', stepTitle(step))
      node(actor, 'target', '')
      edges.push({ from, to: actor })
      break
    }
    case 'task': case 'agent': {
      node('agent', 'target', stepTitle(step), { failed: step.failed })
      if (actor === 'agent') { node('model', 'actor', ''); edges.push({ from: 'model', to: 'agent' }) }
      break
    }
    case 'agent_end': {
      node('agent', 'actor', stepTitle(step), { ms: lead.duration_ms ?? undefined, failed: step.failed })
      if (actor === 'agent') { node('model', 'target', 'result'); edges.push({ from: 'agent', to: 'model' }) }
      break
    }
    case 'skill': {
      const use = step.skills[0]
      node('skill', 'target', use ? `${use.name} · ${skillEvidence(use)}` : stepTitle(step))
      node(actor, 'actor', '')
      edges.push({ from: actor, to: 'skill' })
      break
    }
    default:
      node(actor, 'note', stepTitle(step), { ms: step.kind === 'compaction' ? lead.duration_ms ?? undefined : undefined, failed: step.failed })
  }
  return { nodes, edges }
}

/** The most a lane's width grows over the width of a lane used once. */
const WEIGHT_MORE = 1.2

/** The lanes of a diagram and the share of the width each takes. */
export interface Lanes { ids: LaneId[]; weights: number[] }

/**
 * The lanes these steps use, in lane order, each with a width that follows how many boxes it holds: a lane used by
 * a hundred steps gets about twice the room of a lane used once, so the text of the busy lanes is read, and a lane
 * used once still has room for its box. The model's lane is always there.
 */
export function lanesOf(steps: readonly Step[], scopeAgent = ''): Lanes {
  const used = new Map<LaneId, number>([['model', 0]])
  for (const step of steps) {
    for (const node of diagramOf(step, scopeAgent).nodes) if (node.text || node.ms != null) used.set(node.lane, (used.get(node.lane) ?? 0) + 1)
  }
  const ids = LANE_ORDER.filter(lane => used.has(lane))
  // A skill is named in full wherever it is used: its lane always has the most room a lane gets.
  return { ids, weights: ids.map(lane => lane === 'skill' ? 1 + WEIGHT_MORE : +(1 + Math.min(WEIGHT_MORE, Math.log10(1 + used.get(lane)!) * 0.6)).toFixed(2)) }
}

/** The grid columns of the lanes: each takes its weight of the width. */
export const laneColumns = (lanes: Lanes) => lanes.weights.map(weight => `minmax(0, ${weight}fr)`).join(' ')

/** Where the arrow line of a row runs: from the line of the first lane it touches to the line of the last (0-based). */
export function edgeSpan(edges: readonly DiagramEdge[], lanes: Lanes) {
  const at = edges.flatMap(edge => [lanes.ids.indexOf(edge.from), lanes.ids.indexOf(edge.to)]).filter(index => index >= 0)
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

/** The side of a box an arrow reaches it from: `start` when the lane that acted is before it in the row. */
export function arrowSide(node: DiagramNode, edges: readonly DiagramEdge[], lanes: readonly LaneId[]) {
  const edge = edges.find(item => item.to === node.lane)
  if (!edge) return undefined
  return lanes.indexOf(edge.from) < lanes.indexOf(edge.to) ? 'start' as const : 'end' as const
}
