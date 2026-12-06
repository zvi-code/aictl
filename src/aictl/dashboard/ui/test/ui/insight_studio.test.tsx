// @vitest-environment jsdom
import { createSignal, flush } from 'solid-js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { parseFilters } from '../../src/data/filters'
import { v2Url } from '../../src/data/v2'
import { insightGroups, insightView, lenses } from '../../src/panels/insights/views'
import type { PanelContext } from '../../src/panels/types'
import Insights from '../../src/shell/Insights'
import { installDom, key, mount, pointer } from './dom'

const session = { node_id: 'node-b', session_id: 'shared-id', calls: 4, credits: null }
const second = { ...session, node_id: 'node-c', session_id: 'other-id' }
const query = 'scope=node&project=one%2Ctwo&project=three&repo=repo&model=example&sel=100-200'
const rhythm = { dow: 1, hour: 5, calls: 4, error_pct: 0, ttft_p50_ms: null, ai_credits: null, top_sessions: [session, second] }
const frontier = { model: 'example', tool: 'client', effort: 'high', calls: 9, ttft_p50_ms: 10, ttft_n: 8, duration_p50_ms: 20,
  duration_n: 6, itl_p50_ms: 4, itl_n: 2, thinking_share_pct: null, top_sessions: [session] }
const bucket = { ttl_group: '30m', requests: 4, sessions: 1, cache_hit_pct: 75, same_model_pct: 50, top_sessions: [session] }
const repo = { repository: 'workspace/example', active_sessions: 1, sessions: 2, ai_credits: 5, list_usd: null, test_runs: 0,
  test_failures: 0, test_pass_pct: null, tool_error_pct: null, commits: 0, head_moves: 3, credits_per_commit: null, top_models: ['example'], tools: [], top_sessions: [session] }
const fixture: Record<string, unknown[]> = {
  'insights/rhythm': [rhythm],
  nodes: [{ node_id: 'quiet', stale: true, calls: 0 }, { node_id: 'online', stale: false, calls: 7 }],
  patterns: [{ row_type: 'fleet', family: 'thinking_drop', facet: 'example', affected: 4, top_sessions: [session] }],
  'insights/frontier': [frontier],
  'insights/cache-expiry': [{ ...bucket, row_type: 'by_ratio', ratio_order: 4, ttl_ratio_bucket: '1.0-1.5x' },
    { ...bucket, row_type: 'by_gap', ttl_group: 'unknown', bucket_order: 3, gap_bucket: '5m-15m' }],
  'insights/compaction': [{ ...session, title: 'Recent trim', row_type: 'event', ts: 120, kind: 'compaction' },
    { row_type: 'prefix_split', kind: 'usage_checkpoint', p50_cumulative_credits: 12, top_sessions: [session] }],
  'insights/tool-quadrant': [{ row_type: 'tool', tool_name: 'read', category: 'read', calls: 7, p50_output_bytes: 0, error_pct: 0, p95_duration_ms: 55, top_sessions: [session] },
    { row_type: 'permission', decision: 'denied', tool_name: 'read', events: 3, sandbox_bypasses: 2, assisted: 1, top_sessions: [session] }],
  'insights/orchestration': [{ row_type: 'delegation', bucket_order: 0, p50_credits: 1, p90_credits: 3, top_sessions: [session] },
    { ...session, row_type: 'fusion_run', fusion_id: 'run', outcome: 'completed', phases: [{ phase_kind: 'judge', model: 'example', status: 'ok' }] }],
  'insights/delivery': [repo], 'repo-activity': [{ ...session, row_type: 'event', event_kind: 'file', action: 'edit', repo: repo.repository, path: 'src/example.ts', ts: 150 }],
}
function harness(initial = '', opts: { offline?: boolean; none?: boolean; rows?: Record<string, unknown[]> } = {}) {
  const [search, setSearch] = createSignal(`?${query}${initial ? `&view=${initial}` : ''}`)
  const requests: URL[] = [], openAgent = vi.fn(), navigate = vi.fn()
  vi.stubGlobal('fetch', vi.fn(async (path: string) => {
    const url = new URL(path, location.origin)
    requests.push(url)
    if (opts.offline) return Response.json({ error: 'Not saved', offline: true }, { status: 404 })
    const name = url.pathname.replace('/api/v2/', ''), rows = opts.rows?.[name] ?? fixture[name] ?? []
    return Response.json({ view: name, count: rows.length, rows })
  }))
  const ctx = { scope: () => 'node', nodeId: () => 'selected', filters: () => parseFilters(search()), tools: () => opts.none ? [] : ['first', 'second'],
    board: () => undefined, revision: () => 0, navigate, openAgent, startedAt: 300 } as unknown as PanelContext
  const ui = mount(() => <Insights ctx={ctx} search={search()} />)
  cleanups.push(ui.dispose)
  return { ...ui, requests, openAgent, navigate, setSearch }
}
const cleanups: (() => void)[] = []
beforeEach(installDom)
afterEach(() => { while (cleanups.length) cleanups.pop()!(); vi.unstubAllGlobals() })
const wait = (fn: () => void) => vi.waitFor(() => { flush(); fn() }, { timeout: 5000 })
const button = (host: Element, text: string) => [...host.querySelectorAll('button')].find(el => el.textContent === text)!
const dialog = (host: Element) => host.querySelector<HTMLElement>('[role="dialog"]')!
const mark = (host: Element, label: string) => host.querySelector<HTMLElement>(`[aria-label="${label}"]`)!

describe('Insights studio', () => {
  it('keeps classic bookmarks separate from the six flagship lenses and preserves literal project commas', () => {
    expect(insightGroups()[0].views.map(v => v.id)).toEqual(lenses)
    expect(insightGroups().slice(1).flatMap(g => g.views)).toHaveLength(20)
    expect(insightView('v2').id).toBe('pulse')
    const q = new URL(v2Url('/r', { project: ['one,two', 'a & b'], projects: 'q,r', tool: ['client'], tz_offset_minutes: 0 }), location.origin).searchParams
    expect(q.getAll('project')).toEqual(['one,two', 'a & b'])
    expect(q.get('projects')).toBe('q,r')
    expect(q.get('tz_offset_minutes')).toBe('0')
  })
  it.each([
    ['', ['insights/rhythm', 'nodes', 'patterns']], ['frontier', ['insights/frontier', 'latency', 'session/reasoning']],
    ['cache', ['insights/cache-expiry', 'insights/compaction']], ['friction', ['insights/tool-quadrant']],
    ['orchestration', ['insights/orchestration', 'graph/lineage']], ['delivery', ['insights/delivery', 'repo-activity']],
  ] as const)('uses the brushed interval and all filters on every read for %s', async (lens, expected) => {
    const h = harness(lens)
    await wait(() => expect(h.requests.map(r => r.pathname.slice(8)).sort()).toEqual([...expected].sort()))
    for (const { searchParams: q } of h.requests) {
      expect(Object.fromEntries(q)).toMatchObject({ since: '100', until: '200', node: 'selected', model: 'example' })
      expect(q.getAll('tool')).toEqual(['first', 'second'])
      expect(q.getAll('project')).toEqual(['one,two', 'three', 'repo'])
    }
    expect(h.host.querySelector('h1')?.textContent).toBe(insightView(lens).title)
    expect(h.host.querySelector('header')?.textContent).toContain('[1970-01-01T00:01:40Z, 1970-01-01T00:03:20Z)')
  })
  it('switches rhythm measures without refetching, distinguishes null from zero and opens node-qualified session links', async () => {
    const h = harness('v2')
    await wait(() => expect(h.host.querySelectorAll('[aria-label^="Mon " ]')).toHaveLength(24))
    expect(h.requests.find(r => r.pathname.endsWith('/rhythm'))?.searchParams.get('tz_offset_minutes')).toBe(String(-new Date().getTimezoneOffset()))
    expect(h.host.querySelector('details:not([open]) summary')?.textContent).toContain('1 stale node')
    button(h.host, 'Error %').click(); flush()
    expect(mark(h.host, 'Mon 05:00 · Error %: 0%')).toBeTruthy()
    button(h.host, 'TTFT').click(); flush()
    const cell = mark(h.host, 'Mon 05:00 · TTFT: —')
    cell.focus(); key(cell, 'ArrowRight')
    expect(document.activeElement).toBe(mark(h.host, 'Mon 06:00 · TTFT: —'))
    key(document.activeElement!, 'ArrowLeft')
    pointer(cell, 'pointerenter', 0)
    expect(dialog(h.host).textContent).toContain('TTFT p50—')
    key(cell, 'ArrowDown', { altKey: true })
    expect(dialog(h.host).contains(document.activeElement)).toBe(true)
    expect(dialog(h.host).querySelector('footer')).toBeTruthy()
    const other = [...dialog(h.host).querySelectorAll('button')].find(b => b.textContent?.includes('other-id'))!
    other.click(); flush()
    expect(h.openAgent).toHaveBeenCalledWith('["node-c","other-id"]', 'flow')
    expect(h.requests).toHaveLength(3)
  })
  it('keeps unmeasured frontier groups inspectable without plotting them at zero', async () => {
    const h = harness('frontier')
    await wait(() => expect(h.host.querySelector('circle[role=button]')).toBeTruthy())
    const dot = h.host.querySelector('circle[role=button]')!
    pointer(dot, 'pointerenter', 0)
    expect(dialog(h.host).textContent).toContain('8/9 · 2/9 · 6/9')
    key(dot, 'Enter')
    expect(h.navigate).toHaveBeenCalledWith({ model: 'example' })
    button(h.host, 'Thinking share %').click(); flush()
    expect(h.host.querySelector('circle[role=button]')).toBeNull()
    expect(h.host.textContent).toContain('0 / 1 groups report both axes')
  })
  it('spreads frontier outliers on the appropriate axes and bridges only populated latency bins', async () => {
    const h = harness('frontier', { rows: {
      'insights/frontier': [frontier, { ...frontier, model: 'mid', ttft_p50_ms: 20 }, { ...frontier, model: 'tail', ttft_p50_ms: 26600, itl_p50_ms: 1200 }],
      latency: [{ ...frontier, row_type: 'summary' }, { ...frontier, row_type: 'trend', p95: [3, null, 0, 100, 8], n: [2, 0, 6, 0, 5], anomalies: [1, 0, 0, 1, 1] }],
    } })
    const dot = () => h.host.querySelector('circle[aria-label^="example"]')!
    const point = () => [Number(dot().getAttribute('cx')), Number(dot().getAttribute('cy'))]
    await wait(() => expect(h.host.querySelector('polyline')).toBeTruthy())
    const trend = h.host.querySelector('[role=slider]')!
    const vertices = trend.querySelector('polyline')!.getAttribute('points')!.split(' ')
    expect(vertices).toHaveLength(3)
    expect(trend.querySelectorAll('circle[fill="var(--color-danger)"]')).toHaveLength(1)
    expect(trend.querySelector('circle[fill="var(--color-danger)"]')?.getAttribute('cx')).toBe(String(Number(vertices[2].split(',')[0])))
    expect(h.host.querySelector('figcaption')?.textContent).toContain('log')
    const [logX, logY] = point()
    button(h.host, 'Duration p50').click(); flush()
    expect(h.host.querySelector('figcaption')?.textContent).toContain('linear')
    expect(point()[1]).toBe(logY)
    button(h.host, 'TTFT p50').click(); button(h.host, 'Linear').click(); flush()
    expect(point()[0]).toBeLessThan(logX)
    expect(point()[1]).toBeGreaterThan(logY)
    button(h.host, 'Log').click(); flush()
    expect(point()).toEqual([logX, logY])
  })
  it('separates TTL ratio from idle gap and drills from a compaction to its Flow time', async () => {
    const h = harness('cache')
    await wait(() => expect(h.host.querySelector('circle[role=button]')).toBeTruthy())
    expect(h.host.querySelector('svg')?.textContent).toContain('1.0× TTL')
    button(h.host, 'By idle gap').click(); flush()
    expect(h.host.querySelector('svg')?.textContent).not.toContain('1.0× TTL')
    expect(h.host.querySelector('circle[aria-label*="Unknown TTL"]')).toBeTruthy()
    expect(h.host.textContent).toContain('Median cumulative usage checkpoint')
    mark(h.host, 'Open compaction in Flow · Recent trim').click()
    expect(h.openAgent).toHaveBeenCalledWith('["node-b","shared-id"]', 'flow', { callAt: 120 })
  })
  it('shows zero-byte tools on the log scale and distinguishes bypass requests from grants', async () => {
    const h = harness('friction')
    await wait(() => expect(h.host.querySelector('circle[role=button]')).toBeTruthy())
    expect(h.host.textContent).toContain('2 bypass requests')
    button(h.host, 'p95 duration').click(); flush()
    key(h.host.querySelector('circle[role=button]')!, 'Enter')
    expect(h.openAgent).toHaveBeenCalledWith('["node-b","shared-id"]', 'flow')
  })
  it('shows measured compaction counts, partial token reports and message counts rather than empty pairs', async () => {
    const h = harness('cache', { rows: { 'insights/compaction': [
      { row_type: 'summary', kind: 'context_cleared', tool: 'client', events: 7, sessions: 2, avg_before_tokens: null, avg_after_tokens: null, top_sessions: [] },
      { ...session, row_type: 'event', title: 'Trim', ts: 120, dropped_messages: 4, preserved_messages: 0 },
      { ...session, row_type: 'event', title: 'Partial', ts: 119, before_tokens: 0, after_tokens: null },
      { ...session, row_type: 'event', title: 'Reset', ts: 118, trigger: 'manual' },
    ] } })
    await wait(() => expect(mark(h.host, 'context_cleared · client')?.textContent).toContain('7 events · 2 sessions'))
    expect(mark(h.host, 'Open compaction in Flow · Trim').textContent).toContain('4 dropped messages · 0 preserved messages')
    expect(mark(h.host, 'Open compaction in Flow · Partial').textContent).toContain('0 tokens before')
    expect(mark(h.host, 'Open compaction in Flow · Reset').textContent).toContain('manual')
    expect(h.host.textContent).not.toContain('— → —')
  })
  it('toggles both tool axes and preserves raw permission decisions in the inspector', async () => {
    const raw = 'denied-no-approval-rule-and-could-not-request-from-user'
    const tool = { row_type: 'tool', category: 'read', calls: 5, top_sessions: [] }
    const h = harness('friction', { rows: { 'insights/tool-quadrant': [
      { ...tool, tool_name: 'small', p50_output_bytes: 10, error_pct: .5, p95_duration_ms: 4 },
      { ...tool, tool_name: 'large', p50_output_bytes: 4000, error_pct: 31.3, p95_duration_ms: 400 },
      { row_type: 'permission', decision: raw, events: 1, tool_name: 'read', top_sessions: [] },
      { row_type: 'permission', decision: '', events: 193, tool_name: 'edit', top_sessions: [] },
    ] } })
    const dot = () => h.host.querySelector('circle[aria-label^="small"]')!
    await wait(() => expect(dot()).toBeTruthy())
    expect(mark(h.host, 'Unclassified · edit')).toBeTruthy()
    pointer(mark(h.host, 'Denied (no approval rule) · read'), 'pointerenter', 0)
    expect(dialog(h.host).textContent).toContain(raw)
    for (const axis of ['Error rate %', 'p95 duration']) {
      button(h.host, axis).click(); button(h.host, 'Log').click(); flush()
      const x = Number(dot().getAttribute('cx')), y = Number(dot().getAttribute('cy'))
      button(h.host, 'Linear').click(); flush()
      expect(Number(dot().getAttribute('cx'))).toBeLessThan(x)
      expect(Number(dot().getAttribute('cy'))).toBeGreaterThan(y)
    }
  })
  it('routes a fusion phase to Forensics without filling missing fan-out buckets', async () => {
    const h = harness('orchestration')
    await wait(() => expect(mark(h.host, 'judge · example')).toBeTruthy())
    expect(h.host.textContent).toContain('16+ subagents · No observed sessions')
    mark(h.host, 'judge · example').click()
    expect(h.openAgent).toHaveBeenCalledWith('["node-b","shared-id"]', 'v2')
  })
  it('caps fusion runs and fits wide lineage components on load and after zoom', async () => {
    const runs = Array.from({ length: 7 }, (_, i) => ({ ...session, row_type: 'fusion_run', fusion_id: `run-${i}`, phases: [] }))
    const nodes = runs.map((r, i) => ({ ...session, id: r.fusion_id, cc: 'wide', row_type: 'vertex', node_kind: i ? 'agent' : 'session', credits: 7039.6 }))
    const edges = nodes.slice(1).map((n, i) => ({ row_type: 'edge', cc: 'wide', src: nodes[i].id, dst: n.id, rel: 'session_agent' }))
    const h = harness('orchestration', { rows: { 'insights/orchestration': runs, 'graph/lineage': [...nodes, ...edges] } })
    await wait(() => expect(button(h.host, 'Show more · 6 of 7')).toBeTruthy())
    expect(h.host.querySelectorAll('article')).toHaveLength(6)
    button(h.host, 'Show more · 6 of 7').click(); flush()
    expect(h.host.querySelectorAll('article')).toHaveLength(7)
    const canvas = mark(h.host, 'Lineage graph, scroll or drag to pan'), svg = canvas.querySelector('svg')!
    const width = () => Number(svg.getAttribute('width'))
    expect(width()).toBeLessThanOrEqual(canvas.clientWidth)
    mark(h.host, 'Zoom in').click(); flush()
    expect(width()).toBeGreaterThan(canvas.clientWidth)
    button(h.host, 'Fit').click(); flush()
    expect(width()).toBeLessThanOrEqual(canvas.clientWidth)
    expect(mark(h.host, 'Lineage components').querySelector('small')?.textContent).toContain('7.0k AIU')
  })
  it('filters a repository without losing the brush and re-reads only the diagnostic feed on toggle', async () => {
    const h = harness('delivery')
    await wait(() => expect(mark(h.host, `Filter project ${repo.repository}`)).toBeTruthy())
    mark(h.host, `Filter project ${repo.repository}`).click()
    expect(h.navigate).toHaveBeenCalledWith({ project: [repo.repository], repo: null })
    h.host.querySelector<HTMLInputElement>('input[type=checkbox]')!.click(); flush()
    await wait(() => expect(h.requests.filter(r => r.pathname.endsWith('repo-activity')).map(r => r.searchParams.get('include_internal'))).toEqual(['false', 'true']))
    expect(h.requests.filter(r => r.pathname.endsWith('/delivery'))).toHaveLength(1)
  })
  it('keeps credit shares independent of USD ranking and distinguishes unreported from zero line changes', async () => {
    const measured = { ...repo, repository: 'workspace/measured', ai_credits: 15, list_usd: 2, lines_added: 0, lines_removed: 4, test_pass_pct: 80, cache_hit_pct: 65 }
    const h = harness('delivery', { rows: { 'insights/delivery': [{ ...repo, edits: 3 }, measured],
      'repo-activity': [{ ...session, row_type: 'event', event_kind: 'file', action: 'edit', path: 'example.ts', repo: measured.repository, lines_added: 0, lines_removed: null }] } })
    await wait(() => expect(mark(h.host, `Filter project ${repo.repository}`)).toBeTruthy())
    const card = mark(h.host, `Filter project ${repo.repository}`)
    expect(card.textContent).toContain('3 edits')
    expect(card.textContent).not.toContain('— / —')
    pointer(card, 'pointerenter', 0)
    expect(dialog(h.host).textContent).toContain(repo.repository)
    button(h.host, 'List USD').click(); flush()
    const matrix = mark(h.host, `Inspect delivery for ${measured.repository}`)
    expect(matrix.querySelector<HTMLElement>('[title="75% of reported credits"] i')?.style.width).toBe('75%')
    expect(matrix.querySelector('[title="Reported lines added and removed"]')?.textContent).toBe('+0−4')
    expect(matrix.textContent).toContain('Cache hit65%')
    expect(matrix.querySelector('i[style*="80%"]')).toBeTruthy()
    const event = mark(h.host, 'edit example.ts · measured')
    expect(event.querySelector('[data-action="edit"]')).toBeTruthy()
    expect(event.querySelector('[title="Reported lines added and removed"]')?.textContent).toBe('+0')
  })
  it('keeps no-tools distinct from all tools and shows an offline banner per unavailable read', async () => {
    const h = harness('cache', { offline: true, none: true })
    await wait(() => expect(h.host.querySelectorAll('[data-state=offline]')).toHaveLength(2))
    expect(h.host.textContent).toContain('Tool: None')
    expect(h.requests.every(r => r.searchParams.get('tool') === '-')).toBe(true)
    expect(h.host.querySelector('circle[role=button]')).toBeNull()
  })
  it('aborts the prior scope and never paints a late response over the newly selected project', async () => {
    const h = harness('frontier')
    await wait(() => expect(h.host.querySelector('circle[role=button]')).toBeTruthy())
    let late!: (r: Response) => void, signal: AbortSignal | undefined
    vi.mocked(fetch).mockImplementation(async (path, init) => {
      const url = new URL(String(path), location.origin)
      if (!url.pathname.endsWith('/frontier')) return Response.json({ rows: [] })
      if (url.searchParams.get('project') === 'slow') {
        signal = init?.signal ?? undefined
        return new Promise<Response>(resolve => { late = resolve })
      }
      return Response.json({ rows: [{ ...frontier, model: 'new selection' }] })
    })
    h.setSearch('?view=frontier&project=slow'); flush()
    await wait(() => expect(signal).toBeDefined())
    expect(h.host.querySelector('circle[role=button]')).toBeNull()
    h.setSearch('?view=frontier&project=fast'); flush()
    await wait(() => expect(h.host.querySelector('circle[aria-label^="new selection"]')).toBeTruthy())
    expect(signal?.aborted).toBe(true)
    late(Response.json({ rows: [{ ...frontier, model: 'old selection' }] }))
    await new Promise(resolve => setTimeout(resolve, 0)); flush()
    expect(h.host.textContent).not.toContain('old selection')
  })
  it('renders ordered effort legend, direct outlier labels, takeaways, and early-decay / quadrant callouts', async () => {
    const h = harness('frontier', { rows: {
      'insights/frontier': [
        { ...frontier, model: 'alpha', effort: 'max', calls: 12, ttft_p50_ms: 14000, itl_p50_ms: 900 },
        { ...frontier, model: 'beta', effort: 'low', calls: 40, ttft_p50_ms: 1200, itl_p50_ms: 15 },
        { ...frontier, model: 'gamma', effort: 'medium', calls: 80, ttft_p50_ms: 2100, itl_p50_ms: 18 },
      ],
    } })
    await wait(() => expect(h.host.querySelectorAll('circle[role=button]')).toHaveLength(3))
    expect(h.host.textContent).toContain('Primary workhorse')
    expect(h.host.textContent).toContain('High vs low/med effort TTFT')
    const legendLabels = [...h.host.querySelectorAll('div[class*="key"] span')].map(el => el.textContent?.trim())
    expect(legendLabels.indexOf('low')).toBeLessThan(legendLabels.indexOf('medium'))
    expect(legendLabels.indexOf('medium')).toBeLessThan(legendLabels.indexOf('max'))
    expect(h.host.querySelectorAll('svg text[class*="bubbleLabel"]').length).toBeGreaterThan(0)
    expect(h.host.querySelector('svg')?.textContent).toContain('Faster start & streaming')

    const c = harness('cache', { rows: { 'insights/cache-expiry': [
      { ...bucket, ttl_group: '5m', row_type: 'by_ratio', ratio_order: 0, ttl_ratio_bucket: '<0.25x', cache_hit_pct: 99, requests: 200, list_usd: 10 },
      { ...bucket, ttl_group: '5m', row_type: 'by_ratio', ratio_order: 3, ttl_ratio_bucket: '0.85-1x', cache_hit_pct: 99, requests: 100, list_usd: 5 },
      { ...bucket, ttl_group: '5m', row_type: 'by_ratio', ratio_order: 4, ttl_ratio_bucket: '1-1.5x', cache_hit_pct: 15, requests: 80, list_usd: 12 },
      { ...bucket, ttl_group: '30m', row_type: 'by_ratio', ratio_order: 0, ttl_ratio_bucket: '<0.25x', cache_hit_pct: 95, requests: 150, list_usd: 8 },
      { ...bucket, ttl_group: '30m', row_type: 'by_ratio', ratio_order: 3, ttl_ratio_bucket: '0.85-1x', cache_hit_pct: 46, requests: 90, list_usd: 9 },
      { ...bucket, ttl_group: '30m', row_type: 'by_ratio', ratio_order: 4, ttl_ratio_bucket: '1-1.5x', cache_hit_pct: 18, requests: 60, list_usd: 11 },
    ] } })
    await wait(() => expect(c.host.textContent).toContain('Early decay before expiry'))
    expect(c.host.textContent).toContain('30m drops to 46%')
    expect(c.host.textContent).toContain('By TTL tier')
    expect(c.host.querySelectorAll('svg rect[class*="volumeBar"]').length).toBeGreaterThan(0)

    const f = harness('friction', { rows: { 'insights/tool-quadrant': [
      { row_type: 'tool', tool_name: 'powershell', category: 'shell', calls: 500, errors: 5, error_pct: 1.0, p50_output_bytes: 4096, total_output_bytes: 2048000, p95_duration_ms: 800, top_sessions: [session] },
      { row_type: 'tool', tool_name: 'mcp_slow', category: 'mcp', calls: 20, errors: 6, error_pct: 30.0, p50_output_bytes: 8192, total_output_bytes: 163840, p95_duration_ms: 5000, top_sessions: [session] },
      { row_type: 'tool', tool_name: 'view', category: 'read', calls: 300, errors: 0, error_pct: 0, p50_output_bytes: 1200, total_output_bytes: 360000, p95_duration_ms: 40, top_sessions: [session] },
      { row_type: 'tool', tool_name: 'grep', category: 'search', calls: 200, errors: 0, error_pct: 0, p50_output_bytes: 600, total_output_bytes: 120000, p95_duration_ms: 35, top_sessions: [session] },
    ] } })
    await wait(() => expect(f.host.textContent).toContain('Highest error rate'))
    expect(f.host.textContent).toContain('mcp_slow')
    expect(f.host.textContent).toContain('Zero-error tools')
    expect(f.host.querySelector('svg')?.textContent).toContain('Heavy & flaky')
    // read + search collapse into one collision-free 'read & search' legend group
    const fLegend = [...f.host.querySelectorAll('div[class*="key"] span')].map(el => el.textContent?.trim())
    expect(fLegend).toEqual(['shell', 'read & search', 'mcp'])
    // log X floor avoids 0 B dead space when all outputs are >= 16 B
    const xTicks = [...f.host.querySelectorAll('svg > text')].map(el => el.textContent?.trim())
    expect(xTicks).not.toContain('0 B')
    expect(xTicks).toContain('100 B')
  })
})
