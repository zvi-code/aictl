import type { FlowEvent } from '../data/contract.gen'
import { fmtBytes, fmtMs, fmtNum } from '../design/format'
import { basename, changesOf, diffText, failureText, thinkingSummary, type Preview } from './flowEvidenceModel'
import { failedEvent, fullTime } from './flowModel'
import { stepTitle, toolName, toolSnippet, type Step } from './flowSteps'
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
  id: number; step: string; row: number; col: number; kind: string; title: string; sub: string; detail: CausalDetail
}
export interface CausalEdge { from: CausalNode; to: CausalNode; keyed: boolean; why: string }

type CausalDetail = { text?: string; code?: string; time?: string; status?: string; failed?: boolean; facts?: { label: string; value: string }[] }
function facts(entries: Record<string, string | null | undefined>) {
  return Object.entries(entries).flatMap(([label, value]) => value ? [{ label, value }] : [])
}
function telemetry(e: FlowEvent): CausalDetail {
  return { time: fullTime(e.ts), failed: failedEvent(e) || !!e.exit_code,
    status: e.exit_code != null ? `exit ${e.exit_code}` : failedEvent(e) ? 'Failed' : e.success === true ? 'Succeeded' : undefined,
    facts: facts({ Agent: e.agent_id, Model: e.model, Duration: e.duration_ms != null ? fmtMs(e.duration_ms) : null,
      TTFT: e.ttft_ms != null ? fmtMs(e.ttft_ms) : null, Input: e.tokens?.input != null ? `${fmtNum(e.tokens.input)} tokens` : null,
      Output: e.tokens?.output != null ? `${fmtNum(e.tokens.output)} tokens` : null, Request: e.request_key, 'API call': e.api_call_id, 'Tool call': e.tool_call_id }) }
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
export function causalGraph(turn: CausalTurn, keepText = true) {
  const nodes: CausalNode[] = [], edges: CausalEdge[] = []
  let row = 0, prompt: CausalNode | undefined
  const last = new Map<string, CausalNode>()
  const spawn = new Map(turn.steps.filter(s => s.kind === 'agent' && s.lead.tool_call_id).map(s => [s.lead.tool_call_id!, s]))
  const attached = new Set(turn.steps.flatMap(s => s.tools.filter(t => t.tool_call_id && t.spawned_agent_id === spawn.get(t.tool_call_id)?.agent && t.spawned_agent_id)
    .map(t => spawn.get(t.tool_call_id!)!.id)))
  const node = (step: Step, col: number, kind: string, title: string, sub: string, detail: CausalDetail) => {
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
      const n = node(step, 0, 'prompt', step.kind === 'task' ? 'Subagent task' : 'Turn prompt', text, { ...telemetry(e), text })
      if (step.kind === 'prompt') prompt = n
      last.set(step.agent, n)
      row++; continue
    }
    let round: CausalNode | undefined
    if (call) {
      const title = step.postFailure ? 'Post-failure reasoning' : call.request_n ? `Model round ${call.request_n}` : 'Model round'
      const summary = thinkingSummary(call)
      round = node(step, 1, 'model', title, `${call.model || 'Model'} · ${summary}`, { ...telemetry(call), text: summary })
      link(last.get(step.agent) ?? prompt, round, false, step.postFailure ? 'Next round after a failed round' : 'Recorded order')
      last.set(step.agent, round)
      for (const b of call.thinking_preview ?? []) {
        const visible = blockVisibility(b) === 'visible'
        const text = !keepText && visible ? 'Text not retained' : previewText(b), title = keepText && visible && b.block_title || 'Thinking'
        const n = node(step, 2, 'thinking', title, text, { text, time: b.ts != null ? fullTime(b.ts) : undefined,
          facts: facts({ Characters: b.chars != null ? fmtNum(b.chars) : null, 'Block duration': b.duration_ms != null ? fmtMs(b.duration_ms) : null,
            Signature: b.has_signature != null ? (b.has_signature ? 'Signed' : 'Unsigned') : null, Block: b.thinking_key }) })
        const keyed = !!b.thinking_key && sharedRequest(call, b)
        link(round, n, keyed, keyed ? 'Shared request identifier' : 'Block associated by the projection')
        row++
      }
      if (failedEvent(call)) {
        const n = node(step, 2, 'failure', 'Model error', failureText(call) || 'Failed request', { ...telemetry(call), code: failureText(call) })
        link(round, n, !!call.request_key || !!call.api_call_id, 'Failure reported on this request'); row++
      }
    }
    for (const tool of step.tools) {
      const name = toolName(tool), target = toolSnippet(tool)
      const n = node(step, 2, 'tool', name, target, { ...telemetry(tool), code: target, text: tool.result_summary || undefined })
      const keyed = !!(call && tool.tool_call_id && sharedRequest(call, tool))
      link(round, n, keyed, keyed ? 'Shared request identifier / tool call ID' : 'Tool grouped into this round by event order')
      const start = row
      for (const change of changesOf(tool)) {
        const effect = node(step, 3, 'change', 'Recorded change', `${basename(change.path)} ${diffText(change)}`,
          { code: change.path || 'Path not retained', facts: facts({ Action: change.action, Lines: diffText(change), 'Tool call': tool.tool_call_id }) })
        link(n, effect, !!tool.tool_call_id, 'File event attached to this tool call'); row++
      }
      if (failedEvent(tool)) {
        const text = failureText(tool) || 'No error summary recorded'
        link(n, node(step, 3, 'failure', 'Tool failed', text, { ...telemetry(tool), code: text }), !!tool.tool_call_id, 'Failure on this tool call'); row++
      }
      if (tool.spawned_agent_id) {
        const child = spawn.get(tool.tool_call_id ?? '')
        const home = child?.agent === tool.spawned_agent_id ? child : step
        const childNode = node(home, 3, 'spawn', 'Subagent started', tool.spawned_agent_id, {
          text: home === step ? undefined : stepTitle(home), facts: facts({ Subagent: tool.spawned_agent_id, 'Tool call': tool.tool_call_id }) })
        link(n, childNode, !!tool.tool_call_id, 'Subagent linked by its spawning tool call ID')
        last.set(tool.spawned_agent_id, childNode); row++
      }
      if (row === start) row++
    }
    if (step.reply || call && !step.tools.length && /^(stop|end_turn)$/i.test(call.finish_reason ?? '')) {
      const reply = step.reply
      const text = reply?.response || reply?.response_preview || 'Reply text not recorded'
      link(round ?? last.get(step.agent), node(step, 2, 'reply', 'Model reply', text, { ...(reply && telemetry(reply)), text }), false, 'Reply in this round')
      row++
    } else if (call && round?.row === row) {
      row++
    } else if (!call && !step.tools.length) {
      const text = stepTitle(step)
      const n = node(step, step.failed ? 3 : 1, step.failed ? 'failure' : step.kind, step.kind === 'agent' ? 'Subagent started' : step.kind,
        text, { ...telemetry(e), ...(step.failed ? { code: failureText(e) || text } : { text }) })
      link(last.get(step.agent) ?? prompt, n, false, 'Recorded order'); row++
    }
  }
  return { nodes, edges, rows: row }
}
