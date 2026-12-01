import type { Answers, SavedAnswer } from './bundle'
import { derive, olderWindow } from './derive'
import { answerKey, looseKey, urlOf } from './urlKey'

export const NOT_SAVED = 'This view was not saved in the offline copy.'
export const READ_ONLY = 'This is an offline copy: it cannot change anything.'
export const NO_LIVE = 'This is an offline copy: live updates are off.'

const reply = (status: number, type: string, body: string) =>
  new Response(body, { status, headers: { 'Content-Type': type } })
const refusal = (status: number, error: string) => reply(status, 'application/json', JSON.stringify({ error, offline: true }))

/**
 * The fetch of an offline copy: a GET is answered from the saved answers, by its exact key, else by the newest answer
 * saved for the same request without its clock window; a GET not saved gets a 404 that says so (the panel shows its
 * error state, never a spinner), naming the layer that would hold it when the copy was saved without it (*layers*,
 * OfflineMeta.layers); every other method is refused.
 */
export function offlineFetch(answers: Answers, layers?: readonly string[]): typeof fetch {
  const loose = new Map<string, SavedAnswer>()
  for (const [key, answer] of Object.entries(answers)) loose.set(looseKey(key), answer)
  // Derived answers are made once per key: a filter chosen again, or a step opened again, reads the same answer.
  const made = new Map<string, SavedAnswer | undefined>()
  const derived = (key: string) => {
    if (!made.has(key)) made.set(key, derive(key, answers, layers))
    return made.get(key)
  }
  return async (input, init) => {
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined)
    if (signal?.aborted) throw signal.reason ?? new DOMException('The read was stopped.', 'AbortError')
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase()
    const url = urlOf(input)
    await Promise.resolve()
    if (method !== 'GET' && method !== 'HEAD') return refusal(405, READ_ONLY)
    const key = answerKey(url)
    // A read the copy saved, else one it answers from the session's whole data (derive.ts), else the same read of
    // another clock window. An older window of the flow is always made from the whole flow: a window saved under
    // another flow_epoch than the head the copy shows would place its rows at other positions.
    const answer = (olderWindow(key) ? derived(key) : undefined) ?? answers[key] ?? derived(key) ?? loose.get(looseKey(url))
    return answer ? reply(answer.status, answer.type, answer.body) : refusal(404, NOT_SAVED)
  }
}

/** The live stream of an offline copy: it cannot open, and the page says why. */
export class OfflineEventSource {
  constructor() { throw new Error(NO_LIVE) }
}

/** Make this page answer from the saved copy: fetch reads it, the live stream does not open. */
export function installOffline(answers: Answers, target: typeof globalThis = globalThis, layers?: readonly string[]) {
  target.fetch = offlineFetch(answers, layers)
  target.EventSource = OfflineEventSource as unknown as typeof EventSource
}
