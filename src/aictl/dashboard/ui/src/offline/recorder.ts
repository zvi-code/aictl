import type { Answers } from './bundle'
import { answerKey, recordable, urlOf } from './urlKey'

const ok = (status: number) => status >= 200 && status < 300

/** The text a recorder keeps at most (UTF-16 units): past it the oldest answers are dropped, and a save reads them
 * again. A 22 k-row session's answers are well under it. */
export const RECORD_BUDGET = 160 * 2 ** 20

/**
 * Records the answer of every GET the page reads through fetch while it runs: one answer per key (answerKey), the
 * newest kept, except that a failed answer never replaces a good one. It keeps at most *budget* of text, dropping the
 * oldest answers past it. It counts the reads in flight, so a caller can wait until the page has read what it shows
 * (`settled`).
 */
export function createRecorder(base: typeof fetch, now: () => number = Date.now, budget = RECORD_BUDGET) {
  const answers: Answers = {}
  let inflight = 0
  let last = now()
  // When the newest key was first recorded: a tab that reads page after page keeps adding keys; one that polls does not.
  let fresh = now()
  let size = 0
  const failed = new Set<string>()
  /** Keep *body* as the answer of *url*: the newest kept, except that a failed answer never replaces a good one. */
  const keep = (url: string, status: number, type: string, body: string) => {
    const key = answerKey(url)
    const before = answers[key]
    if (!before) fresh = now()
    if (!before || ok(status) || !ok(before.status)) {
      size += body.length - (before?.body.length ?? 0)
      // The newest answer goes last: the oldest are the first dropped past the budget.
      delete answers[key]
      answers[key] = { status, type, body }
      for (const old in answers) {
        if (size <= budget || old === key) break
        size -= answers[old].body.length
        delete answers[old]
        failed.delete(old)
      }
    }
    if (ok(status)) failed.delete(key)
    else if (answers[key] && !ok(answers[key].status)) failed.add(key)
  }
  const fetcher: typeof fetch = async (input, init) => {
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase()
    const url = urlOf(input)
    if (method !== 'GET' || !recordable(url)) return base(input, init)
    inflight++
    last = now()
    try {
      const response = await base(input, init)
      const body = await response.clone().text()
      keep(url, response.status, response.headers.get('Content-Type') ?? 'application/json', body)
      return response
    } finally {
      inflight--
      last = now()
    }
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
    /** Keys whose only answer is a failure. */
    failed: () => [...failed],
    inflight: () => inflight,
    /** No read in flight for *quiet* ms. */
    idle: (quiet: number) => inflight === 0 && now() - last >= quiet,
    /** How long ago a key was first recorded (ms). */
    since: () => now() - fresh,
    /** Start the quiet time again: what was just opened has its time to start its reads. */
    touch() { last = now(); fresh = now() },
  }
}
export type Recorder = ReturnType<typeof createRecorder>

/**
 * Wait until *recorder* has been idle for *quiet* ms; resolves to whether it settled. A tab that keeps reading new
 * answers (page after page of a long session) is waited for; one that reads nothing new for *stall* ms (a read that
 * polls, or hangs) is not, nor any tab past *limit* ms.
 */
export async function settled(recorder: Recorder, signal: AbortSignal,
  { quiet = 1500, stall = 300000, limit = 3600000, step = 200 } = {}) {
  const started = Date.now()
  while (!signal.aborted) {
    if (recorder.idle(quiet)) return true
    if (recorder.since() > stall || Date.now() - started > limit) return false
    await new Promise(done => setTimeout(done, step))
  }
  return false
}
