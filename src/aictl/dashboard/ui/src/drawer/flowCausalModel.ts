import type { FlowEvent } from '../data/contract.gen'
import { fmtBytes, fmtMs, fmtNum } from '../design/format'
import { basename, changesOf, diffText, failureText, thinkingSummary, type Preview } from './flowEvidenceModel'
import { failedEvent, fullTime } from './flowModel'
import { stepTitle, toolName, type Step } from './flowSteps'
import { blockVisibility } from './thinkingModel'

export interface CausalTurn {
  key: number; label: string; steps: Step[]; failed: boolean; edits: boolean
}
export function causalTurns(steps: readonly Step[]) {
  const turns = new Map<number, CausalTurn>()
  for (const step of steps) {
    const key = step.lead._turnIndex
    let turn = turns.get(key)
    if (!turn) {
      turn = { key, label: step.lead._turnUnknown ? `Loaded group ${turns.size + 1}` : key ? `Turn ${key}` : 'Before the first prompt',
        failed: false, edits: false, steps: [] }
      turns.set(key, turn)
    }
    turn.steps.push(step)
    turn.failed ||= step.failed
    turn.edits ||= step.tools.some(t => changesOf(t).length > 0)
  }
  return [...turns.values()]
}

export interface CausalNode {
  id: number; step: string; row: number; col: number; kind: string; title: string; sub: string; detail: string
}
export interface CausalEdge { from: CausalNode; to: CausalNode; keyed: boolean; why: string }

function telemetry(e: FlowEvent) {
  return [fullTime(e.ts), e.agent_id && `Agent ${e.agent_id}`, e.model, e.duration_ms != null && `Duration ${fmtMs(e.duration_ms)}`,
    e.tokens?.input != null && `Input ${fmtNum(e.tokens.input)} tokens`, e.tokens?.output != null && `Output ${fmtNum(e.tokens.output)} tokens`,
    e.request_key && `Request ${e.request_key}`, e.api_call_id && `API call ${e.api_call_id}`, e.tool_call_id && `Tool call ${e.tool_call_id}`]
    .filter(Boolean).join('\n')
}

function sharedRequest(call: FlowEvent, child: Pick<FlowEvent, 'request_key' | 'request_id' | 'api_call_id'>) {
  return !!(call.request_key && call.request_key === child.request_key || call.api_call_id && call.api_call_id === child.api_call_id ||
    call.request_id && call.request_id === child.request_id)
}

function previewText(b: Preview) {
  const kind = blockVisibility(b)
  if (kind === 'visible') return b.excerpt || 'No retained excerpt'
  return kind === 'encrypted' ? `Encrypted reasoning${b.encrypted_bytes != null ? ` · ${fmtBytes(b.encrypted_bytes)}` : ''}` : kind
}

/** Every edge carries its source of evidence. A numbered Flow step groups calls by agent and sequence,
 * not necessarily by a shared request key. Never draw that grouping as a recorded causal link. */
export function causalGraph(turn: CausalTurn) {
  const nodes: CausalNode[] = [], edges: CausalEdge[] = []
  let row = 0, prompt: CausalNode | undefined
  const last = new Map<string, CausalNode>()
  const spawn = new Map(turn.steps.filter(s => s.kind === 'agent' && s.lead.tool_call_id).map(s => [s.lead.tool_call_id!, s]))
  const attached = new Set(turn.steps.flatMap(s => s.tools.filter(t => t.tool_call_id && t.spawned_agent_id === spawn.get(t.tool_call_id)?.agent && t.spawned_agent_id)
    .map(t => spawn.get(t.tool_call_id!)!.id)))
  const node = (step: Step, col: number, kind: string, title: string, sub: string, detail: string) => {
    const n = { id: nodes.length, step: step.id, row, col, kind, title, sub, detail }
    nodes.push(n)
    return n
  }
  const link = (from: CausalNode | undefined, to: CausalNode, keyed: boolean, why: string) => {
    if (from) edges.push({ from, to, keyed, why })
  }
  for (const step of turn.steps) {
    if (attached.has(step.id)) continue
    const call = step.call, e = step.lead
    if (step.kind === 'prompt' || step.kind === 'task') {
      const text = e.redacted ? 'Prompt not retained' : e.message || e.preview || stepTitle(step)
      const n = node(step, 0, 'prompt', step.kind === 'task' ? 'Subagent task' : 'Turn prompt', text, text)
      if (step.kind === 'prompt') prompt = n
      last.set(step.agent, n)
      row++; continue
    }
    let round: CausalNode | undefined
    if (call) {
      const title = step.postFailure ? 'Post-failure reasoning' : call.request_n ? `Model round ${call.request_n}` : 'Model round'
      round = node(step, 1, 'model', title, `${call.model || 'Model'} · ${thinkingSummary(call)}`, telemetry(call) + '\n' + thinkingSummary(call))
      link(last.get(step.agent) ?? prompt, round, false, step.postFailure ? 'Next round after a failed round' : 'Recorded order')
      last.set(step.agent, round)
      for (const b of call.thinking_preview ?? []) {
        const text = previewText(b), title = blockVisibility(b) === 'visible' && b.block_title || 'Thinking'
        const n = node(step, 2, 'thinking', title, text, [text, b.chars != null && `${fmtNum(b.chars)} characters`,
          b.duration_ms != null && `Block duration ${fmtMs(b.duration_ms)}`, b.has_signature != null && (b.has_signature ? 'Signed' : 'Unsigned'),
          b.thinking_key && `Block ${b.thinking_key}`].filter(Boolean).join('\n'))
        const keyed = !!b.thinking_key && sharedRequest(call, b)
        link(round, n, keyed, keyed ? 'Shared request identifier' : 'Block associated by the projection')
        row++
      }
      if (failedEvent(call)) {
        const n = node(step, 2, 'failure', 'Model error', failureText(call) || 'Failed request', telemetry(call) + '\n' + failureText(call))
        link(round, n, !!call.request_key || !!call.api_call_id, 'Failure reported on this request'); row++
      }
    }
    for (const tool of step.tools) {
      const name = toolName(tool), target = tool.target || tool.input_preview || ''
      const n = node(step, 2, 'tool', name, target, [target, tool.result_summary, telemetry(tool)].filter(Boolean).join('\n'))
      const keyed = !!(call && tool.tool_call_id && sharedRequest(call, tool))
      link(round, n, keyed, keyed ? 'Shared request identifier / tool call ID' : 'Tool grouped into this round by event order')
      const start = row
      for (const change of changesOf(tool)) {
        const effect = node(step, 3, 'change', 'Recorded change', `${basename(change.path)} ${diffText(change)}`,
          [change.path || 'Path not retained', change.action, diffText(change), tool.tool_call_id].filter(Boolean).join('\n'))
        link(n, effect, !!tool.tool_call_id, 'File event attached to this tool call'); row++
      }
      if (failedEvent(tool)) {
        const text = failureText(tool) || 'No error summary recorded'
        link(n, node(step, 3, 'failure', 'Tool failed', text, text), !!tool.tool_call_id, 'Failure on this tool call'); row++
      }
      if (tool.spawned_agent_id) {
        const child = spawn.get(tool.tool_call_id ?? '')
        const home = child?.agent === tool.spawned_agent_id ? child : step
        const childNode = node(home, 3, 'spawn', 'Subagent started', tool.spawned_agent_id, home === step ? tool.spawned_agent_id : stepTitle(home))
        link(n, childNode, !!tool.tool_call_id, 'Subagent linked by its spawning tool call ID')
        last.set(tool.spawned_agent_id, childNode); row++
      }
      if (row === start) row++
    }
    if (step.reply || call && !step.tools.length && /^(stop|end_turn)$/i.test(call.finish_reason ?? '')) {
      const reply = step.reply
      const text = reply?.response || reply?.response_preview || 'Reply text not recorded'
      link(round ?? last.get(step.agent), node(step, 2, 'reply', 'Model reply', text, text), false, 'Reply in this round')
      row++
    } else if (call && round?.row === row) {
      row++
    } else if (!call && !step.tools.length) {
      const text = stepTitle(step)
      const n = node(step, step.failed ? 3 : 1, step.failed ? 'failure' : step.kind, step.kind === 'agent' ? 'Subagent started' : step.kind,
        text, [text, failureText(e), telemetry(e)].filter(Boolean).join('\n'))
      link(last.get(step.agent) ?? prompt, n, false, 'Recorded order'); row++
    }
  }
  return { nodes, edges, rows: row }
}
