import { createRecorder, type Recorder } from './recorder'

/**
 * The recorder of the session window: installed on the page's fetch while a session window is open, so the answers
 * the reader has already read are at hand when a copy is saved, and the save reads only what is missing. It never
 * changes what a read answers; it keeps a copy of each answer, bounded by RECORD_BUDGET. Each session window starts
 * its own: a copy holds the answers of its session, not those of a window opened before it.
 */
let live: typeof fetch | undefined
let current: Recorder | undefined

/** Start recording for a session window that opened; returns the release, called when it closes. */
export function captureAnswers() {
  live ??= globalThis.fetch
  const mine = createRecorder(live.bind(globalThis))
  current = mine
  globalThis.fetch = mine.fetch
  return () => {
    if (current !== mine) return
    // Put the page's fetch back only when nothing replaced the recorder since.
    if (globalThis.fetch === mine.fetch && live) globalThis.fetch = live
    current = undefined
    live = undefined
  }
}

/** The answers recorded since the session window opened, if one is open. */
export const capturedAnswers = () => current
