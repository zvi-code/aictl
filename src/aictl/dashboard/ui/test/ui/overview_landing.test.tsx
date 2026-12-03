// @vitest-environment jsdom
import { createSignal, flush } from 'solid-js'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { parseFilters } from '../../src/data/filters'
import type { BoardUsageBy } from '../../src/data/contract.gen'
import { overviewA } from '../../src/panels/overview/a'
import ModelEfficiency, { rankedModels } from '../../src/panels/overview/ModelEfficiency'
import ProjectsPortfolio from '../../src/panels/overview/ProjectsPortfolio'
import V2OverviewStrip from '../../src/panels/overview/V2OverviewStrip'
import type { PanelContext } from '../../src/panels/types'
import { installDom, mount } from './dom'

beforeEach(installDom)
afterEach(() => vi.unstubAllGlobals())
const def = (id: string) => overviewA.find(p => p.id === id)!
function context(board: Record<string, unknown> = {}) {
  const [filters, setFilters] = createSignal(parseFilters('?model=selected&project=one%2Ctwo&project=three'))
  const navigate = vi.fn(), jump = vi.fn()
  const ctx = { navigate, jump, scope: () => 'node', nodeId: () => 'sample-node', tools: () => ['tool-a', 'tool-b'],
    board: (key: string) => board[key], read: (s: { field: string }) => ({ state: 'ready', value: board[s.field] }),
    revision: () => 0, filters, startedAt: 100000, metadata: () => undefined, refresh() {},
  } as unknown as PanelContext
  return { ctx, navigate, jump, setFilters }
}
it('rekeys all six telemetry endpoints when filters change, preserving commas in project paths', async () => {
  const mock = vi.fn(async () => Response.json({ rows: [] }))
  vi.stubGlobal('fetch', mock)
  const { ctx, setFilters } = context()
  const roots = ['v2Telemetry', 'thinkingMix', 'latencyPulse', 'activeSignals'].map(id =>
    mount(() => <V2OverviewStrip ctx={ctx} def={def(id)} params={{}} />))
  const urls = () => (mock.mock.calls as unknown as [string][]).map(([url]) => new URL(url, location.origin))
  try {
    await vi.waitFor(() => expect(urls()).toHaveLength(6))
    expect(new Set(urls().map(u => u.pathname))).toEqual(new Set(['overview', 'nodes', 'session/reasoning', 'latency', 'patterns', 'repo-activity'].map(p => `/api/v2/${p}`)))
    for (const { searchParams: p } of urls()) {
      expect(p.getAll('project')).toEqual(['one,two', 'three'])
      expect(Object.fromEntries(p)).toMatchObject({ model: 'selected', node: 'sample-node', tool: 'tool-a,tool-b' })
      expect(Number(p.get('until'))).toBeGreaterThan(Number(p.get('since')))
    }
    setFilters(parseFilters('?project=solo&sel=100-200')); flush()
    await vi.waitFor(() => expect(urls()).toHaveLength(12))
    for (const { searchParams: p } of urls().slice(6)) {
      expect(p.getAll('project')).toEqual(['solo'])
      expect([p.get('model'), p.get('since'), p.get('until')]).toEqual([null, '100', '200'])
    }
  } finally { roots.forEach(r => r.dispose()) }
})

it('folds model totals once, weights cache by input, and never averages percentiles', () => {
  const row = (key: string | null, tokens: number, input: number, read: number) => ({
    key, tokens, input, cache_read: read, cache_write: 0, output: 0, cached_share: read / (input + read),
    requests: 10, cost_usd: 2, errors: 1, error_share: .1, agents: 1, cost_share: null, cost_per_request: null,
  })
  const usage: BoardUsageBy['model'] = [...Array.from({ length: 6 }, (_, i) => row(`model-${i}`, 1000, 1000, 0)),
    row('tail', 10, 0, 10), { ...row(null, 90, 90, 0), other: 2 }]
  const models = rankedModels(usage, undefined)
  expect(models).toHaveLength(7)
  expect(models.at(-1)).toMatchObject({ key: null, other: 3, tokens: 100, cached_share: .1, requests: 20, error_share: .1 })
  expect(models.at(-1)?.p95_ms).toBeUndefined()
  const foldedByCost = [...usage.slice(0, 6), { ...row(null, 2200, 2100, 100), other: 2 }]
  const highVolume = { model: 'cheap', agents: 1, msgs: 10, tokens: 2000, input: 2000, output: 0,
    cache_read: 0, cache_write: 0, cached_share: 0, cost_usd: 0, p95_ms: 750, agent_ids: [] }
  const reordered = rankedModels(foldedByCost, [highVolume])
  expect(reordered[0]).toMatchObject({ key: 'cheap', tokens: 2000, p95_ms: 750 })
  expect(reordered.at(-1)).toMatchObject({ other: 2, tokens: 1200, error_share: null })
  expect(reordered.reduce((n, r) => n + r.tokens, 0)).toBe(8200)
  const { ctx, navigate } = context({ usage_by: { model: usage } })
  const { host, dispose } = mount(() => <ModelEfficiency ctx={ctx} def={def('cacheRate')} params={{}} />)
  host.querySelector<HTMLElement>('[aria-label^="model-0 ·"]')!.click()
  expect(navigate).toHaveBeenCalledWith({ model: 'model-0' })
  expect(host.querySelector('[aria-label^="Other (3) ·"]')?.getAttribute('role')).toBe('group')
  dispose()
})

it('shows only reported project health, uses the full path for actions, and exposes the table on demand', async () => {
  const p = { project: 'D:\\work\\sample', tokens: 2500, agents: 1, prompts: 10, cost_usd: .45, cost_basis: 'estimate',
    test_runs: 2, test_passed: 1, fail_rate: 0, loops: 0, lines_added: 0, lines_removed: 0, cached_share: null }
  const { ctx, navigate, jump } = context({ projects: [p] })
  const { host, dispose } = mount(() => <ProjectsPortfolio ctx={ctx} def={def('projects')} params={{}} />)
  try {
    const card = host.querySelector('[data-project-card]')!
    expect(card.textContent).toContain('Tests 1/2')
    expect(card.textContent).not.toMatch(/n\/a|Loops|Err |D:|Cache/)
    const trigger = card.querySelector<HTMLElement>('[aria-label="Filter by project sample"]')!
    trigger.click(); expect(navigate).toHaveBeenCalledWith({ project: [p.project] })
    trigger.focus(); flush()
    expect(card.querySelector('[role="tooltip"]')?.textContent).toContain('D:/work/sample')
    card.querySelector('button')!.click(); expect(jump).toHaveBeenCalledWith('sessions')
    host.querySelectorAll<HTMLButtonElement>('[role="radio"]')[1].click(); flush()
    await vi.dynamicImportSettled(); flush()
    await vi.waitFor(() => expect(host.querySelector('table')).not.toBeNull(), { timeout: 5000 })
  } finally { dispose() }
})

it('switches to measured node usage with cost and cache visible, without applying a model filter', () => {
  const model = { key: 'gpt-example', tokens: 80, input: 20, cache_read: 60, cached_share: .75, cost_usd: 2 }
  const { ctx, navigate } = context({ usage_by: { model: [model], node: [
    { ...model, key: 'example-a' }, { ...model, key: 'example-b', tokens: 0, cost_usd: 0, cached_share: null },
  ] } })
  const { host, dispose } = mount(() => <ModelEfficiency ctx={ctx} def={def('cacheRate')} params={{}} />)
  expect(host.querySelector('svg[data-vendor="openai"]')).not.toBeNull()
  ;[...host.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find(b => b.textContent === 'Nodes')!.click(); flush()
  const first = host.querySelector<HTMLElement>('[aria-label^="example-a ·"]')!
  expect(first.textContent).toMatch(/75(?:\.0)?%.*\$2\.00/)
  expect(first.textContent).not.toContain('ms')
  expect(host.querySelector('[aria-label^="example-b ·"]')?.textContent).toContain('$0.00')
  expect(first.querySelector('[data-vendor]')).toBeNull()
  first.click(); expect(navigate).not.toHaveBeenCalled()
  dispose()
})

it('waits for projects and qualifies only colliding card names, through shared parent names', () => {
  const [ready, setReady] = createSignal(false)
  const paths = ['D:\\one\\work\\app', '/two/work/app', '/two/other', 'C:\\']
  const { ctx } = context()
  const { host, dispose } = mount(() => <ProjectsPortfolio ctx={{ ...ctx, read: () => ready() ?
    { state: 'ready', value: paths.map(project => ({ project, tokens: 10, agents: 1 })) } : { state: 'loading' } }} def={def('projects')} params={{}} />)
  expect(host.textContent).toContain('Loading projects…')
  expect(host.textContent).not.toContain('0 projects')
  setReady(true); flush()
  expect([...host.querySelectorAll('[data-project-card] strong')].map(el => el.textContent).sort()).toEqual(['C:\\', 'one/work/app', 'other', 'two/work/app'])
  dispose()
})

it('fits measured primary cache rates, identifies the excluded dip, and keeps full scale selectable', () => {
  const { ctx } = context()
  const [min, setMin] = createSignal(.83)
  const { host, dispose } = mount(() => <ModelEfficiency ctx={{ ...ctx, read: source => ({ state: 'ready', value: 'path' in source && source.path === 'split' ? { model: { cached_share: [
    { key: 'main', values: [min(), null, .97] }, { key: null, other: 2, values: [null, 0, .9] },
  ] } } : 'path' in source && source.path === 'bucket_starts' ? [10, 20, 30] : [.88, .91, .94] }) }} def={def('cacheRate')} params={{}} />)
  const pick = (label: string) => { [...host.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find(el => el.textContent === label)!.click(); flush() }
  pick('Cache trend')
  expect(host.querySelector('figcaption')?.textContent).toContain('70–100%')
  expect(host.textContent).toMatch(/Other reaches 0(?:\.0)?%, below the 70% scale/)
  pick('0–100%')
  expect(host.querySelector('figcaption')?.textContent).toContain('0–100%')
  expect(host.textContent).not.toContain('Other reaches')
  setMin(.45); flush(); pick('Auto')
  expect(host.querySelector('figcaption')?.textContent).toContain('· 0–100%.')
  dispose()
})
