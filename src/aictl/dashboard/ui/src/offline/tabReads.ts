import type { DetailAgent, DetailAgentFlow } from '../data/contract.gen'
import { FLOW_CHUNK, FLOW_PAGE } from '../drawer/flowPages'
import { MAX_LIST_PAGE, type ListPage, type PagedList } from '../drawer/listPages'
import { path } from '../drawer/shared'
import type { PanelContext } from '../panels/types'

/**
 * The reads of a session window's tabs, made without opening the tabs: an offline copy reads each tab's data through
 * the recorder, many at a time, instead of rendering every tab in turn (a tab rendered out of sight kept the page busy
 * for minutes). Each read is the path the tab itself reads while a copy is saved (every page of its lists, every
 * window of its flow), so the copy answers the tab as saved.
 */

/** A read through the page's fetch (the recorder while saving): its JSON answer, or undefined when it failed.
 * *again*: read it again even when it was read already (the newest answer is the one recorded). */
export type Read = (url: string, again?: boolean) => Promise<unknown>

/** How long one read of a copy being saved may take (ms): past it the read is given up and the copy says "not saved". */
export const READ_TIMEOUT = 60000

export interface PoolOptions {
  /** An answer already recorded for a URL: it is used, and the URL is not read again (unless asked again). */
  known?: (url: string) => string | undefined
  /** ms a read may take before it is given up. */
  timeout?: number
  /** Called when a read is asked (once per URL) and when it ends. */
  onAsk?: (url: string) => void
  onEnd?: (url: string, saved: boolean) => void
}

/**
 * A pool of reads: at most *size* in flight at once, each URL read once (a second ask waits for the first read)
 * unless asked again. A URL whose answer is already *known* is not read. A read that takes longer than *timeout* is
 * given up (`missed`), and so is every read once *signal* is aborted: the reads in flight stop at once.
 */
export function createPool(size: number, signal: AbortSignal,
  base: (url: string, signal: AbortSignal) => Promise<Response> = (url, stop) => fetch(url, { signal: stop }),
  options: PoolOptions = {}) {
  const { known, timeout = READ_TIMEOUT, onAsk, onEnd } = options
  let running = 0
  const waiting: (() => void)[] = []
  const asked = new Map<string, Promise<unknown>>()
  const missed = new Set<string>()
  const parse = (text: string) => { try { return JSON.parse(text) as unknown } catch { return text } }
  const slot = async () => {
    while (running >= size && !signal.aborted) await new Promise<void>(resume => waiting.push(resume))
    running++
  }
  const release = () => { running--; waiting.shift()?.() }
  // Waiting readers go on when the pool is stopped: they find the signal aborted and read nothing.
  signal.addEventListener('abort', () => { while (waiting.length) waiting.shift()?.() }, { once: true })
  const fetchOne = async (url: string) => {
    if (signal.aborted) return undefined
    await slot()
    const stop = new AbortController()
    const quit = () => stop.abort()
    signal.addEventListener('abort', quit, { once: true })
    const timer = setTimeout(quit, timeout)
    try {
      if (signal.aborted) return undefined
      const answer = await base(url, stop.signal)
      const text = await answer.text()
      missed.delete(url)
      if (!answer.ok) return undefined
      return parse(text)
    } catch {
      // Timed out, failed on the network, or stopped: the copy says the answer was not saved.
      if (!signal.aborted) missed.add(url)
      return undefined
    } finally {
      clearTimeout(timer)
      signal.removeEventListener('abort', quit)
      release()
    }
  }
  const read: Read = (url, again = false) => {
    let kept = again ? undefined : asked.get(url)
    if (!kept) {
      const saved = again ? undefined : known?.(url)
      onAsk?.(url)
      kept = (saved !== undefined ? Promise.resolve(parse(saved)) : fetchOne(url)).then(value => {
        onEnd?.(url, value !== undefined)
        return value
      })
      asked.set(url, kept)
    }
    return kept
  }
  return {
    read,
    /** Read every URL of *urls*; resolves when all have answered. */
    all: (urls: readonly string[]) => Promise.all(urls.map(url => read(url))).then(() => undefined),
    /** The URLs given up: timed out or failed on the network. */
    missed: () => [...missed],
  }
}
export type Pool = ReturnType<typeof createPool>

/** The session window as the tab reads need it. */
export interface TabSource {
  ctx: PanelContext
  /** The drawer's entry id (what /api/board/agent reads take). */
  entry: string
}

/** The part of the agent detail each prefetched tab shows (DrawerView's DETAIL_PART), and the lists it reads on. */
const PARTS: Record<string, { part: string; lists?: PagedList[] }> = {
  tools: { part: 'tools', lists: ['tool_calls'] },
  errors: { part: 'errors', lists: ['errors'] },
  changes: { part: 'changes', lists: ['files', 'tests'] },
  artifacts: { part: 'record', lists: ['artifacts'] },
  commits: { part: 'record' },
  instructions: { part: 'record' },
  otel: { part: 'otel' },
  turns: { part: 'turns' },
}

/**
 * The tabs whose every read is named here: they are read without being opened. The others (their reads depend on what
 * they render: evidence, events, processes, the KQL screen) are opened in turn after these.
 */
export const PREFETCHED: ReadonlySet<string> = new Set([...Object.keys(PARTS), 'flow', 'timeline'])

const agentRead = (source: TabSource, values: Parameters<typeof path>[2] = {}) =>
  path(source.ctx, '/api/board/agent', { id: source.entry, ...values })
const flowRead = (source: TabSource, values: Parameters<typeof path>[2] = {}) =>
  path(source.ctx, '/api/board/agent/flow', { id: source.entry, ...values })

/** A list of the detail read to its end, as listPages reads it while a copy is saved: MAX_LIST_PAGE rows a read. */
async function readList(source: TabSource, read: Read, name: PagedList, cursor: string | null | undefined) {
  let after = cursor
  while (after != null) {
    const page = await read(agentRead(source, { list: name, after, limit: MAX_LIST_PAGE })) as ListPage<unknown> | undefined
    after = page?.next
  }
}

/** The older turns, as the Turns tab reads them while a copy is saved: page after page before the oldest listed. */
async function readTurns(source: TabSource, read: Read, first: DetailAgent | undefined) {
  const turns = (first?.turns ?? []) as { ts: number }[]
  const whole = first?.totals?.turns ?? (first?.agent as { msgs?: { user?: number | null } } | undefined)?.msgs?.user ?? undefined
  let listed = turns.length
  if (whole == null || listed >= whole) return
  let before = turns.at(-1)?.ts
  while (before != null) {
    const page = ((await read(agentRead(source, { part: 'turns', before })) as DetailAgent | undefined)?.turns ?? []) as { ts: number }[]
    listed += page.length
    before = page.length && listed < whole ? page.at(-1)?.ts : undefined
  }
}

const windowStart = (data: DetailAgentFlow) => data.summary?.offset ?? data.summary?.omitted_events ?? 0

/** The flow's head and every older window, as flowPages' Load all reads them while a copy is saved: the first older
 * read asks the server to read the whole session, then FLOW_CHUNK events a read down to its first event; then the head
 * once more, as Load all's refresh reads it: its newest events get the numbers the server gives only once it has read
 * the session from its start, and the copy keeps that newest head. */
export async function readFlow(source: TabSource, read: Read) {
  const headPath = flowRead(source, { limit: FLOW_PAGE })
  const head = await read(headPath) as DetailAgentFlow | undefined
  if (!head?.summary) return
  const epoch = head.summary.flow_epoch ?? ''
  let from = windowStart(head)
  let first = head.summary.first_offset ?? 0
  let more = from > first || !!head.summary.older_events
  if (!more) return
  let all = true
  while (more) {
    const offset = from - FLOW_CHUNK
    const data = await read(flowRead(source, { offset, limit: FLOW_CHUNK, load: all ? 'all' : undefined })) as DetailAgentFlow | undefined
    all = false
    if (!data?.summary || (data.summary.flow_epoch ?? '') !== epoch) return
    const start = windowStart(data)
    first = data.summary.first_offset ?? 0
    more = start > first || !!data.summary.older_events
    if (start >= from) break
    from = start
  }
  await read(headPath, true)
}

/** Read what tab *id* shows, to its end, without opening it. */
export async function readTab(source: TabSource, id: string, read: Read) {
  if (id === 'flow' || id === 'timeline') {
    // Flow also reads the session's memory changes and its record (the map's commits).
    await Promise.all([readFlow(source, read), ...id === 'flow' ? [read(agentRead(source, { part: 'memory' })),
      read(agentRead(source, { part: 'record' }))] : []])
    return
  }
  const known = PARTS[id]
  if (!known) return
  const first = await read(agentRead(source, { part: known.part })) as DetailAgent | undefined
  const cursors = (first?.pages ?? {}) as Partial<Record<PagedList, string | null>>
  await Promise.all([
    ...(known.lists ?? []).map(name => readList(source, read, name, cursors[name])),
    ...id === 'turns' ? [readTurns(source, read, first), read(agentRead(source, { part: 'memory' }))] : [],
  ])
}
