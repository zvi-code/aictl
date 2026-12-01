import type { DetailAgent } from '../data/contract.gen'

/**
 * The numbers of the tabs whose lists stop at 200 rows: Turns, Failures and loops, Changes. They come from the
 * server's whole-session counts (session_details.detail_counts gives the same), else from the lists. A tab's part
 * replaced the counts part's numbers with its list's length: "Changes 200" of a session that changed 513 files.
 */
export function listCounts(data: Pick<DetailAgent, 'turns' | 'errors' | 'files' | 'memory_changes' | 'loop' | 'totals'>) {
  const totals = data.totals
  const listed = data.files ? new Set(data.files.map(row => row.path)) : undefined
  const memory = data.memory_changes ? new Set(data.memory_changes.map(row => row.path)) : undefined
  const whole = totals?.changed_files
  // A memory file the session edited is in both lists: it counts once.
  const changes = listed && memory ? whole != null && whole > listed.size
    ? whole + [...memory].filter(path => !listed.has(path)).length
    : new Set([...listed, ...memory]).size : undefined
  const failures = totals?.tool_failures != null && totals.request_errors != null
    ? totals.tool_failures + totals.request_errors : data.errors?.length
  return {
    turns: totals?.turns ?? data.turns?.length,
    errors: data.errors ? (failures ?? 0) + Number(!!data.loop) : undefined,
    changes,
  }
}
