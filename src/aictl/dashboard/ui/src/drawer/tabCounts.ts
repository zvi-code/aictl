import type { DetailAgent } from '../data/contract.gen'
import { DETAIL_PAGE } from './listPages'

/**
 * The length of a list when it is the whole list: its continuation says so (null), or, for a list without one, it is
 * shorter than a page. A list of a page or more without totals counts nothing: the Overview part's 200 failures
 * replaced the counts part's 394 on the Failures tab.
 */
function wholeLength(list: readonly unknown[] | null | undefined, next: string | null | undefined) {
  if (!list) return undefined
  return next === null || (next === undefined && list.length < DETAIL_PAGE) ? list.length : undefined
}

/**
 * The numbers of the tabs whose lists stop at 200 rows: Turns, Failures and loops, Changes. They come from the
 * server's whole-session counts (session_details.detail_counts gives the same), else from the lists. A tab's part
 * replaced the counts part's numbers with its list's length: "Changes 200" of a session that changed 513 files.
 */
export function listCounts(data: Pick<DetailAgent, 'turns' | 'errors' | 'files' | 'memory_changes' | 'loop' | 'totals' | 'pages'>) {
  const totals = data.totals
  const listed = data.files ? new Set(data.files.map(row => row.path)) : undefined
  const memory = data.memory_changes ? new Set(data.memory_changes.map(row => row.path)) : undefined
  const whole = totals?.changed_files
  // A memory file the session edited is in both lists: it counts once.
  const changes = listed && memory ? whole != null && whole > listed.size
    ? whole + [...memory].filter(path => !listed.has(path)).length
    : whole != null || wholeLength(data.files, data.pages?.files) != null ? new Set([...listed, ...memory]).size : undefined
    : undefined
  const failures = totals?.tool_failures != null && totals.request_errors != null
    ? totals.tool_failures + totals.request_errors : wholeLength(data.errors, data.pages?.errors)
  return {
    turns: totals?.turns ?? wholeLength(data.turns, undefined),
    errors: failures != null ? failures + Number(!!data.loop) : undefined,
    changes,
  }
}
