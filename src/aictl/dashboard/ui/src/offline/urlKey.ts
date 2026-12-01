/** Parameters that change from read to read without changing the answer: the page's random viewer name and cache-busters. */
const VOLATILE = new Set(['viewer', '_', 'cb', 'nocache'])
/** Parameters of a window that follows the clock: an offline copy opened later computes other values. */
const CLOCK = new Set(['since', 'until'])

/** The path and query of *input*, whatever form the caller passed it in. */
export function urlOf(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input
  if (input instanceof URL) return input.href
  return input.url
}

function parts(url: string, drop: ReadonlySet<string>) {
  const parsed = new URL(url, 'http://offline.invalid')
  const query = new URLSearchParams()
  for (const [key, value] of parsed.searchParams) if (!drop.has(key)) query.append(key, value)
  query.sort()
  const search = query.toString()
  return parsed.pathname + (search ? `?${search}` : '')
}

/** One key per answer: the path and the query with sorted parameters, without the ones that never change an answer. */
export const answerKey = (url: string) => parts(url, VOLATILE)

/** The key without the clock's window: what an offline copy falls back to when the exact key was not saved. */
export const looseKey = (url: string) => parts(url, new Set([...VOLATILE, ...CLOCK]))

/** The server's bundle of a session's answers (offline_bundle.py): read to save a copy, never itself saved. */
export const BUNDLE_ROUTE = '/api/board/agent/bundle'

/** The reads an offline copy holds: the dashboard's own GET routes and the board's sections (the drawer names tools
 * and reads windows by them), not the live stream, this node's whole board or the bundle. */
export function recordable(url: string) {
  const path = new URL(url, 'http://offline.invalid').pathname
  return path.startsWith('/api/') && !path.startsWith('/api/live/') && path !== '/api/history/board' && path !== BUNDLE_ROUTE
}
