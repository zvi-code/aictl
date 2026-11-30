import { createStore, type StoreSetter } from 'solid-js'
import type { AppliedLiveChange, LiveStore } from './store'

interface ResourceState<Value> {
  status: 'loading' | 'ready' | 'refreshing' | 'error' | 'stale'
  data: Value | undefined
  error: unknown
}

interface Entry<Value> {
  state: Readonly<ResourceState<Value>>
  setState: StoreSetter<ResourceState<Value>>
  consumers: number
  request?: AbortController
  hasData: boolean
  invalidated: boolean
  /** What the answer was read for (acquire's *token*): a released answer is never shown for another token. */
  token?: unknown
  /** The answer's size by the cache's *weigh*. */
  weight: number
  /** The same request for an earlier window (acquire's *family*): shown while this key is read the first time. */
  family?: string
  /** The answer shown is borrowed from an earlier window of the family, not this key's own. */
  borrowed: boolean
  /** A newer read of this key was stopped before it answered, or failed: the answer kept is older than what was asked for. */
  unread: boolean
}

interface ResourceOptions<Key extends string, Value> {
  load: (key: Key, signal: AbortSignal, fetch: typeof globalThis.fetch) => Promise<Value>
  fetch?: typeof globalThis.fetch
  /** How many released keys keep their last answer (default KEPT_KEYS). */
  keptKeys?: number
  /** How much the kept answers of released keys may weigh together, by *weigh* (default KEPT_WEIGHT). */
  keptWeight?: number
  /** An answer's weight, such as the length of its text (default 0: only keptKeys bounds the kept answers). */
  weigh?: (value: Value) => number
  live?: {
    store: Pick<LiveStore, 'subscribeApplied'>
    relatesTo: (key: Key, change: AppliedLiveChange) => boolean
    /** A key on screen is read again when its source changes (default true). A released key's kept answer is
     * dropped either way: it is known to be outdated. */
    reread?: boolean
  }
}

/** Released keys whose read goes on. Few, so released reads cannot take the browser's few connections to
 * the server from the reads on screen. A finished answer holds no connection: see KEPT_KEYS. */
export const IDLE_KEYS = 4
/** Released keys that keep their last answer, so a view, tab or screen that is opened again shows it at once
 * while it is read again. Every Insights view, a session drawer's tabs and the board's sections fit. */
export const KEPT_KEYS = 128
/** The kept answers of a cache weigh together at most this much (UTF-16 units of answer text, about 2 bytes
 * each): an Insights answer is 15 to 55 thousand, a session's Flow about 300 thousand, a long transcript millions.
 * Parsed, the 16 Mi units of text take about 30 to 60 MB of the page. */
export const KEPT_WEIGHT = 16 * 1024 * 1024

export function createResourceCache<Key extends string, Value>({
  load, fetch = (input, init) => globalThis.fetch(input, init), live,
  keptKeys = KEPT_KEYS, keptWeight = KEPT_WEIGHT, weigh = () => 0,
}: ResourceOptions<Key, Value>) {
  const entries = new Map<Key, Entry<Value>>()
  let unsubscribe: (() => void) | undefined
  // The token of the newest acquire: released answers read for another one are dropped.
  let current: unknown

  async function read(key: Key, entry: Entry<Value>) {
    if (entry.request || entry.consumers === 0) return
    const request = new AbortController()
    entry.request = request
    entry.setState(draft => {
      draft.status = entry.hasData || entry.borrowed ? 'refreshing' : 'loading'
      draft.error = null
    })
    try {
      const data = await load(key, request.signal, fetch)
      if (request.signal.aborted) return
      entry.hasData = true
      entry.borrowed = false
      entry.unread = false
      entry.weight = weigh(data)
      entry.setState(draft => {
        draft.status = 'ready'
        draft.data = data
      })
    } catch (error) {
      if (request.signal.aborted) return
      // An earlier window's answer is not shown as this key's last answer.
      const borrowed = entry.borrowed
      entry.borrowed = false
      entry.unread = true
      entry.setState(draft => {
        draft.status = entry.hasData ? 'stale' : 'error'
        draft.error = error
        if (borrowed) draft.data = undefined
      })
    } finally {
      // A read stopped by stopRead has already given its place away.
      if (entry.request === request) {
        entry.request = undefined
        // If the source changed during this read, make one more read after it ends.
        if (entry.invalidated) {
          entry.invalidated = false
          void read(key, entry)
        }
      }
    }
  }

  function onApplied(changes: readonly AppliedLiveChange[]) {
    if (!live || !changes.length) return
    for (const [key, entry] of entries) {
      if (!changes.some(change => live.relatesTo(key, change))) continue
      if (entry.consumers === 0) drop(key)
      else if (live.reread === false) continue
      else if (entry.request) entry.invalidated = true
      else void read(key, entry)
    }
  }

  // Keys no panel reads now, oldest first. A panel that scrolls away and back, or a view, tab or screen that is
  // opened again, joins its read still in flight, or shows its last answer while it reads again.
  const idle = new Set<Key>()

  function drop(key: Key) {
    const entry = entries.get(key)
    idle.delete(key)
    entries.delete(key)
    entry?.request?.abort()
    if (entries.size === 0) {
      unsubscribe?.()
      unsubscribe = undefined
    }
  }

  /** Stop a released key's read in flight. Its last answer stays (it is read again when wanted); without one
   * the key is dropped. */
  function stopRead(key: Key, entry: Entry<Value>) {
    if (!entry.hasData) { drop(key); return }
    entry.unread ||= !!entry.request
    entry.request?.abort()
    entry.request = undefined
    entry.invalidated = false
    entry.setState(draft => { draft.status = 'ready' })
  }

  /** What is kept for released keys stays within keptKeys and keptWeight: the oldest released go first. */
  function trim() {
    let weight = 0
    for (const key of idle) weight += entries.get(key)?.weight ?? 0
    for (const key of idle) {
      if (idle.size <= keptKeys && weight <= keptWeight) break
      weight -= entries.get(key)?.weight ?? 0
      drop(key)
    }
  }

  /** A new token (a refresh, another node, project, filter or period): released answers of the old one go. */
  function follow(token: unknown) {
    if (Object.is(token, current)) return
    current = token
    for (const key of [...idle]) if (!Object.is(entries.get(key)?.token, token)) drop(key)
  }

  /** The newest answer of an earlier window of *family*, read for *token*. */
  function earlier(family: string, token: unknown, except: Key) {
    let found: Value | undefined
    for (const [key, entry] of entries) {
      if (key !== except && entry.family === family && entry.hasData && Object.is(entry.token, token)) found = entry.state.data
    }
    return found
  }

  return {
    // Release the handle when its panel hides, unmounts, or changes key. *token* names what the answer is read
    // for (a refresh count and the page's selection, for example): a released answer read for another token is
    // dropped, never shown. *family* names the request without its window, for a window that follows the clock.
    // *settled* says the answer cannot change while its token holds (a period fixed when the page loaded, a
    // session that has ended): a kept answer is then shown as it is and nothing is read. Without it a kept
    // answer is shown at once and read again once, so it is never shown without a read behind it.
    acquire(key: Key, token?: unknown, family?: string, settled = false) {
      follow(token)
      let entry = entries.get(key)
      if (entry && entry.consumers === 0 && !Object.is(entry.token, token)) {
        drop(key)
        entry = undefined
      }
      if (!entry) {
        const [state, setState] = createStore<ResourceState<Value>>({ status: 'loading', data: undefined, error: null })
        entry = { state, setState, consumers: 0, hasData: false, invalidated: false, token, weight: 0, family, borrowed: false, unread: false }
        entries.set(key, entry)
        const before = family === undefined ? undefined : earlier(family, token, key)
        if (before !== undefined) {
          entry.borrowed = true
          setState(draft => { draft.data = before })
        }
      }
      idle.delete(key)
      const mine = entry
      mine.consumers++
      unsubscribe ??= live?.store.subscribeApplied(onApplied)
      const kept = settled && mine.hasData && !mine.borrowed && !mine.unread && !mine.request
      if (mine.consumers === 1 && !kept) void read(key, mine)
      let released = false
      return {
        state: mine.state,
        /** Read again; *next* is the token the new answer is read for (the same one when omitted). */
        refetch(next?: unknown) {
          if (released) return
          if (next !== undefined) {
            mine.token = next
            follow(next)
          }
          return read(key, mine)
        },
        release() {
          if (released) return
          released = true
          if (--mine.consumers !== 0) return
          idle.add(key)
          // Reads no panel waits for: only a few go on, oldest stopped first, so they cannot take the
          // browser's few connections from the reads on screen.
          const reading = [...idle].filter(other => entries.get(other)?.request)
          for (const other of reading.slice(0, Math.max(0, reading.length - IDLE_KEYS))) stopRead(other, entries.get(other)!)
          trim()
        },
      }
    },
  }
}
