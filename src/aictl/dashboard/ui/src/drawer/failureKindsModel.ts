import type { DetailAgent } from '../data/contract.gen'
import { failureRow } from './failureModel'

/**
 * The listed failures grouped by kind (their key: the tool and the message with digits as "#"), the most frequent
 * first. Each kind carries its tool's calls and failures in the whole session, from the per-tool totals.
 */
export function failureKinds(errors: DetailAgent['errors'] | null | undefined, totals?: DetailAgent['tool_totals'] | null) {
  if (errors == null) return undefined
  const byTool = new Map((totals ?? []).map(row => [row.name, row]))
  const kinds = new Map<string, {
    key: string; tool?: string; toolName?: string; message?: string; count: number; first: number; last: number
    toolCalls?: number; toolFailed?: number
  }>()
  for (const error of errors) {
    const kind = kinds.get(error.key)
    if (kind) {
      kind.count++
      if (error.ts < kind.first) kind.first = error.ts
      if (error.ts > kind.last) { kind.last = error.ts; kind.message = error.detail || kind.message }
      continue
    }
    const row = failureRow(error)
    const toolName = /^tool:([^:]+):/.exec(error.key)?.[1]
    const total = toolName ? byTool.get(toolName) : undefined
    kinds.set(error.key, { key: error.key, tool: row.tool, toolName, message: row.message, count: 1, first: error.ts, last: error.ts,
      toolCalls: total?.calls, toolFailed: total?.failed })
  }
  return [...kinds.values()].sort((a, b) => b.count - a.count || b.last - a.last)
}

/** How many failures the list holds of the session's total; the total only when the record has it. */
export function listedFailures(listed: number | undefined, total: number | null | undefined) {
  const all = total != null && listed != null ? Math.max(total, listed) : total ?? listed
  return { listed, total: all ?? undefined, partial: listed != null && all != null && listed < all }
}
