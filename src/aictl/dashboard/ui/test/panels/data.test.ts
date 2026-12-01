import { createRoot, flush } from 'solid-js'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { parseFilters } from '../../src/data/filters'
import { createLiveClient } from '../../src/data/live'
import { panelData } from '../../src/panels/data'
import type { NodeScope } from '../../src/panels/types'

// Exercise the client effects in Node without mounting a DOM.
vi.mock('solid-js', () => vi.importActual('../../node_modules/solid-js/dist/solid.js'))

beforeEach(() => vi.stubGlobal('location', { origin: 'http://dashboard.test' }))
afterEach(() => vi.unstubAllGlobals())

function board(scope: NodeScope, returnedNode = 'node-a') {
  const fetch = vi.fn<typeof globalThis.fetch>(async path => {
    const url = new URL(String(path), location.origin)
    const node_scope = scope === 'node' ? { kind: 'node', node_id: returnedNode } : { kind: scope }
    // A node or fleet board answers in sections; this node's whole-range charts are one read.
    const tokens = [url.searchParams.get('view') === 'charts' || url.searchParams.get('since') === '3600' ? 100 : 10]
    if (url.pathname === '/api/history/board/section') {
      return Response.json({ node_scope, section: url.searchParams.get('section'), generated_at: 1, fields: { series: { tokens } } })
    }
    return Response.json({ node_scope, series: { tokens } })
  })
  vi.stubGlobal('fetch', fetch)
  const filters = parseFilters('?range=1h&sel=6600-6900&project=repo&model=m&status=ended&q=find')
  const result = createRoot(dispose => {
    const data = panelData({
      client: createLiveClient(),
      scope: () => scope, nodeId: () => scope === 'node' ? 'node-a' : null,
      filters: () => filters, tools: () => ['copilot'], startedAt: 7200,
      paused: () => false, revision: () => 0,
      navigate() {}, jump() {}, select() {}, openAgent() {}, openDetail() {},
      stopped: () => false, stopAgent() {}, runCommand() {}, copy() {}, refresh() {},
    }, () => 'board')
    // A panel on screen that shows the tokens of the selected interval and of the whole range.
    data.need([{ field: 'series', path: 'tokens' }, { field: 'series', path: 'tokens', wholeRange: true }])
    return { data, dispose }
  })
  flush()
  const requests = () => fetch.mock.calls.map(([url]) => new URL(String(url), location.origin))
    .map(url => [url.pathname, Object.fromEntries([...url.searchParams].map(([key, value]) =>
      [key, key === 'viewer' ? value.replace(/^\w+-/, '') : value]))])
  return { ...result, requests }
}

it.each<NodeScope>(['local', 'node', 'fleet'])('reads only the required %s windows', async scope => {
  const { data, dispose, requests } = board(scope)
  try {
    const params = {
      tool: 'copilot', project: 'repo', model: 'm', status: 'ended', q: 'find',
      ...(scope === 'local' ? {} : { scope }),
      ...(scope === 'node' ? { node_id: 'node-a' } : {}),
    }
    const section = '/api/history/board/section'
    expect(requests()).toEqual(scope === 'local'
      ? [['/api/history/board', { ...params, since: '3600', until: '7200', buckets: '12', view: 'charts' }]]
      : [[section, { ...params, since: '6600', until: '6900', section: 'usage', viewer: 'shown' }],
        [section, { ...params, since: '3600', until: '7200', buckets: '12', section: 'usage', viewer: 'whole' }]])
    await vi.waitFor(() => {
      expect(data.read({ field: 'series', path: 'tokens', wholeRange: true })).toMatchObject({
        state: 'ready', value: [100],
      })
      if (scope !== 'local') {
        expect(data.read({ field: 'series', path: 'tokens' })).toMatchObject({ state: 'ready', value: [10] })
      }
    })
  } finally { dispose() }
})

it.each<NodeScope>(['local', 'fleet'])('gives each datapoint its unit and description from the build, with no catalog read (%s)', scope => {
  // A store that had lost catalog rows once left the fleet board's cost, shares and latencies without units.
  const { data, dispose, requests } = board(scope)
  try {
    expect(['board.kpi.cost_usd', 'board.kpi.cached_share', 'board.latency.reply', 'overview.mem_mb']
      .map(key => data.metadata(key))).toMatchObject([
      { unit: 'usd', aggregate: 'sum' }, { unit: 'ratio', aggregate: 'mean' },
      { unit: 'seconds', aggregate: 'mean' }, { unit: 'bytes', aggregate: 'mean' }])
    // The hovers' description is the catalog's explanation.
    expect(data.metadata('board.kpi.cost_usd')?.description).toMatch(/\w{4}/)
    expect(data.metadata('not.a.datapoint')).toBeUndefined()
    expect(requests().map(([path]) => path)).not.toContain('/api/datapoints')
  } finally { dispose() }
})

it('does not present a response for a different node', async () => {
  const { data, dispose } = board('node', 'node-b')
  try {
    await vi.waitFor(() => {
      expect(data.read({ field: 'series', path: 'tokens' })).toEqual({
        state: 'error', message: expect.stringContaining('did not confirm the requested node scope'),
      })
    })
  } finally { dispose() }
})
