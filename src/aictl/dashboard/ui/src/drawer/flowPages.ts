import { createEffect, createMemo, createSignal, type Accessor } from 'solid-js'
import type { DetailAgentFlow, FlowEvent, FlowSummary } from '../data/contract.gen'
import { json } from '../panels/data'
import { eventIdentity } from './flowModel'
import { useReadEverything } from '../offline/mode'

/** Events in the newest window, and in each older window read while the reader scrolls back. */
export const FLOW_PAGE = 500
/** The largest window the server returns in one read (MAX_FLOW_EVENTS). */
export const FLOW_CHUNK = 10000

type Older = { key: string; epoch: string; from: number; first: number; more: boolean; events: readonly FlowEvent[] }
/** How far a Load all has come: `total` is unknown while the server reads the session's older events. */
export type LoadProgress = { loaded: number; total?: number }
const windowStart = (data: DetailAgentFlow) => data.summary?.offset ?? data.summary?.omitted_events ?? 0
/** The position of the oldest event the server has read, and whether it has older ones still to read. */
const firstOf = (data: DetailAgentFlow) => data.summary?.first_offset ?? 0
const moreOf = (data: DetailAgentFlow) => data.summary?.older_events ?? false
const epochOf = (data: DetailAgentFlow) => data.summary?.flow_epoch ?? ''

/**
 * One session flow assembled from windows of the server's matching events.
 *
 * The server reads a long flow in segments, newest first, and counts positions from where its
 * first read started: the newest events have positions from 0, and older ones, read on demand,
 * negative positions. Positions of loaded events never move, so windows read at different times
 * fit together. `head` is the newest window, which the live stream replaces as events arrive.
 * Older windows are read by position and kept below the head, so the loaded events always cover
 * one unbroken range that ends at the newest event. A new `flow_epoch` means the server started
 * the flow again (its positions start over): the older windows are dropped.
 *
 * `summary` is the newest summary of the flow the server sent, with the head or with an older window: the server
 * counts what it has read, so a window read after the head knows more of the session than the head does.
 * `loadAll` reads every older event: the server reads them all at once (`endpoint(..., true)`), then the windows
 * follow, FLOW_CHUNK at a time; `progress` says how far it is, and `refresh` reads the head again at the end,
 * so the newest events get the numbers the server could give only once it had read the session from its start.
 */
export function flowPages(head: Accessor<DetailAgentFlow | undefined>, key: Accessor<string>,
  endpoint: (offset: number, limit: number, all?: boolean) => string, refresh?: () => void) {
  const [older, setOlder] = createSignal<Older>()
  const [loading, setLoading] = createSignal(false)
  const [problem, setProblem] = createSignal('')
  /** A requested window was dropped: it came from another read of the flow than the newest one. */
  const [dropped, setDropped] = createSignal(false)
  const [progress, setProgress] = createSignal<LoadProgress>()
  /** The key of the flow a Load all read to its start: the newest window read again after it is shown with every
   * older event loaded, so it is current, not "the last available data". */
  const [whole, setWhole] = createSignal<string>()
  const [latest, setLatest] = createSignal<{ key: string; epoch: string; summary: FlowSummary }>()
  let last: { key: string; epoch: string; start: number; events: readonly FlowEvent[] } | undefined
  let running: Promise<void> | undefined

  const heard = (current: string, data: DetailAgentFlow) => {
    if (data.summary) setLatest({ key: current, epoch: epochOf(data), summary: data.summary })
  }

  createEffect(() => ({ data: head(), key: key() }), ({ data, key: current }) => {
    if (!data) return
    heard(current, data)
    const start = windowStart(data)
    const epoch = epochOf(data)
    const previous = last?.key === current && last.epoch === epoch ? last : undefined
    if (last?.key !== current) setDropped(false)
    last = { key: current, epoch, start, events: data.turns }
    if (older() && (older()!.key !== current || older()!.epoch !== epoch)) setOlder(undefined)
    if (!previous || start <= previous.start) return
    const left = previous.events.slice(0, start - previous.start)
    const kept = below()
    setOlder({ key: current, epoch, from: kept?.from ?? previous.start, first: kept?.first ?? firstOf(data),
      more: kept?.more ?? moreOf(data), events: [...kept?.events ?? [], ...left] })
  })

  const below = () => {
    const kept = older()
    const data = head()
    return kept && kept.key === key() && (!data || kept.epoch === epochOf(data)) ? kept : undefined
  }
  const oldest = createMemo(() => {
    const data = head()
    return below()?.from ?? (data ? windowStart(data) : 0)
  })
  /** The oldest position the server has read, and whether it has older events still unread. */
  const first = () => below()?.first ?? (head() ? firstOf(head()!) : 0)
  const more = () => oldest() > first() || (below()?.more ?? (head() ? moreOf(head()!) : false))
  /** Whether every event of the flow is known: the count of unloaded events is then exact. */
  const complete = () => !(below()?.more ?? (head() ? moreOf(head()!) : false))
  const matched = () => {
    const data = head()
    return data ? data.summary?.matched_events ?? windowStart(data) + data.turns.length : 0
  }
  /** Events read by the server but not loaded here; older events it has not read are not counted. */
  const unloaded = () => Math.max(0, oldest() - first())
  const summary = () => {
    const known = latest(), data = head()
    return known && known.key === key() && (!data || known.epoch === epochOf(data)) ? known.summary : data?.summary
  }
  const events = createMemo(() => {
    const merged = new Map<string, FlowEvent>()
    for (const event of below()?.events ?? []) merged.set(eventIdentity(event), event)
    for (const event of head()?.turns ?? []) merged.set(eventIdentity(event), event)
    return [...merged.values()]
  })

  /** Read older windows down to position `target`, or one more window when no target is given.
   * `-Infinity` reads the whole flow; `all` asks the server to read all of it before the first window. */
  function loadOlder(target?: number, all = false) {
    if (running || dropped()) return running ?? Promise.resolve()
    const current = key()
    const epoch = head() ? epochOf(head()!) : ''
    let from = oldest()
    const until = target ?? from - FLOW_PAGE
    if (!head() || from <= until || !more()) return Promise.resolve()
    setLoading(true); setProblem('')
    running = (async () => {
      try {
        let firstKnown = first()
        let moreKnown = more()
        let whole = all
        while (from > until && moreKnown && key() === current) {
          const offset = Math.max(until, from - FLOW_CHUNK)
          const data = await json<DetailAgentFlow>(endpoint(offset, from - offset, whole))
          whole = false
          if (key() !== current) return
          if (epochOf(data) !== epoch) {
            // The server started this flow again: its positions are new, so the window does not fit.
            // Say so and stop offering older events until a retry reads the flow's newest ones again.
            setOlder(undefined)
            setDropped(true)
            return
          }
          heard(current, data)
          const start = windowStart(data)
          firstKnown = firstOf(data)
          moreKnown = start > firstKnown || moreOf(data)
          if (start >= from) {
            // Nothing older in this window: the flow starts here.
            setOlder({ key: current, epoch, from, first: firstKnown, more: false, events: below()?.events ?? [] })
            return
          }
          const kept = below()
          setOlder({ key: current, epoch, from: start, first: firstKnown, more: moreOf(data),
            events: [...data.turns, ...kept?.events ?? []] })
          from = start
          if (progress()) setProgress({ loaded: matched() - start, total: moreOf(data) ? undefined : matched() - firstKnown })
        }
      } catch (error) {
        if (key() === current) setProblem(error instanceof Error ? error.message : String(error))
      } finally {
        running = undefined
        setLoading(false)
      }
    })()
    return running
  }

  /** Read every older event: the server reads the rest of the session at once, then the windows follow. */
  function loadAll() {
    if (running || dropped() || !head() || !more()) return running ?? Promise.resolve()
    const current = key()
    setProgress({ loaded: matched() - oldest() })
    return loadOlder(-Infinity, true).then(() => {
      setProgress(undefined)
      if (key() === current && !problem() && !dropped() && !more()) { setWhole(current); refresh?.() }
    })
  }
  const loadedAll = () => whole() === key() && !dropped() && complete()
  // An offline copy holds the whole flow: while one is saved (off-screen), and when it is opened, every older window is read.
  const everything = useReadEverything()
  createEffect(() => everything() && !!head() && more() && !loading() && !problem() && !dropped(),
    all => { if (all) void loadAll() })

  /** Forget a dropped window, so older events can be asked for again. */
  const retry = () => { setDropped(false); setProblem('') }

  return { events, oldest, first, more, complete, loadedAll, unloaded, matched, summary, loading, progress, problem, dropped, retry,
    loadOlder: (target?: number) => loadOlder(target), loadAll }
}

/**
 * Read the flow down to the event of a time in large windows instead of one window at a time: `probe` reads the flow
 * with `at` and limit 1, which makes the server read its older segments down to that time and state the event's
 * position (summary.at_offset); `loadOlder` then reads down to that position. A position from a read of another epoch
 * does not fit the loaded windows and is not used, and a failed probe leaves the caller to look window by window.
 * Resolves to whether it read down to a position.
 */
export async function readDownTo(epoch: string | undefined, probe: () => Promise<DetailAgentFlow>,
  loadOlder: (target: number) => Promise<void>): Promise<boolean> {
  let data: DetailAgentFlow
  try {
    data = await probe()
  } catch {
    return false
  }
  const target = data.summary?.at_offset
  if (target == null || data.summary?.flow_epoch !== epoch) return false
  await loadOlder(target)
  return true
}
