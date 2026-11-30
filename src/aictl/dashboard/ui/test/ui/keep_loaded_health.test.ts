// Health reads windows that follow the clock in steps. Coming back to Health after a step shows the earlier
// window of the same request while the new one is read the first time; any other read starts from nothing.
import { createRoot, createSignal, flush } from 'solid-js'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { parseFilters } from '../../src/data/filters'
import { createLiveClient } from '../../src/data/live'
import { panelData } from '../../src/panels/data'

vi.mock('solid-js', () => vi.importActual('../../node_modules/solid-js/dist/solid.js'))

beforeEach(() => vi.stubGlobal('location', { origin: 'http://dashboard.test' }))
afterEach(() => vi.unstubAllGlobals())

it('KEEP-30 · a moved window shows the earlier window while it is read, only where the read says its window moves', async () => {
  const answers: ((response: Response) => void)[] = []
  vi.stubGlobal('fetch', vi.fn<typeof globalThis.fetch>(async path => {
    const url = new URL(String(path), location.origin)
    if (url.searchParams.get('until') === '1000') return Response.json({ view: 'series', until: 1000 })
    return new Promise<Response>(resolve => answers.push(resolve))
  }))
  const [until, setUntil] = createSignal<number | undefined>(1000)
  const root = createRoot(dispose => {
    const context = {
      client: createLiveClient(), scope: () => 'fleet' as const, nodeId: () => null, filters: () => parseFilters(''),
      tools: () => null, paused: () => false, startedAt: 1_800_000_000, revision: () => 0, navigate() {}, jump() {},
      select() {}, openAgent() {}, openDetail() {}, stopped: () => false, stopAgent() {}, runCommand() {}, copy() {}, refresh() {},
    }
    const data = panelData(context, () => 'health')
    const path = (view: string) => () => {
      const end = until()
      return end === undefined ? undefined : `/api/board/nodes?view=${view}&scope=fleet&since=${end - 600}&until=${end}`
    }
    return {
      moving: data.detail(path('series'), undefined, { movingWindow: true }),
      fixed: data.detail(path('flows')),
      dispose,
    }
  })
  try {
    flush()
    await vi.waitFor(() => expect(root.moving()?.status).toBe('ready'))
    await vi.waitFor(() => expect(root.fixed()?.status).toBe('ready'))
    // Health is left, and opened again one step later.
    setUntil(undefined)
    flush()
    setUntil(1360)
    flush()
    expect(root.moving()).toMatchObject({ status: 'refreshing', data: { view: 'series', until: 1000 } })
    expect(root.fixed()).toMatchObject({ status: 'loading', data: undefined })
    answers.forEach(answer => answer(Response.json({ view: 'series', until: 1360 })))
    await vi.waitFor(() => expect(root.moving()).toMatchObject({ status: 'ready', data: { until: 1360 } }))
  } finally { root.dispose() }
})
