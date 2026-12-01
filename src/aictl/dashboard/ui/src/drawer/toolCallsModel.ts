import type { DetailAgent } from '../data/contract.gen'
import type { Field } from '../ui/tableModel'

type ToolTotal = DetailAgent['tool_totals'][number]
type Calls = Pick<DetailAgent, 'agent' | 'tool_calls' | 'tool_totals'>

/**
 * The session's tool calls and failed calls. The listed calls are the newest few hundred only, so the counts come from
 * the session record, then from the per-tool totals, and from the list only when neither has them.
 */
/**
 * The calls of later pages name only the main agent (the server reads no board for a page): a subagent's call takes
 * the name an earlier listed call of that agent has.
 */
export function namedCalls<T extends { agent_id?: string | null; agent?: string | null }>(rows: readonly T[]): T[] {
  const names = new Map<string, string>()
  for (const row of rows) if (row.agent_id && row.agent) names.set(row.agent_id, row.agent)
  return rows.map(row => row.agent || !row.agent_id || !names.has(row.agent_id) ? row : { ...row, agent: names.get(row.agent_id)! })
}

export function callCounts(data: Calls) {
  const totals = data.tool_totals
  const sum = (key: 'calls' | 'failed') => totals?.length ? totals.reduce((total, row) => total + (row[key] ?? 0), 0) : undefined
  const calls = data.agent?.tool_calls ?? sum('calls') ?? data.tool_calls?.length
  const failed = data.agent?.failures ?? sum('failed') ?? data.tool_calls?.filter(row => row.failed).length
  return { calls: calls ?? undefined, failed: failed ?? undefined, listed: data.tool_calls?.length }
}

/** A P95 or a maximum this many times the median is marked: the tool's slow calls are far slower than its usual call. */
export const FAR_ABOVE_MEDIAN = 10

/** How far above the median the P95 and the slowest call are, as multiples; marked when far above it. */
export function spread(row: Pick<ToolTotal, 'p50_ms' | 'p95_ms' | 'max_ms'>) {
  const ratio = (value: number | null) => row.p50_ms && value != null ? value / row.p50_ms : undefined
  const p95 = ratio(row.p95_ms), max = ratio(row.max_ms)
  return { p95, max, far: (p95 ?? 0) >= FAR_ABOVE_MEDIAN || (max ?? 0) >= FAR_ABOVE_MEDIAN }
}

/**
 * A call target with the session's repository folder taken out: "/repo/src/a.ts" reads "src/a.ts", and a command that
 * names the folder ("cd /repo && make") reads "cd . && make". Another folder stays as it is.
 */
export function relativeTarget(target: string | null | undefined, root: string | null | undefined) {
  if (!target || !root) return target ?? undefined
  const base = root.replace(/[\\/]+$/, '')
  if (!base) return target
  const escaped = base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return target.replace(new RegExp(`${escaped}(?:[\\\\/]+|(?![^\\s"'\\\\/]))`, 'g'), match => match.length > base.length ? '' : '.')
}

/**
 * The columns that say something: a column with no value on any row, or the same value on every row of two or more,
 * is left out. The first column (the row's name) always stays.
 */
export function telling<T>(fields: readonly Field<T>[], rows: readonly T[] | null | undefined): Field<T>[] {
  if (!rows?.length) return [...fields]
  return fields.filter((field, index) => {
    if (index === 0) return true
    const values = rows.map(row => field.read(row) ?? null)
    if (values.every(value => value == null)) return false
    return rows.length < 2 || values.some(value => value !== values[0])
  })
}
