// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest'
import type { FlowEvent } from '../../src/data/contract.gen'
import { eventIdentity, mergeSplitPrompts } from '../../src/drawer/flowModel'
import { errorPath, promptPath } from '../../src/drawer/OtherDetail'
import type { Answers } from '../../src/offline/bundle'
import { walk, type ExportTarget } from '../../src/offline/exporter'
import { createRecorder } from '../../src/offline/recorder'
import { offlineFetch } from '../../src/offline/shim'
import { createPool, PREFETCHED } from '../../src/offline/tabReads'
import { answerKey } from '../../src/offline/urlKey'
import { harness } from './drawer_harness'
import { installDom, layoutHeaders } from './dom'

beforeEach(() => { installDom(); layoutHeaders() })

const tick = (ms = 5) => new Promise(done => setTimeout(done, ms))

/** A server that answers *route* by its pathname and query, a few milliseconds a read, counting the reads in flight. */
function server(answer: (path: string, query: URLSearchParams) => unknown) {
  let inflight = 0
  let most = 0
  const asked: string[] = []
  const fetcher = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input), 'http://node.invalid')
    asked.push(url.pathname + url.search)
    // An older server: no bundle route, so the page reads the tabs itself.
    if (url.pathname === '/api/board/agent/bundle') return new Response(JSON.stringify({ error: 'No such route' }), { status: 404 })
    inflight++
    most = Math.max(most, inflight)
    try {
      await tick()
      const body = answer(url.pathname, url.searchParams)
      return new Response(JSON.stringify(body === undefined ? {} : body), { status: 200, headers: { 'Content-Type': 'application/json' } })
    } finally {
      inflight--
    }
  }) as typeof fetch
  return { fetch: fetcher, asked, most: () => most }
}

describe('OFFLINE · reading the tabs without opening them', () => {
  it('reads at most the pool size at once, each address once', async () => {
    const host = server(() => ({}))
    const pool = createPool(6, new AbortController().signal, url => host.fetch(url))
    const urls = Array.from({ length: 20 }, (_, index) => `/api/board/agent?id=a&part=p${index}`)
    await Promise.all([pool.all(urls), pool.all(urls.slice(0, 5))])
    expect(host.asked.length).toBe(20)
    expect(host.most()).toBe(6)
  })

  it('reads every prefetched tab to its end at once, opens none of them, and saves the failures and prompts they open', async () => {
    const flowEvents = [
      { ts: 10, type: 'user_message', step_key: 'p-10', message: 'first' },
      { ts: 11, type: 'api_call', step_key: 'c-11', cost_usd: 1 },
      { ts: 20, type: 'user_message', step_key: 'p-20', message: 'second' },
      { ts: 21, type: 'api_call', step_key: 'c-21', cost_usd: 2 },
    ]
    const host = server((path, query) => {
      if (path === '/api/board/agent/flow') {
        if (query.get('category') === 'skills') return { turns: [], summary: { offset: 0 } }
        if (query.has('offset')) return { session_id: 'sess-1', turns: flowEvents, summary: { offset: 0, first_offset: 0, older_events: false, flow_epoch: 'e' } }
        return { session_id: 'sess-1', turns: flowEvents.slice(2), summary: { offset: 2, first_offset: 0, older_events: true, flow_epoch: 'e' } }
      }
      if (path !== '/api/board/agent') return {}
      const list = query.get('list'), part = query.get('part')
      // The context pane's read: this session loaded nothing (an empty answer is not a detail).
      if (part === 'loaded') return null
      if (list === 'tool_calls') return { rows: [{ ts: 1 }], next: query.get('after') === 't1' ? 't2' : null }
      if (list === 'errors') return { rows: [{ ts: 2, key: 'api:overloaded', detail: '' }], next: null }
      if (part === 'tools') return { tool_calls: [{ ts: 3 }], pages: { tool_calls: 't1' } }
      if (part === 'errors') return { errors: [{ ts: 4, key: 'tool:Bash:exit #', detail: 'exit 1' }], pages: { errors: 'e1' } }
      if (part === 'turns') return query.has('before') ? { turns: [{ ts: 10 }] } : { turns: [{ ts: 30 }, { ts: 20 }], totals: { turns: 3 } }
      return {}
    })
    const recorder = createRecorder(host.fetch)
    const controller = new AbortController()
    const { shell } = harness({})
    const tabs = [['flow', 'Flow'], ['timeline', 'Timeline'], ['tools', 'Tool calls'], ['errors', 'Failures and loops'], ['turns', 'Turns']]
      .map(([id, label]) => ({ id, label }))
    expect(tabs.every(tab => PREFETCHED.has(tab.id))).toBe(true)
    const at: ExportTarget = { session: 'sess-1', sessionId: 'sess-1', title: 'A session', node: null, scope: 'local', startedAt: 0,
      tabs, tab: 'flow', ctx: shell.ctx, layers: ['timeline', 'tools', 'errors', 'turns'] }
    const walked = await walk(at, recorder, controller.signal, Date.now())

    // No tab was opened: each was read through the pool, several reads at once and never more than six.
    expect(host.most()).toBeGreaterThan(1)
    expect(host.most()).toBeLessThanOrEqual(6)
    expect(walked?.tabs.every(tab => tab.complete)).toBe(true)
    const saved = new Set(Object.keys(recorder.answers))
    for (const url of [
      '/api/board/agent?id=sess-1&list=tool_calls&after=t1&limit=10000',
      '/api/board/agent?id=sess-1&list=tool_calls&after=t2&limit=10000',
      '/api/board/agent?id=sess-1&list=errors&after=e1&limit=10000',
      '/api/board/agent?id=sess-1&part=turns&before=20',
      '/api/board/agent?id=sess-1&part=memory',
      '/api/board/agent/flow?id=sess-1&offset=-9998&limit=10000&load=all',
    ]) expect(saved).toContain(answerKey(url))
    // Failure and prompt drawers are built in the copy from the saved rows (derive.ts), never read one by one: a read
    // per drawer grows with the session (a 22k-row session stuck at 1,192 such reads).
    for (const url of [
      errorPath(shell.ctx, 'tool:Bash:exit #'), errorPath(shell.ctx, 'api:overloaded'),
      promptPath(shell.ctx, 10, 'sess-1'), promptPath(shell.ctx, 20, 'sess-1'), promptPath(shell.ctx, 30, 'sess-1'),
    ]) expect(host.asked).not.toContain(url)
    // The flow's head is read again after its older windows, as Load all's refresh reads it.
    expect(host.asked.filter(url => url === '/api/board/agent/flow?id=sess-1&limit=500').length).toBeGreaterThanOrEqual(2)
  })
})

describe('OFFLINE · the copy loads the same Flow steps as the live page', () => {
  const json = (value: unknown) => ({ status: 200, type: 'application/json', body: JSON.stringify(value) })
  const step = (position: number, type: string, extra: Record<string, unknown> = {}) =>
    ({ ts: 100 + position, type, agent_id: '', step_key: `k-${position}`, ...extra }) as unknown as FlowEvent
  // A prompt the server gives twice (its metrics without text, and its text), then model calls with their cost.
  const events = [
    step(0, 'user_message', { step_key: 'prompt', ts: 100, source: 'otel', redacted: true, tokens: 50 }),
    step(1, 'user_message', { step_key: 'prompt', ts: 100, source: 'transcript', message: 'do it' }),
    step(2, 'api_call', { cost_usd: 1.5 }),
    step(3, 'tool_use', { to: 'Bash', params: 'ls' }),
    step(4, 'api_call', { cost_usd: 2.25 }),
    step(5, 'api_response', { response_preview: 'done' }),
  ]
  const summary = (offset: number, epoch: string) => ({ offset, first_offset: 0, older_events: offset > 0, flow_epoch: epoch, matched_events: 6 })
  const HEAD = '/api/board/agent/flow?id=sess-1&limit=500'
  const OLDER = '/api/board/agent/flow?id=sess-1&offset=-9997&limit=10000&load=all'
  // The live page: the head (positions 3-5), then Load all's window, which repeats the head's rows (the server's
  // window runs to the newest event), all of one flow_epoch.
  const head = { session_id: 'sess-1', capture_mode: 'full', turns: events.slice(3), summary: summary(3, 'e2') }
  const older = { ...head, turns: events, summary: summary(0, 'e2') }
  const merged = (below: readonly FlowEvent[], top: readonly FlowEvent[]) => {
    const map = new Map<string, FlowEvent>()
    for (const event of [...below, ...top]) map.set(eventIdentity(event), event)
    return [...map.values()]
  }
  const cost = (list: readonly FlowEvent[]) => list.reduce((sum, event) => sum + Number((event as { cost_usd?: number }).cost_usd ?? 0), 0)

  it('places windows by position within the head\'s epoch, never a window saved under another epoch', async () => {
    const live = merged(older.turns, head.turns)
    // The copy saved the older window's address under an earlier epoch (another read of the flow, its positions
    // counted from another start, its model call under another step key), and the window of the head's epoch under
    // another address (another tab's read).
    const answers: Answers = {
      [answerKey(HEAD)]: json(head),
      [answerKey(OLDER)]: json({ ...head, turns: [...events.slice(0, 4), step(4, 'api_call', { step_key: 'stale', cost_usd: 2.25 })],
        summary: summary(0, 'e1') }),
      [answerKey('/api/board/agent/flow?id=sess-1&offset=0&limit=10000')]: json(older),
    }
    const read = offlineFetch(answers)
    const copyHead = await (await read(HEAD)).json()
    const copyOlder = await (await read(OLDER)).json()
    expect(copyOlder.summary).toMatchObject({ offset: 0, first_offset: 0, older_events: false, flow_epoch: 'e2' })
    const copy = merged(copyOlder.turns, copyHead.turns)
    expect(copy.map(eventIdentity)).toEqual(live.map(eventIdentity))
    expect(mergeSplitPrompts(copy)).toHaveLength(mergeSplitPrompts(live).length)
    expect(mergeSplitPrompts(copy).filter(event => event.type === 'user_message')).toHaveLength(1)
    expect(cost(copy)).toBe(cost(live))
  })

  it('gives a window the server did not save by position: the events before the head, each once', async () => {
    const answers: Answers = { [answerKey(HEAD)]: json(head), [answerKey('/api/board/agent/flow?id=sess-1&offset=0&limit=10000')]: json(older) }
    const window = await (await offlineFetch(answers)('/api/board/agent/flow?id=sess-1&offset=1&limit=2')).json()
    expect(window.turns.map((event: FlowEvent) => event.step_key)).toEqual(['prompt', 'k-2'])
    expect(window.summary).toMatchObject({ offset: 1, first_offset: 0 })
    const probe = await (await offlineFetch(answers)('/api/board/agent/flow?id=sess-1&at=104&limit=1')).json()
    expect(probe.summary.at_offset).toBe(4)
  })
})
