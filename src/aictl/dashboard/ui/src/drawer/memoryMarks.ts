import type { DetailAgent } from '../data/contract.gen'
import { fmtBytes, fmtLines, fmtN } from '../design/format'
import type { Step } from './flowSteps'

/**
 * Memory and instruction file changes (CLAUDE.md, AGENTS.md, Copilot instructions, memory files) placed on the steps of a
 * session's flow and on its turns: which prompt, turn and tool call updated a memory file.
 */
export type MemoryChange = NonNullable<DetailAgent['memory_changes']>[number]

export const NOT_REPORTED = 'not reported'
export const MECHANISMS: Record<string, string> = {
  claude_auto_memory: 'Claude Code auto memory', claude_md: 'CLAUDE.md', agents_md: 'AGENTS.md',
  copilot_instructions: 'Copilot instructions', copilot_store_memory: 'Copilot memory', vscode_memory: 'VS Code memory',
  codex_memory: 'Codex memory',
}
const ACTORS: Record<string, string> = { agent: 'Main agent', subagent: 'Subagent', outside_session: 'Outside the session' }

export const mechanismLabel = (value: string | null | undefined) => value ? MECHANISMS[value] ?? value : NOT_REPORTED
export const actorLabel = (actor: string | null | undefined) => actor ? ACTORS[actor] ?? actor : 'not known'

/** The file name of a path or of a memory address (copilot-memory://scope/repo/subject). */
export function shortName(value: string) {
  const name = value.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || value
  try { return decodeURIComponent(name) } catch { return name }
}

/** The identity of a change, as the Changes tab keys its row: a Flow or Turns marker opens that row. */
export const changeKey = (row: MemoryChange) => JSON.stringify([row.ts, row.path, row.tool_call_id, row.after_hash, row.agent_id])

/**
 * A change on a step. `byTime`: no tool call of the loaded flow made it, so it sits on the step running at its time, in its
 * turn. `turn`: the turn of that step as the flow numbers it. The change's own turn_index is the ingester's numbering (the
 * tool's turn position), which differs from the turns the drawer counts from the session's prompts.
 */
export interface MemoryMark { change: MemoryChange; byTime: boolean; turn?: number }

export interface MemoryPlacement {
  /** The changes of each step, by step id, oldest first. */
  byStep: ReadonlyMap<string, readonly MemoryMark[]>
  /** The step of each placed change, by its changeKey. */
  stepOf: ReadonlyMap<string, string>
  /** The changes placed on a loaded step. */
  placed: number
  /** The changes whose step is not loaded (an older window, or a filter that hides it). */
  unplaced: number
}

/** The turn of a step as the flow numbers it; undefined when the server could not number the turns from the start. */
export const turnOf = (step: Step) => step.lead._turnUnknown || !step.lead._turnIndex ? undefined : step.lead._turnIndex

/**
 * The memory changes of each loaded step. A change made by a tool call is on the step of that call, found by the call's
 * id. A change with no call id (made outside the session, or by a write the source does not tie to a call) is on the
 * last step that started at or before its time, kept inside its own turn when the turn is known. `complete`: the flow
 * is read to its start, so a change older than every step belongs on the first one.
 * One pass over the steps and one lookup per change: a flow of thousands of steps is not scanned per change or per step.
 */
export function memoryMarks(steps: readonly Step[], changes: readonly MemoryChange[] | undefined,
  options: { complete?: boolean } = {}): MemoryPlacement {
  const byStep = new Map<string, MemoryMark[]>()
  const stepOf = new Map<string, string>()
  if (!changes?.length) return { byStep, stepOf, placed: 0, unplaced: 0 }
  const byCall = new Map<string, Step>()
  const turns = new Map<number, { first: Step; last: Step }>()
  let sorted = true
  for (let index = 0; index < steps.length; index++) {
    const step = steps[index]
    for (const tool of step.tools) if (tool.tool_call_id && !byCall.has(tool.tool_call_id)) byCall.set(tool.tool_call_id, step)
    const turn = turnOf(step)
    if (turn != null) {
      const range = turns.get(turn)
      if (range) range.last = step
      else turns.set(turn, { first: step, last: step })
    }
    if (index && step.ts < steps[index - 1].ts) sorted = false
  }
  const order = sorted ? steps : [...steps].sort((a, b) => a.ts - b.ts)
  /** The last step that started at or before `ts`; -1 when every step is later. */
  const at = (ts: number) => {
    let low = 0, high = order.length - 1, found = -1
    while (low <= high) {
      const middle = (low + high) >> 1
      if (order[middle].ts <= ts) { found = middle; low = middle + 1 } else high = middle - 1
    }
    return found
  }
  let placed = 0, unplaced = 0
  const put = (step: Step, mark: MemoryMark) => {
    const turn = turnOf(step)
    if (turn != null) mark.turn = turn
    const list = byStep.get(step.id)
    if (list) list.push(mark)
    else byStep.set(step.id, [mark])
    stepOf.set(changeKey(mark.change), step.id)
    placed++
  }
  for (const change of changes) {
    if (change.tool_call_id) {
      const step = byCall.get(change.tool_call_id)
      if (step) put(step, { change, byTime: false })
      else unplaced++
      continue
    }
    const index = at(change.ts)
    let step = index >= 0 ? order[index] : options.complete ? order[0] : undefined
    if (!step) { unplaced++; continue }
    // A change stamped a moment before its turn's prompt (or after its last step) stays in its own turn. The source
    // numbers turns its own way: only a turn next to the one at its time can be the same turn counted alike.
    const range = change.turn_index != null ? turns.get(change.turn_index) : undefined
    const turn = turnOf(step)
    if (range && turn != null && Math.abs(turn - change.turn_index!) === 1) step = turn < change.turn_index! ? range.first : range.last
    put(step, { change, byTime: true })
  }
  for (const list of byStep.values()) list.sort((a, b) => a.change.ts - b.change.ts)
  return { byStep, stepOf, placed, unplaced }
}

/** The changes of one step or turn by file: its name, its full path, the lines added and removed, and how many changes. */
export function memoryFiles(changes: readonly MemoryChange[]) {
  const files = new Map<string, { path: string; name: string; added?: number; removed?: number; count: number }>()
  for (const change of changes) {
    const file = files.get(change.path) ?? { path: change.path, name: shortName(change.path), count: 0 }
    file.count++
    if (change.lines_added != null) file.added = (file.added ?? 0) + change.lines_added
    if (change.lines_removed != null) file.removed = (file.removed ?? 0) + change.lines_removed
    files.set(change.path, file)
  }
  return [...files.values()]
}

/** "+2 −1", or empty when the source reported neither count. */
export const linesText = (added: number | null | undefined, removed: number | null | undefined) =>
  added == null && removed == null ? '' : fmtLines(added, removed)

const sizeText = (change: MemoryChange) =>
  `${change.before_source === 'absent' ? 'no file' : change.before_bytes == null ? NOT_REPORTED : fmtBytes(change.before_bytes)} → ${
    change.after_bytes == null ? NOT_REPORTED : fmtBytes(change.after_bytes)}`

export const byTimeNote = 'No tool call of this flow made it: shown on the step running at its time, in its turn.'
export function memoryDetails(change: MemoryChange, turn?: number | null) {
  return {
    operation: `${mechanismLabel(change.mechanism)} · ${change.operation || NOT_REPORTED}${change.tool_name ? ` with ${change.tool_name}` : ''}`,
    actor: `${actorLabel(change.actor).toLowerCase()}${change.agent_id ? ` (${change.agent_id})` : ''}${turn != null ? ` in turn ${fmtN(turn)}` : ''}`,
    size: sizeText(change), lines: linesText(change.lines_added, change.lines_removed),
  }
}

/**
 * What a change is, for a hover: its full path, memory, operation, who made it, its size before and after, its lines.
 * `turn`: the turn the view shows it in (a Turns row's number, a Flow step's turn). The change's own turn_index is never
 * printed: the ingester numbers it, not as the drawer counts turns.
 */
export function changeTitle(change: MemoryChange, byTime = false, turn?: number | null) {
  const { operation, actor, size, lines } = memoryDetails(change, turn)
  return [
    change.path, operation, `By ${actor}`, `Size ${size}${lines ? ` · lines ${lines}` : ''}`, ...byTime ? [byTimeNote] : [],
  ].join('\n')
}

/** The changes made in each turn, by the time of the turn's prompt: a change is in the last turn whose prompt came at or before it. */
export function turnMemory<T extends { ts: number }>(turns: readonly T[] | undefined, changes: readonly MemoryChange[] | undefined) {
  const byTurn = new Map<number, MemoryChange[]>()
  if (!turns?.length || !changes?.length) return { byTurn, outside: 0 }
  const starts = turns.map(turn => turn.ts).sort((a, b) => a - b)
  let outside = 0
  for (const change of changes) {
    let low = 0, high = starts.length - 1, found = -1
    while (low <= high) {
      const middle = (low + high) >> 1
      if (starts[middle] <= change.ts) { found = middle; low = middle + 1 } else high = middle - 1
    }
    if (found < 0) { outside++; continue }
    const list = byTurn.get(starts[found])
    if (list) list.push(change)
    else byTurn.set(starts[found], [change])
  }
  for (const list of byTurn.values()) list.sort((a, b) => a.ts - b.ts)
  return { byTurn, outside }
}

/** The change after (or before, `step` −1) the one at `from` seconds, in time order; wraps around at either end. */
export function nextChange(changes: readonly MemoryChange[], from: number | undefined, step: 1 | -1) {
  if (!changes.length) return undefined
  const ordered = [...changes].sort((a, b) => a.ts - b.ts)
  if (from == null) return step > 0 ? ordered[0] : ordered.at(-1)
  if (step > 0) return ordered.find(change => change.ts > from) ?? ordered[0]
  const before = ordered.filter(change => change.ts < from)
  return before.at(-1) ?? ordered.at(-1)
}
