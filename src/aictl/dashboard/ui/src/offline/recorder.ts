import type { Answers } from './bundle'
import { answerKey, recordable, urlOf } from './urlKey'

const ok = (status: number) => status >= 200 && status < 300
/** An answer that failed rather than one the server gave on purpose: no answer (0), a 5xx, a timeout (408) or a
 * throttle (429). A 404 or 409 that says why (no report, not available in this scope) is the answer the live page shows,
 * and the copy shows it the same. */
export const failure = (status: number) => status === 0 || status >= 500 || status === 408 || status === 429

/** The text a recorder keeps at most (UTF-16 units) while no copy is being saved: past it the oldest answers are
 * dropped. A 22 k-row session's answers are well under it. */
export const RECORD_BUDGET = 160 * 2 ** 20

/**
 * Records the answer of every GET the page reads through fetch while it runs: one answer per key (answerKey), the
 * newest kept, except that a failed answer never replaces one the server gave on purpose. It keeps at most *budget* of
 * text, dropping the oldest answers past it, except while a save holds it (`hold`): then nothing is dropped, and each
 * answer dropped since the save began is counted (`dropped`), so the save says so.
 */
export function createRecorder(base: typeof fetch, budget = RECORD_BUDGET) {
  const answers: Answers = {}
  let size = 0
  let holding = 0
  const dropped = new Set<string>()
  const failed = new Set<string>()
  /** Keep *body* as the answer of *url*: the newest kept, except that a failed answer never replaces a given one. */
  const keep = (url: string, status: number, type: string, body: string) => {
    const key = answerKey(url)
    const before = answers[key]
    if (!before || !failure(status) || failure(before.status)) {
      size += body.length - (before?.body.length ?? 0)
      // The newest answer goes last: the oldest are the first dropped past the budget.
      delete answers[key]
      answers[key] = { status, type, body }
      for (const old in answers) {
        if (holding || size <= budget || old === key) break
        size -= answers[old].body.length
        delete answers[old]
        failed.delete(old)
        dropped.add(old)
      }
    }
    if (!failure(status)) failed.delete(key)
    else if (answers[key] && failure(answers[key].status)) failed.add(key)
  }
  const fetcher: typeof fetch = async (input, init) => {
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase()
    const url = urlOf(input)
    if (method !== 'GET' || !recordable(url)) return base(input, init)
    const response = await base(input, init)
    const body = await response.clone().text()
    keep(url, response.status, response.headers.get('Content-Type') ?? 'application/json', body)
    return response
  }
  return {
    fetch: fetcher,
    answers,
    keep,
    /** The saved text, in UTF-16 units (about bytes: the answers are mostly ASCII JSON). */
    size: () => size,
    count: () => Object.keys(answers).length,
    /** The good answer recorded for *url*, if there is one. */
    answer(url: string) {
      const saved = answers[answerKey(url)]
      return saved && ok(saved.status) ? saved : undefined
    },
    /** An answer the server gave on purpose is recorded for *url* (a 200, or a 404 that says why). */
    given: (url: string) => { const saved = answers[answerKey(url)]; return !!saved && !failure(saved.status) },
    /** Keys whose only answer is a failure. */
    failed: () => [...failed],
    /** Keep every answer while a save reads (*on*), and let the budget drop the oldest again once it ends. Starting a
     * hold forgets what was dropped before it. */
    hold(on: boolean) {
      if (on && !holding) dropped.clear()
      holding = Math.max(0, holding + (on ? 1 : -1))
    },
    /** The keys dropped past the budget since the current hold began (none while it holds) and still not recorded again. */
    dropped: () => [...dropped].filter(key => !answers[key]),
  }
}
export type Recorder = ReturnType<typeof createRecorder>
