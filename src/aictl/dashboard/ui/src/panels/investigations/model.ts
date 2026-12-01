import type { FocusPick } from '../../drawer/investigationModel'

/** A row of a section's list, by field name. */
export type Fields = Record<string, unknown>
export const num = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? value : undefined
export const str = (value: unknown) => typeof value === 'string' ? value : ''

/** When a turn starts: its prompt, or for turn 0 (before the first prompt) its first event. */
export const turnStart = (turn: Fields) => num(turn.ts) ?? num(turn.first_ts)

/** The window of a turn, as the analyzers count it: from its prompt up to the next turn's prompt; the last turn
 * runs to its last event (one second past it, so the window keeps that event). */
export function turnWindow(turns: readonly Fields[], index: number): { since?: number; until?: number } {
  const turn = turns[index]
  if (!turn) return {}
  const next = turns[index + 1]
  const last = num(turn.last_ts)
  return { since: turnStart(turn), until: (next && turnStart(next)) ?? (last == null ? undefined : last + 1) }
}

/** The turns a reader can jump to beyond the stored picks: the largest prompt typed by a person, and the first turn
 * that wrote a file and the first that made a commit. Each names its turn and the value that picked it. */
export function extraFocus(turns: readonly Fields[]): Record<string, FocusPick | null> {
  const asked = turns.filter(turn => (num(turn.turn) ?? 0) > 0)
  const pick = (turn: Fields | undefined, value: number | undefined): FocusPick | null =>
    turn && value != null ? { turn: num(turn.turn)!, value, ts: turnStart(turn) } : null
  const typed = asked.filter(turn => str(turn.origin) === 'human' && (num(turn.prompt_bytes) ?? 0) > 0)
  const largest = typed.reduce<Fields | undefined>((best, turn) =>
    !best || (num(turn.prompt_bytes) ?? 0) > (num(best.prompt_bytes) ?? 0) ? turn : best, undefined)
  const firstEdit = asked.find(turn => (num(turn.writes) ?? 0) > 0)
  const firstCommit = asked.find(turn => (num(turn.commits) ?? 0) > 0)
  return {
    largest_prompt: pick(largest, num(largest?.prompt_bytes)),
    first_edit: pick(firstEdit, num(firstEdit?.writes)),
    first_commit: pick(firstCommit, num(firstCommit?.commits)),
  }
}

/** The value at a nearest-rank percentile of the values (0.5 the median); undefined without values. */
export function percentile(values: readonly number[], share: number): number | undefined {
  if (!values.length) return undefined
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(share * sorted.length) - 1))]
}

/** The largest number of intervals open at one time, and the first moment it is reached. */
export function maxConcurrent(intervals: readonly { start: number; end: number }[]): { count: number; at?: number } {
  const edges = intervals.flatMap(item => [{ t: item.start, d: 1 }, { t: item.end, d: -1 }]).sort((a, b) => a.t - b.t || a.d - b.d)
  let open = 0, best = 0, at: number | undefined
  for (const edge of edges) {
    open += edge.d
    if (open > best) { best = open; at = edge.t }
  }
  return { count: best, at }
}

/** Where the rank of *value* falls among *values*, largest first (1 is the largest). */
export const rankOf = (values: readonly number[], value: number) => values.filter(other => other > value).length + 1

/** The step flow of a turn when the analyzer stored none: what the turn did, by kind, from its counts. Its order is
 * the usual order of work, not the order of the calls; the card says so. */
export function countedSteps(turn: Fields): { kind: string; label: string; count: number }[] {
  const steps: { kind: string; label: string; count: number }[] = []
  const add = (kind: string, label: string, value: unknown) => { const count = num(value) ?? 0; if (count > 0) steps.push({ kind, label, count }) }
  add('skill', 'skills', turn.skills)
  add('read', 'reads', turn.reads)
  add('subagents', 'subagents', turn.spawns)
  add('edit', 'edits', turn.edits)
  add('shell', 'shell calls', turn.shell)
  add('test', 'test runs', turn.tests)
  add('commit', 'commits', turn.commits)
  add('web', 'web', turn.web)
  add('mcp', 'MCP calls', turn.mcp)
  return steps
}

/** Failed calls grouped by call key, most failed first, with the exit codes seen: what a turn's failures were when
 * the analyzer stored no summary of them. */
export function failuresByKey(rows: readonly Fields[]): { key: string; tool: string; detail: string; failed: number; exits: Record<string, number> }[] {
  const groups = new Map<string, { key: string; tool: string; detail: string; failed: number; exits: Record<string, number> }>()
  for (const row of rows) {
    const tool = str(row.tool_name), detail = str(row.detail)
    const key = [tool, detail].filter(Boolean).join(' › ')
    const group = groups.get(key) ?? { key, tool, detail, failed: 0, exits: {} }
    group.failed += 1
    const exit = str(row.exit_code) || 'none'
    group.exits[exit] = (group.exits[exit] ?? 0) + 1
    groups.set(key, group)
  }
  return [...groups.values()].sort((a, b) => b.failed - a.failed || a.key.localeCompare(b.key))
}

/** The short form of a subagent's id the tables show; the full id is the hover. */
export const shortAgent = (id: string) => id.replace(/^a/, '').slice(0, 8)
