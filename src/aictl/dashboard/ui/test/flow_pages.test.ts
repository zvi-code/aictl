// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import { createEffect, createMemo, createRoot, createSignal, flush } from 'solid-js'
import type { DetailAgentFlow, FlowEvent } from '../src/data/contract.gen'

/** A server flow of 30 events at positions -20..9: the first read started at the event at position 0. */
const all: FlowEvent[] = Array.from({ length: 30 }, (_, i) => ({ ts: 1000 + i, type: 'tool_use', to: `t${i}`, source: 'store' }) as FlowEvent)
const position = (i: number) => i - 20
let read = -5 // the oldest position the server has read
const reads: number[] = []
const wholeReads: number[] = []

function window(offset: number, limit: number, epoch = 'e1', whole = false): DetailAgentFlow {
  // The server reads older segments (five events each) until the window's start is read; asked for all, it reads all.
  while (read > offset && read > -20) read -= 5
  if (whole) read = -20
  const start = Math.max(offset, read)
  const events = all.filter((_, i) => position(i) >= start && position(i) < offset + limit)
  // Its totals count what it has read: the head's summary knows less of the session than a later window's.
  return { turns: events, summary: { offset: start, first_offset: read, matched_events: 10, older_events: read > -20,
    complete: read <= -20, flow_epoch: epoch, total_steps: 10 - read, step_numbers: read <= -20,
    session_requests: 30 } } as unknown as DetailAgentFlow
}

vi.mock('../src/panels/data', () => ({
  json: async (url: string) => {
    const params = new URL(url, 'http://x').searchParams
    const offset = Number(params.get('offset')), limit = Number(params.get('limit'))
    reads.push(offset)
    if (params.get('load') === 'all') wholeReads.push(offset)
    return window(offset, limit, 'e1', params.get('load') === 'all')
  },
}))

describe('FLOW-PAGES · a flow read newest first', () => {
  it('reads older windows at negative positions until the server has no older events', async () => {
    const { flowPages } = await import('../src/drawer/flowPages')
    const { pages, dispose } = createRoot(dispose => {
      const [head] = createSignal<DetailAgentFlow | undefined>(window(5, 5))
      return { pages: flowPages(createMemo(() => head()), () => 'k', (offset, limit) => `/flow?offset=${offset}&limit=${limit}`), dispose }
    })
    flush()
    expect(pages.oldest()).toBe(5)
    expect(pages.more()).toBe(true)
    expect(pages.complete()).toBe(false)
    await pages.loadOlder(-Infinity)
    flush()
    expect(pages.oldest()).toBe(-20)
    expect(pages.more()).toBe(false)
    expect(pages.complete()).toBe(true)
    expect(pages.events().map(event => event.ts)).toEqual(all.map(event => event.ts))
    expect(reads.every(offset => offset < 5)).toBe(true)
    dispose()
  })

  it('drops older windows when the server starts the flow again', async () => {
    const { flowPages } = await import('../src/drawer/flowPages')
    read = -5
    const { pages, setHead, dispose } = createRoot(dispose => {
      const [head, setHead] = createSignal<DetailAgentFlow | undefined>(window(5, 5))
      return { pages: flowPages(createMemo(() => head()), () => 'k', (offset, limit) => `/flow?offset=${offset}&limit=${limit}`), setHead, dispose }
    })
    flush()
    await pages.loadOlder()
    flush()
    expect(pages.oldest()).toBeLessThan(5)
    setHead(window(5, 5, 'e2'))
    flush()
    expect(pages.oldest()).toBe(5)
    dispose()
  })

  it('says so when a requested window comes from another read of the flow, and reads nothing more until a retry', async () => {
    const { flowPages } = await import('../src/drawer/flowPages')
    read = -5
    reads.length = 0
    const { pages, dispose } = createRoot(dispose => {
      // The newest window is of epoch e2, the older windows the server answers are of e1.
      const [head] = createSignal<DetailAgentFlow | undefined>(window(5, 5, 'e2'))
      return { pages: flowPages(createMemo(() => head()), () => 'k', (offset, limit) => `/flow?offset=${offset}&limit=${limit}`), dispose }
    })
    flush()
    expect(pages.dropped()).toBe(false)
    await pages.loadOlder()
    flush()
    expect(pages.dropped()).toBe(true)
    expect(pages.oldest()).toBe(5)
    const asked = reads.length
    await pages.loadOlder()
    await pages.loadOlder(-Infinity)
    expect(reads.length).toBe(asked)
    pages.retry()
    flush()
    expect(pages.dropped()).toBe(false)
    await pages.loadOlder()
    expect(reads.length).toBe(asked + 1)
    dispose()
  })

  it('loads all with one whole read, shows how far it is, and reads the head again at the end', async () => {
    // Load all asked window by window, and the server read one more segment for each: minutes for a long session.
    const { flowPages } = await import('../src/drawer/flowPages')
    read = -5
    reads.length = 0
    wholeReads.length = 0
    let refreshed = 0
    const { pages, dispose } = createRoot(dispose => {
      const [head] = createSignal<DetailAgentFlow | undefined>(window(5, 5))
      return { pages: flowPages(createMemo(() => head()), () => 'k',
        (offset, limit, whole) => `/flow?offset=${offset}&limit=${limit}${whole ? '&load=all' : ''}`, () => refreshed++), dispose }
    })
    flush()
    expect(pages.progress()).toBeUndefined()
    expect(pages.loadedAll()).toBe(false)
    const loading = pages.loadAll()
    flush()
    expect(pages.progress()).toEqual({ loaded: 5 })  // the server is reading: how many there are is not known yet
    await loading
    flush()
    expect(wholeReads).toEqual([reads[0]])  // only the first window asks for the whole session
    expect(pages.oldest()).toBe(-20)
    expect(pages.more()).toBe(false)
    expect(pages.events()).toHaveLength(all.length)
    expect(pages.progress()).toBeUndefined()
    expect(refreshed).toBe(1)
    // The head read again after Load all is current: Flow shows no "last available data" mark during it.
    expect(pages.loadedAll()).toBe(true)
    dispose()
  })

  it('reads the whole flow without a click in the off-screen reader of a copy being saved', async () => {
    // An offline copy holds every window: Flow in the file shows the whole session, not its newest 500 events.
    const { flowPages } = await import('../src/drawer/flowPages')
    const { ReadAll } = await import('../src/offline/mode')
    read = -5
    wholeReads.length = 0
    const { pages, dispose } = createRoot(dispose => {
      const [head] = createSignal<DetailAgentFlow | undefined>(window(5, 5))
      const made: { pages?: ReturnType<typeof flowPages> } = {}
      // A Solid 2 provider returns its children as a lazy memo: observed as the app's JSX observes it, its children run
      // under the provider's context and their effects run.
      const out = ReadAll({ value: true, get children() {
        made.pages = flowPages(createMemo(() => head()), () => 'k',
          (offset, limit, whole) => `/flow?offset=${offset}&limit=${limit}${whole ? '&load=all' : ''}`)
        return null
      } }) as unknown as () => unknown
      createEffect(() => out(), () => {})
      return { pages: made.pages!, dispose }
    })
    flush()
    await vi.waitFor(() => { flush(); expect(pages.more()).toBe(false) })
    expect(pages.events().map(event => event.ts)).toEqual(all.map(event => event.ts))
    expect(wholeReads).toHaveLength(1)
    dispose()
  })

  it('takes the totals from the newest summary, so the loaded count never passes the total', async () => {
    // "Loaded 970 of 103 steps": the line kept the head's total, counted when the server had read only its newest
    // segment, while the older windows loaded after it held hundreds more steps.
    const { flowPages } = await import('../src/drawer/flowPages')
    const { loadedLine } = await import('../src/drawer/flowModel')
    read = -5
    const { pages, dispose } = createRoot(dispose => {
      const [head] = createSignal<DetailAgentFlow | undefined>(window(5, 5))
      return { pages: flowPages(createMemo(() => head()), () => 'k', (offset, limit) => `/flow?offset=${offset}&limit=${limit}`), dispose }
    })
    flush()
    expect(pages.summary()?.total_steps).toBe(15)
    expect(loadedLine({ steps: 5, requests: 3 }, pages.summary(), false)).toBe('Loaded 5 steps · 3 of 30 requests')
    await pages.loadOlder(-Infinity)
    flush()
    expect(pages.summary()?.total_steps).toBe(30)
    expect(loadedLine({ steps: 30, requests: 30 }, pages.summary(), false)).toBe('Loaded 30 of 30 steps')
    expect(loadedLine({ steps: 31, requests: 31 }, pages.summary(), false)).toBe('Loaded 30 of 30 steps')
    expect(loadedLine({ steps: 4, requests: 2 }, pages.summary(), true)).toBe('Loaded 4 matching steps')
    dispose()
  })
})
