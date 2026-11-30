// @vitest-environment jsdom
// An Insights view that was left and is opened again shows its answer at once, as it was, while it is read
// again once in the background; a refresh or a new selection drops the answer kept for a view not open.
import { createRoot, createSignal, flush } from 'solid-js'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { parseFilters } from '../../src/data/filters'
import { createLiveClient } from '../../src/data/live'
import { IDLE_KEYS } from '../../src/data/resource'
import { panelData } from '../../src/panels/data'
import type { PanelContext } from '../../src/panels/types'
import Insights from '../../src/shell/Insights'
import { installDom, mount } from './dom'

const base = {
  view: 'insights.x', range: { since: 1_700_000_000, until: 1_700_086_400 },
  data_range: { first_ts: 1_700_000_100, last_ts: 1_700_080_000 }, computed_at: 1_700_086_000,
  query: { view: 'insights.x', kql: 'requests | take 1', kusto_url: 'https://c.kusto.windows.net/db' },
}
const subagents = {
  ...base, card: 'subagents',
  tools: [{ tool: 'tool-a', main: { requests: 100, priced: 100, cost_usd: 37 }, subagents: { requests: 300, priced: 300, cost_usd: 63, agents: 4 }, subagent_share: 0.63 }],
  summary: { main_cost_usd: 37, subagent_cost_usd: 63, subagent_share: 0.63, subagents: 4, subagent_requests: 30 },
  sessions: [{ session_id: 's-sub', node_id: 'n', tool: 'tool-a', requests: 30, cost_usd: 63, main_cost: 37, agents: 4 }],
}
/** Views visited in between: their reads fail, which is enough to take and release a key each. */
const OTHERS = ['failures', 'rereads', 'time', 'context', 'orientation', 'fixed']

function page() {
  const calls: { url: URL; answer: (response: Response) => void }[] = []
  let hold = false
  vi.stubGlobal('fetch', vi.fn<typeof globalThis.fetch>(path => {
    const url = new URL(String(path), location.origin)
    const respond = () => url.pathname === '/api/board/insights/subagents' ? Response.json(subagents)
      : Response.json({ error: 'not in this test' }, { status: 503 })
    if (!hold) return Promise.resolve(respond())
    return new Promise(resolve => calls.push({ url, answer: resolve }))
  }))
  const [search, setSearch] = createSignal('?screen=insights&view=subagents')
  const [revision, setRevision] = createSignal(0)
  const root = createRoot(dispose => {
    const context = {
      client: createLiveClient(), scope: () => 'local' as const, nodeId: () => null,
      filters: () => parseFilters(search()), tools: () => null, paused: () => false, startedAt: 1_700_086_400,
      revision, navigate() {}, jump() {}, select() {}, openAgent() {}, openDetail() {},
      stopped: () => false, stopAgent() {}, runCommand() {}, copy() {}, refresh: () => setRevision(n => n + 1),
    }
    return { ctx: { ...context, ...panelData(context, () => 'insights') } as PanelContext, dispose }
  })
  const view = mount(() => <Insights ctx={root.ctx} search={search()} />)
  const asked = (card: string) => (vi.mocked(fetch).mock.calls as [string][])
    .filter(([path]) => new URL(path, location.origin).pathname === `/api/board/insights/${card}`).length
  return {
    ...view, ctx: root.ctx, asked, calls,
    holdAnswers(value: boolean) { hold = value },
    open(view: string, extra = '') { setSearch(`?screen=insights&view=${view}${extra}`); flush() },
    refresh() { root.ctx.refresh(); flush() },
    dispose() { view.dispose(); root.dispose() },
  }
}

const finding = (host: Element) => host.querySelector('[data-finding]')
const loading = (host: Element) => host.textContent?.includes('Loading') || host.textContent?.includes('Waiting for')
/** The line kept free above the period for the mark of an answer being read again. */
const markLine = (host: Element) => host.querySelector('[data-period]')?.previousElementSibling

beforeEach(() => installDom())
afterEach(() => vi.unstubAllGlobals())

it('KEEP-01 · a view left for more than four others shows its answer at once and reads it once again', async () => {
  const insights = page()
  try {
    await vi.waitFor(() => expect(finding(insights.host)).not.toBeNull())
    const shown = finding(insights.host)!.textContent
    const lineBefore = markLine(insights.host)
    expect(lineBefore?.getAttribute('aria-hidden')).toBe('true')
    // More views than a cache kept before: each takes a key of its own and lets it go.
    expect(OTHERS.length).toBeGreaterThan(IDLE_KEYS)
    for (const other of OTHERS) {
      insights.open(other)
      await vi.waitFor(() => expect(insights.host.querySelector('[role="alert"]')).not.toBeNull())
    }
    insights.holdAnswers(true)
    insights.open('subagents')
    // At once and as it was: no loading state, the same finding, the mark in its own line.
    expect(loading(insights.host)).toBe(false)
    expect(finding(insights.host)?.textContent).toBe(shown)
    expect(markLine(insights.host)?.getAttribute('aria-hidden')).toBeNull()
    expect(markLine(insights.host)?.textContent).toContain('Showing the last available data')
    // One read behind it, and no more.
    expect(insights.asked('subagents')).toBe(2)
    insights.calls.at(-1)!.answer(Response.json({ ...subagents, computed_at: base.computed_at + 60 }))
    await vi.waitFor(() => expect(markLine(insights.host)?.getAttribute('aria-hidden')).toBe('true'))
    expect(finding(insights.host)?.textContent).toBe(shown)
    expect(insights.asked('subagents')).toBe(2)
  } finally { insights.dispose() }
})

it('KEEP-02 · Refresh drops the answer kept for a view not open', async () => {
  const insights = page()
  try {
    await vi.waitFor(() => expect(finding(insights.host)).not.toBeNull())
    insights.open('failures')
    insights.refresh()
    insights.open('subagents')
    expect(finding(insights.host)).toBeNull()
    expect(loading(insights.host)).toBe(true)
    await vi.waitFor(() => expect(finding(insights.host)).not.toBeNull())
    expect(insights.asked('subagents')).toBe(2)
  } finally { insights.dispose() }
})

it.each([
  ['a project filter', '&project=/work/alpha'],
  ['a period', '&range=7d'],
  ['a model filter', '&model=model-x'],
])('KEEP-03 · %s chosen while another view is open drops the kept answer, also when it is taken back', async (_, extra) => {
  const insights = page()
  try {
    await vi.waitFor(() => expect(finding(insights.host)).not.toBeNull())
    insights.open('failures')
    insights.open('failures', extra)
    insights.open('subagents', extra)
    expect(finding(insights.host)).toBeNull()
    await vi.waitFor(() => expect(finding(insights.host)).not.toBeNull())
    insights.open('failures', extra)
    // The selection taken back: its earlier answer is gone, not shown again.
    insights.open('failures')
    insights.open('subagents')
    expect(finding(insights.host)).toBeNull()
    expect(loading(insights.host)).toBe(true)
  } finally { insights.dispose() }
})

it('KEEP-04 · the page hidden and shown again keeps what it shows and reads nothing', async () => {
  const insights = page()
  try {
    await vi.waitFor(() => expect(finding(insights.host)).not.toBeNull())
    const shown = finding(insights.host)
    const before = vi.mocked(fetch).mock.calls.length
    const hidden = (value: boolean) => {
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => value })
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => value ? 'hidden' : 'visible' })
      document.dispatchEvent(new Event('visibilitychange'))
      flush()
    }
    hidden(true)
    hidden(false)
    window.dispatchEvent(new Event('focus'))
    flush()
    expect(finding(insights.host)).toBe(shown)
    expect(markLine(insights.host)?.getAttribute('aria-hidden')).toBe('true')
    expect(vi.mocked(fetch).mock.calls.length).toBe(before)
  } finally { insights.dispose() }
})
