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
    /** The listed failures of the kind by what the call ran or delegated to ("git" 12), most first; they add up to count. */
    groups: { kind: string; detail: string; count: number }[]
  }>()
  const addGroup = (groups: { kind: string; detail: string; count: number }[], group: { kind: string; detail: string } | undefined) => {
    if (!group?.kind) return
    const found = groups.find(item => item.kind === group.kind && item.detail === group.detail)
    if (found) found.count++
    else groups.push({ ...group, count: 1 })
  }
  for (const error of errors) {
    const kind = kinds.get(error.key)
    if (kind) {
      addGroup(kind.groups, error.group)
      kind.count++
      if (error.ts < kind.first) kind.first = error.ts
      if (error.ts > kind.last) { kind.last = error.ts; kind.message = error.detail || kind.message }
      continue
    }
    const row = failureRow(error)
    const toolName = /^tool:([^:]+):/.exec(error.key)?.[1]
    const total = toolName ? byTool.get(toolName) : undefined
    const groups: { kind: string; detail: string; count: number }[] = []
    addGroup(groups, error.group)
    kinds.set(error.key, { key: error.key, tool: row.tool, toolName, message: row.message, count: 1, first: error.ts, last: error.ts,
      toolCalls: total?.calls, toolFailed: total?.failed, groups })
  }
  for (const kind of kinds.values()) kind.groups.sort((a, b) => b.count - a.count || a.detail.localeCompare(b.detail))
  return [...kinds.values()].sort((a, b) => b.count - a.count || b.last - a.last)
}

/** How many failures the list holds of the session's total; the total only when the record has it. */
/**
 * The session's failures by kind, from the server's whole-session counts: failed tool calls (the header's Failures)
 * and failed model requests. The tab lists both, so its total is both; without the counts, the failed tool calls of
 * the agent's row.
 */
export function failureTotals(totals: { tool_failures?: number | null; request_errors?: number | null } | null | undefined,
  rowFailures?: number | null) {
  const toolCalls = totals?.tool_failures ?? rowFailures ?? undefined
  const requests = totals?.request_errors ?? undefined
  return { toolCalls, requests, total: toolCalls != null && requests != null ? toolCalls + requests : toolCalls }
}

export function listedFailures(listed: number | undefined, total: number | null | undefined) {
  const all = total != null && listed != null ? Math.max(total, listed) : total ?? listed
  return { listed, total: all ?? undefined, partial: listed != null && all != null && listed < all }
}
