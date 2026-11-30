// @vitest-environment jsdom
// A session drawer's tab that is opened again shows what it showed at once, marked in a line kept free for
// the mark, while it is read again; on this node a tab that changes the stream's watch shows its last streamed
// answer until the new snapshot has it; a session that changed on the live stream drops what was kept for it.
import { createMemo, createRoot, createSignal, flush, untrack } from 'solid-js'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { parseFilters } from '../../src/data/filters'
import { createLiveClient } from '../../src/data/live'
import { selectAgentWatch, watchedDetail } from '../../src/drawer/liveAgent'
import { Resource } from '../../src/drawer/shared'
import type { DetailState, PanelContext } from '../../src/panels/types'
import { panelData } from '../../src/panels/data'
import { frameClock } from '../data/harness'
import { liveBootstrap, liveEntity, liveEnvelope } from '../fixtures/live.fixture'
import { installDom, mount } from './dom'

beforeEach(() => installDom())
afterEach(() => vi.unstubAllGlobals())

it('KEEP-20 · a kept answer shows at once with its content where it was, the mark in its own line', () => {
  const [state, setState] = createSignal<DetailState<{ rows: number }>>({ status: 'refreshing', data: { rows: 3 }, error: null })
  const read = untrack(() => Object.assign(state, { retry() {} }))
  const { host, dispose } = mount(() => <Resource read={read}>{data => <p data-content>{data().rows} rows</p>}</Resource>)
  try {
    const content = host.querySelector('[data-content]')
    const line = content?.previousElementSibling
    expect(content?.textContent).toBe('3 rows')
    expect(host.textContent).not.toContain('Loading')
    expect(line?.getAttribute('aria-hidden')).toBeNull()
    expect(line?.textContent).toContain('Showing the last available data')
    setState({ status: 'ready', data: { rows: 4 }, error: null })
    flush()
    // The same element in the same place; the line stays, empty to the eye.
    expect(host.querySelector('[data-content]')).toBe(content)
    expect(content?.textContent).toBe('4 rows')
    expect(content?.previousElementSibling).toBe(line)
    expect(line?.getAttribute('aria-hidden')).toBe('true')
  } finally { dispose() }
})

it('KEEP-21 · a streamed view opened again shows its last answer until the new snapshot has it', () => {
  type Entity = { id: string; data: { agent_id: string; view: string; status: number; value: { steps: number } } }
  const [entities, setEntities] = createSignal<Entity[]>([{ id: 'flow:a', data: { agent_id: 'a', view: 'flow', status: 200, value: { steps: 1 } } }])
  const client = {
    status: { connected: true, error: null },
    store: { meta: { capabilities: { topics: { 'history.agent': {} } } },
      topic: (name: string) => name === 'history.agent' ? new Map(entities().map(entity => [entity.id, entity])) : undefined },
    resync() {},
  }
  const ctx = { scope: () => 'local', client, detail: () => Object.assign(() => undefined, { retry() {} }) } as unknown as PanelContext
  const open = () => createRoot(dispose => ({ read: watchedDetail(ctx, 'flow', () => 'a', () => '/api/board/agent/flow?id=a', () => true), dispose }))
  selectAgentWatch(client as unknown as PanelContext['client'], 'a', 'flow')
  const first = open()
  expect(first.read()).toMatchObject({ status: 'ready', data: { steps: 1 } })
  first.dispose()
  // Another tab changed the watch: the new snapshot no longer holds the Flow view.
  setEntities([])
  flush()
  const back = open()
  expect(back.read()).toMatchObject({ status: 'refreshing', data: { steps: 1 } })
  setEntities([{ id: 'flow:a', data: { agent_id: 'a', view: 'flow', status: 200, value: { steps: 2 } } }])
  flush()
  expect(back.read()).toMatchObject({ status: 'ready', data: { steps: 2 } })
  back.dispose()
  // The drawer closed: nothing is kept.
  selectAgentWatch(client as unknown as PanelContext['client'])
  setEntities([])
  flush()
  const later = open()
  expect(later.read()).toMatchObject({ status: 'loading', data: undefined })
  later.dispose()
})

it('KEEP-22 · a tab\'s kept answer is dropped when the stream says its session did something, not on its CPU', async () => {
  vi.stubGlobal('location', { origin: 'http://dashboard.test' })
  const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({ rows: [] }))
  vi.stubGlobal('fetch', fetch)
  const clock = frameClock()
  const client = createLiveClient({ frames: clock.frames })
  const agent = (revision: number, last: number, cpu: number) =>
    liveEntity('runtime.agent', 'proc-1', { id: 'proc-1', session_id: 's-1', last_native_at: last, status: 'running', cpu_percent: cpu }, revision)
  client.store.receive('bootstrap', liveBootstrap([agent(1, 100, 1)]))
  clock.tick()
  const [open, setOpen] = createSignal(true)
  const root = createRoot(dispose => {
    const context = {
      client, scope: () => 'local' as const, nodeId: () => null, filters: () => parseFilters(''), tools: () => null,
      paused: () => false, startedAt: 1_800_000_000, revision: () => 0, navigate() {}, jump() {}, select() {}, openAgent() {},
      openDetail() {}, stopped: () => false, stopAgent() {}, runCommand() {}, copy() {}, refresh() {},
    }
    const data = panelData(context, () => 'board')
    const path = createMemo(() => open() ? '/api/board/session/records?session_id=s-1&part=events' : undefined)
    return { read: untrack(() => data.detail(path)), dispose }
  })
  try {
    flush()
    await vi.waitFor(() => expect(root.read()?.status).toBe('ready'))
    const leave = () => { setOpen(false); flush() }
    const back = () => { setOpen(true); flush(); return root.read() }
    leave()
    // Only its CPU changed: the kept answer shows at once while it is read again.
    client.store.receive('change', liveEnvelope(2, { upserts: [agent(2, 100, 50)] }))
    clock.tick()
    expect(back()).toMatchObject({ status: 'refreshing', data: { rows: [] } })
    await vi.waitFor(() => expect(root.read()?.status).toBe('ready'))
    leave()
    // The session did something: what was kept for it is outdated, and goes.
    client.store.receive('change', liveEnvelope(3, { upserts: [agent(3, 200, 50)] }))
    clock.tick()
    expect(back()).toMatchObject({ status: 'loading', data: undefined })
  } finally { root.dispose() }
})
