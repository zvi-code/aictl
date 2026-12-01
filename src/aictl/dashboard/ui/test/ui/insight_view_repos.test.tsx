// @vitest-environment jsdom
// The views of the group "repos": Work by repository (one grid of every measure) and the Model report (a grid per tool
// with a switch between token kinds and repositories, and a scatter of cost against failure share). Invented rows only.
import { flush } from 'solid-js'
import { beforeEach, describe, expect, it } from 'vitest'
import ModelReport from '../../src/panels/insights/ModelReport'
import {
  modelGridRows, MODELS_LINE, modelsSplit, scatterHover, type ModelBody, type ModelFigures, type ModelRow,
} from '../../src/panels/insights/modelReportModel'
import { OTHER, repoColour, type RepoSegment } from '../../src/panels/insights/repoSplit'
import Repositories from '../../src/panels/insights/Repositories'
import { PLAIN_FILL, repoColumns, repoGridFoot, repoGridRows, repoPeriodChart, REPOS_LINE } from '../../src/panels/insights/reposModel'
import type { Repo, RepoBody } from '../../src/panels/insights/workModel'
import type { DetailState, PanelContext } from '../../src/panels/types'
import { stamp } from '../../src/design/format'
import { createBoxes } from '../../src/ui/Box'
import { installDom, layoutHeaders, mount } from './dom'

const SINCE = 1_700_000_000, UNTIL = 1_702_592_000
const base = {
  range: { since: SINCE, until: UNTIL }, data_range: { first_ts: SINCE + 100, last_ts: UNTIL - 100 }, computed_at: UNTIL,
  query: { view: 'insights.x', kql: 'requests | take 1', kusto_url: 'https://c.kusto.windows.net/db' },
}

function context(state: DetailState<unknown> | undefined, navigated: Record<string, unknown>[] = []) {
  return {
    scope: () => 'local', nodeId: () => null, paused: () => false, copy() {}, board: () => undefined,
    filters: () => ({ projects: [], repos: [], model: 'all' }), tools: () => null, openAgent() {},
    navigate(patch: Record<string, unknown>) { navigated.push(patch) },
    detail: (path: () => string | undefined) => Object.assign(() => path() ? state : undefined, { retry() {} }),
  } as unknown as PanelContext
}
const ready = (data: unknown) => ({ data, status: 'ready', error: null }) as DetailState<unknown>
const props = (ctx: PanelContext) => ({ ctx, boxes: createBoxes('test-view-repos'), since: SINCE, until: UNTIL })
const tip = (host: Element, selector: string) => host.querySelector(`${selector} [role="tooltip"]`)?.textContent

beforeEach(() => { installDom(); layoutHeaders(); history.replaceState(null, '', '/?screen=insights&view=repos') })

// ─── Work by repository ──────────────────────────────────────────────────────────────────────────────────────────
const repo = (values: Partial<Repo> & { repo: string; name: string }): Repo => ({
  kind: 'repository', projects: 1, nodes: 1, sessions: 10, scripted: 6, person: 3, unclassified: 1, cost_usd: 100, cost_share: 0.5,
  priced: 500, requests: 500, unpriced: 0, agent_ms: 7_200_000, timed_sessions: 10, calls: 200, failed: 10, failed_share: 0.05,
  test_runs: 4, writes: 30, files: 20, lines_added: 400, lines_removed: 100, lines_unknown: 0, commits: 10, commit_sessions: 4,
  idle_sessions: 2, cost_per_commit: 10, cost_per_file: 5, small: false, models: [{ model: 'model-a', requests: 500, cost_usd: 100 }],
  prompts: 20, prompt_tokens: 3_000, prompt_tokens_p50: 100, prompt_tokens_mean: 150, prompt_tokens_max: 600, cut_prompts: 0,
  top_sessions: [], bins: [], ...values,
})
const alpha = repo({ repo: '/w/alpha', name: 'alpha', cost_usd: 300, cost_share: 0.6, commits: 4, cost_per_commit: 75, files: 40,
  agent_ms: 14_400_000, prompts: 40, prompt_tokens: 12_000, prompt_tokens_p50: 150, prompt_tokens_mean: 300, prompt_tokens_max: 4_000,
  cut_prompts: 2 })
const beta = repo({ repo: '/w/beta', name: 'beta', cost_usd: 150, cost_share: 0.3, commits: 30, cost_per_commit: 5, idle_sessions: 0,
  sessions: 20, scripted: 0, person: 20, unclassified: 0 })
const gamma = repo({ repo: '/w/gamma', name: 'gamma', kind: 'folder', cost_usd: 50, cost_share: 0.1, priced: 12, requests: 12,
  small: true, commits: 0, cost_per_commit: null, agent_ms: null, prompts: 0, prompt_tokens: 0, prompt_tokens_p50: null,
  prompt_tokens_mean: null, prompt_tokens_max: null })
const repoBody = {
  ...base, card: 'repos', view: 'insights.repositories', repos: [alpha, beta, gamma], sessions: [],
  repo_order: [{ repo: '/w/alpha', name: 'alpha', cost_usd: 300 }, { repo: '/w/beta', name: 'beta', cost_usd: 150 }],
  repo_others: { repos: 1, cost_usd: 50, requests: 12, sessions: 10 },
  summary: { repos: 3, sessions: 40, cost_usd: 500, commits: 34, files: 80, scripted: 12, person: 26, idle_sessions: 4,
    agent_ms: 21_600_000, unpriced: 4, top: null, dearest_per_commit: null, cheapest_per_commit: null, cost_per_commit: 14.7,
    small: ['gamma'], folders: 1, prompts: 60, prompt_tokens: 15_000, prompt_tokens_p50: 120, prompt_tokens_mean: 250,
    prompt_tokens_max: 4_000, cut_prompts: 2 },
} as unknown as RepoBody

describe('Work by repository · one grid, a row per repository in its colour of the screen', () => {
  it('says what is measured in one line under the title, and keeps the spend total as the headline', () => {
    const { host, dispose } = mount(() => <Repositories {...props(context(ready(repoBody)))} />)
    expect(host.querySelector('[data-finding]')?.textContent).toBe(REPOS_LINE)
    expect(REPOS_LINE.split(/\s+/).length).toBeLessThanOrEqual(28)
    expect(host.querySelector('[data-hero]')?.textContent).toBe('$500spend at list price in 40 sessions across 3 repositories or folders')
    dispose()
  })

  it('draws a row per repository in spend order with every measure written, and the totals under them', () => {
    const { host, dispose } = mount(() => <Repositories {...props(context(ready(repoBody)))} />)
    const grid = host.querySelector('[data-grid="repos"]')!
    expect([...grid.querySelectorAll('[data-head] [role="columnheader"]')].map(th => th.childNodes[0].textContent))
      .toEqual(['Repository or folder', 'Spend', 'Sessions', 'Prompt tokens', 'Agent working time', 'Commits', 'Files changed', 'Spend per commit'])
    expect([...grid.querySelectorAll('[role="row"][data-row]:not([data-row="all"])')].map(tr => tr.getAttribute('data-row'))).toEqual(['alpha', 'beta', 'gamma'])
    const written = (row: string) => [...grid.querySelectorAll(`[data-row="${row}"] [data-value]`)].map(cell => cell.textContent)
    expect(written('alpha')).toEqual(['$300 · 60%', '10 · 2 changed nothing', '12 k · 150 tokens median', '4 h', '4', '40', '$75.00'])
    expect(written('gamma')).toEqual(['$50.00 · 10%', '10 · 2 changed nothing', 'no prompt', 'not reported', '0', '20', 'fewer than 3 commits'])
    expect(written('all')).toEqual(['$500', '40 · 4 changed nothing', '15 k · 120 tokens median', '6 h', '34', '80', '$14.70'])
    expect(grid.querySelector('[data-row="all"]')!.textContent).toContain('4 requests unpriced, not counted')
    expect(grid.querySelector('[data-row="all"]')!.textContent).toContain('26 by a person, 12 by a script')
    // Each column on its own scale: the largest value fills its column.
    const width = (row: string, col: string) => (grid.querySelector(`[data-row="${row}"] [data-col="${col}"] [style*="inline-size"]`) as HTMLElement | null)?.style.inlineSize
    expect(width('alpha', 'spend')).toBe('100.00%')
    expect(width('beta', 'spend')).toBe('50.00%')
    expect(width('beta', 'commits')).toBe('100.00%')
    expect(width('beta', 'sessions')).toBe('100.00%')
    expect(width('gamma', 'per-commit')).toBeUndefined()
    expect(width('gamma', 'agent')).toBeUndefined()
    dispose()
  })

  it('colours a ranked repository\'s row in its colour, any other grey, and fades a repository with too few requests', () => {
    const { host, dispose } = mount(() => <Repositories {...props(context(ready(repoBody)))} />)
    const grid = host.querySelector('[data-grid="repos"]')!
    const mark = (row: string) => (grid.querySelector(`[data-row="${row}"] [data-mark]`) as HTMLElement).style.background
    expect(mark('alpha')).toContain('var(--color-series-1)')
    expect(mark('beta')).toContain('var(--color-series-2)')
    expect(mark('gamma')).toBe('var(--color-series-other)')
    const fill = (row: string, col: string) => (grid.querySelector(`[data-row="${row}"] [data-col="${col}"] [data-part]`) as HTMLElement).style.background
    expect(fill('beta', 'commits')).toContain('var(--color-series-2)')
    expect(grid.querySelector('[data-row="gamma"]')!.hasAttribute('data-faded')).toBe(true)
    expect(grid.querySelector('[data-row="gamma"] [data-tag]')!.textContent).toBe('too few requests')
    // The sessions bar: solid by a person, striped by a script, grey not known.
    const parts = [...grid.querySelectorAll('[data-row="alpha"] [data-col="sessions"] [data-part]')] as HTMLElement[]
    expect(parts.map(part => part.getAttribute('data-part'))).toEqual(['person', 'script', 'unknown'])
    expect(parts.map(part => part.style.flexGrow)).toEqual(['30', '60', '10'])
    expect(parts[1].style.background).toContain('repeating-linear-gradient')
    expect(parts[2].style.background).toBe('var(--color-border)')
    dispose()
  })

  it('gives every kind of bar a hover with its exact figures, its denominator and the colour rule', () => {
    const { host, dispose } = mount(() => <Repositories {...props(context(ready(repoBody)))} />)
    expect(tip(host, '[data-row="alpha"] [data-col="spend"]')).toBe('alpha: $300 at list price, 60% of $500; 500 priced requests of 500; ' +
      '10 sessions. Marked in the colour of alpha on every card: rank 1 by list-price cost.')
    expect(tip(host, '[data-row="alpha"] [data-col="sessions"] [data-part="script"]')).toMatch(
      /^alpha, sessions started by a script: 6 of 10 sessions \(60%\)\. alpha: 10 sessions, 6 by a script, 3 by a person, 1 not known;/)
    expect(tip(host, '[data-row="alpha"] [data-col="agent"]')).toBe('alpha: 4 h of agent working time in 10 timed of 10 sessions; ' +
      'the sum of each turn from its first to its last line. Marked in the colour of alpha on every card: rank 1 by list-price cost.')
    expect(tip(host, '[data-row="beta"] [data-col="commits"]')).toMatch(/^beta: 30 commits in 4 sessions; 20 changed files in 30 writes/)
    expect(tip(host, '[data-row="alpha"] [data-col="per-commit"]')).toMatch(/^alpha: \$300 ÷ 4 commits = \$75\.00 per commit;/)
    expect(tip(host, '[data-row="gamma"] [data-col="spend"]')).toContain('Too few to compare (fewer than 50 model requests): drawn grey. ' +
      'Marked grey: not among the 8 repositories with the highest list-price cost.')
    dispose()
  })

  it('states the estimated tokens of the prompts per repository: in total, per prompt, how many, over which period', () => {
    const { host, dispose } = mount(() => <Repositories {...props(context(ready(repoBody)))} />)
    const grid = host.querySelector('[data-grid="repos"]')!
    const width = (row: string) => (grid.querySelector(`[data-row="${row}"] [data-col="prompts"] [style*="inline-size"]`) as HTMLElement | null)?.style.inlineSize
    expect([width('alpha'), width('beta'), width('gamma')]).toEqual(['100.00%', '25.00%', undefined])
    const period = `${stamp(SINCE, true)} to ${stamp(UNTIL, true)}`
    expect(tip(host, '[data-row="alpha"] [data-col="prompts"]')).toBe(`alpha: 12 k estimated tokens in 40 prompts given to the main agent, ${period}. ` +
      'Per prompt: median 150, mean 300, largest 4.0 k. Each prompt is its UTF-8 size in bytes over 4, rounded up. ' +
      '2 prompts stored before whole sizes were kept counted only their stored text, cut at 8,000 characters. ' +
      'Marked in the colour of alpha on every card: rank 1 by list-price cost.')
    // The prompt bar is drawn in the repository's colour, like every other measure of the row.
    expect((grid.querySelector('[data-row="beta"] [data-col="prompts"] [data-part]') as HTMLElement).style.background).toContain('var(--color-series-2)')
    const foot = grid.querySelector('[data-row="all"] [data-col="prompts"]')!.textContent
    expect(foot).toContain('60 prompts, mean 250, largest 4.0 k')
    expect(foot).toContain('2 prompts sized by stored text cut at 8,000 characters')
    // The repository's detail states the same figures, its hover what was counted.
    const fact = host.querySelector('[data-repo="alpha"] [data-fact="Prompt tokens"]')!
    expect(fact.textContent).toBe('Prompt tokens12 k estimated in 40 prompts; per prompt median 150 tokens, mean 300 tokens, largest 4.0 k tokens')
    expect(fact.getAttribute('title')).toMatch(/^alpha: 12 k estimated tokens in 40 prompts given to the main agent/)
    expect(host.querySelector('[data-repo="gamma"] [data-fact="Prompt tokens"]')!.textContent).toBe('Prompt tokensno prompt to the main agent')
    dispose()
  })

  it('draws without repo_order: no colour marks, one plain colour', () => {
    const plain = { ...repoBody, repo_order: undefined, repo_others: undefined }
    const rows = repoGridRows(plain as RepoBody)
    expect(rows.map(row => row.mark)).toEqual([undefined, undefined, undefined])
    expect(rows[0].cells.spend!.parts[0].fill).toBe(PLAIN_FILL)
    expect(rows[0].cells.spend!.parts[0].hover).not.toContain('colour')
    const { host, dispose } = mount(() => <Repositories {...props(context(ready(plain)))} />)
    expect(host.querySelectorAll('[data-grid="repos"] [role="row"][data-row]:not([data-row="all"])').length).toBe(3)
    expect(host.querySelector('[data-grid="repos"] [data-mark]')).toBeNull()
    dispose()
  })

  it('names each column\'s unit and scale end, and folds rows past the first 15 into the data table', () => {
    expect(repoColumns(repoBody).map(column => column.scale)).toEqual(['$ at list price, 0 to $300',
      '0 to 20; solid by a person, striped by a script, grey not known',
      'estimated tokens of the prompts to the main agent, 0 to 12 k; median per prompt beside', 'hours, 0 to 4 h', '0 to 30', '0 to 40',
      '$, 0 to $75.00; needs 3 commits'])
    expect(repoGridFoot(repoBody).label).toBe('All 3 repositories or folders')
    const many = { ...repoBody, repos: Array.from({ length: 17 }, (_, i) => repo({ repo: `/w/r${i}`, name: `r${i}` })) } as RepoBody
    const { host, dispose } = mount(() => <Repositories {...props(context(ready(many)))} />)
    expect(host.querySelectorAll('[data-grid="repos"] [role="row"][data-row]:not([data-row="all"])').length).toBe(15)
    expect(host.querySelector('[data-more-repos]')?.textContent).toBe('2 more in the data table.')
    dispose()
  })

  it('draws the spend per week of every repository: the ranked ones in their colours, the rest as one "Other" part', () => {
    const W = 7 * 86400
    const bin = (start: number, cost_usd: number, commits: number) => ({ start, cost_usd, commits, sessions: 1 })
    // alpha and beta are ranked; gamma is not (its bins are sent: one of the first 15); delta's bins are in other_bins.
    const weeks = {
      ...repoBody,
      repos: [{ ...alpha, bins: [bin(SINCE, 200, 3), bin(SINCE + W, 100, 1)] }, { ...beta, bins: [bin(SINCE, 50, 10), bin(SINCE + W, 100, 20)] },
        { ...gamma, bins: [bin(SINCE, 30, 0)] }, repo({ repo: '/w/delta', name: 'delta', cost_usd: 30 })],
      other_bins: [bin(SINCE, 20, 2), bin(SINCE + W, 10, 1)],
    } as RepoBody
    const { chart, legend } = repoPeriodChart(weeks)
    // Each column is the spend of every repository in its week, and its parts add up to it.
    expect(chart.columns.map(column => [column.text, column.under])).toEqual([['$300', '15 commits'], ['$210', '22 commits']])
    for (const column of chart.columns) expect(column.parts!.reduce((sum, part) => sum + part.value, 0)).toBe(column.value)
    expect(chart.columns[0].parts!.map(part => [part.key, part.value, part.repo])).toEqual([
      ['repo:/w/alpha', 200, repoColour(weeks.repo_order, '/w/alpha')], ['repo:/w/beta', 50, repoColour(weeks.repo_order, '/w/beta')],
      ['repo:', 50, OTHER]])
    expect(chart.columns[0].parts![2].hover).toBe('Nov 14 to Nov 20 — Other repositories (2) (every repository outside the 8 with the ' +
      'highest cost, summed): $50.00 at list price · 17% of this bar. 2 commits.')
    expect(chart.columns[1].parts![0].hover).toBe('Nov 21 to Nov 27 — alpha (/w/alpha): $100 at list price · 48% of this bar. 1 commit.')
    // The legend carries each part's figures over the period, the folded rest last with how many it holds.
    expect(legend.map(item => [item.label, item.value, item.colour])).toEqual([
      ['alpha', '$300', repoColour(weeks.repo_order, '/w/alpha')], ['beta', '$150', repoColour(weeks.repo_order, '/w/beta')],
      ['Other repositories (2)', '$60.00', OTHER]])
    expect(legend[2].title).toBe('2 repositories or folders outside the 2 with the highest list-price cost, summed\n' +
      '$60.00 at list price · 3 commits in the period')
    expect(legend[0].title).toBe('/w/alpha: rank 1 by list-price cost of its requests in the period\n$300 at list price · 4 commits in the period')

    const navigated: Record<string, unknown>[] = []
    const { host, dispose } = mount(() => <Repositories {...props(context(ready(weeks), navigated))} />)
    const drawn = host.querySelector('[data-repo-weeks]')!
    const rects = [...drawn.querySelectorAll('[data-chart="repo-weeks"] [data-column] rect')] as SVGRectElement[]
    expect(rects.map(rect => rect.getAttribute('data-repo'))).toEqual(['0', '1', '-1', '0', '1', '-1'])
    expect(rects[2].style.fill).toBe('var(--color-series-other)')
    expect(rects[0].style.fill).toContain('var(--color-series-1)')
    const items = [...drawn.querySelectorAll('[data-repo-legend] li')]
    expect(items.map(item => item.textContent)).toEqual(['alpha$300', 'beta$150', 'Other repositories (2)$60.00'])
    // A repository's name narrows the page to it; the folded rest is many repositories and stays text.
    ;(items[1].querySelector('button[data-open]') as HTMLButtonElement).click()
    expect(navigated).toEqual([{ repo: ['/w/beta'], project: null, sel: null }])
    expect(items[2].querySelector('button')).toBeNull()
    dispose()
  })

  it('draws the spend per week plain, with no legend, when the answer ranks no repository', () => {
    const plain = { ...repoBody, repo_order: undefined, repo_others: undefined,
      repos: [{ ...alpha, bins: [{ start: SINCE, cost_usd: 200, commits: 3, sessions: 1 }] }], other_bins: [{ start: SINCE, cost_usd: 20, commits: 0, sessions: 1 }] }
    const { chart, legend } = repoPeriodChart(plain as RepoBody)
    expect(chart.columns.map(column => [column.value, column.parts])).toEqual([[220, undefined]])
    expect(legend).toEqual([])
  })
})

// ─── Model report ────────────────────────────────────────────────────────────────────────────────────────────────
const figures = (values: Partial<ModelFigures>): ModelFigures => ({
  requests: 1000, sessions: 20, priced: 1000, cost_usd: 100, cost_per_request: 0.1, cache_reported: 1000, cache_write_reported: 1000,
  input_per_request: 100, cache_write_per_request: 1000, cache_read_per_request: 8000, output_per_request: 900,
  unsplit_prompt_per_request: null, thinking_reported: 1000, p50_thinking_ms: 3000, reasoning_reported: 0, reasoning_per_request: null,
  first_ts: SINCE, last_ts: SINCE + 86400, calls: 2000, failures: 60, refused: 0, exit_unknown: 0, call_sessions: 20,
  failure_share: 0.03, at_least: false, ...values,
})
/** The segments of a model split 3 to 1 between alpha and every other repository: each measure's parts add up to the bar. */
const halves = (row: ModelFigures) => [['/w/alpha', 'alpha', 0.75], ['', null, 0.25]].map(([repo, name, part]) => ({
  repo, name, share: { requests: part, cost_per_request: part, failure_share: part }, of_repo: { requests: repo ? 0.4 : null },
  ...Object.fromEntries((['requests', 'cost_per_request', 'failure_share', 'input_per_request', 'cache_write_per_request',
    'cache_read_per_request', 'unsplit_prompt_per_request', 'output_per_request'] as const)
    .map(key => [key, row[key] == null ? null : (row[key] as number) * (part as number)])),
})) as unknown as RepoSegment[]
const modelRow = (name: string, values: Partial<ModelFigures>, split = true): ModelRow => {
  const row = figures(values)
  return { tool: 'tool-a', model: name, recorded_sessions: 20, helper: false, failing: [], efforts: [], ...row,
    ...(split ? { repos: halves(row) } : {}) }
}
const large = modelRow('model-large', { cost_per_request: 0.4, failure_share: 0.02 })
const small = modelRow('model-small', { requests: 500, cost_per_request: 0.05, failure_share: 0.08, at_least: true })
const modelBody = {
  ...base, card: 'models', view: 'insights.model_report',
  repo_order: [{ repo: '/w/alpha', name: 'alpha', cost_usd: 300 }], repo_others: { repos: 2, cost_usd: 50, requests: 300, sessions: 9 },
  tools: [{ tool: 'tool-a', requests: 1500, sessions: 40, models: [large, small] }],
  summary: { lead: null, not_reported: { cost: [], token_split: [], cache_write: [], thinking: [], reasoning: [], effort: [], model: [], calls: [] } },
  sessions: [], tool_labels: { 'tool-a': 'Tool A' },
} as unknown as ModelBody

const segmentsOf = (host: Element, row: string, col: string) =>
  [...host.querySelectorAll(`[data-row="${row}"] [data-col="${col}"] [data-part]`)].map(part => part.getAttribute('data-part'))
const pick = (host: Element, label: string) =>
  [...host.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find(button => button.textContent === label)!

describe('Model report · a grid per tool, one switch between token kinds and repositories, and a scatter', () => {
  it('says what is measured in one line under the title, with no headline', () => {
    const { host, dispose } = mount(() => <ModelReport {...props(context(ready(modelBody)))} />)
    expect(host.querySelector('[data-finding]')?.textContent).toBe(MODELS_LINE)
    expect(MODELS_LINE.split(/\s+/).length).toBeLessThanOrEqual(30)
    expect(host.querySelector('[data-hero]')).toBeNull()
    dispose()
  })

  it('draws a row per model with every measure written, bars by token kind first', () => {
    const { host, dispose } = mount(() => <ModelReport {...props(context(ready(modelBody)))} />)
    const grid = host.querySelector('[data-grid="models-tool-a"]')!
    expect([...grid.querySelectorAll('[role="row"][data-row]')].map(row => row.getAttribute('data-row'))).toEqual(['model-large', 'model-small'])
    expect([...grid.querySelectorAll('[data-row="model-small"] [data-value]')].map(value => value.textContent))
      .toEqual(['500 requests · 20 sessions', '$0.05', 'at least 8.0% of 2,000 calls', '10 k', 'thinking 3 s'])
    expect(host.querySelector('[data-colour-by]')?.getAttribute('data-colour-by')).toBe('parts')
    expect(host.querySelector('[data-legend="token"]')).not.toBeNull()
    expect(host.querySelector('[data-repo-legend]')).toBeNull()
    expect(segmentsOf(host, 'model-large', 'tokens')).toEqual(['input', 'write', 'read', 'output'])
    expect(segmentsOf(host, 'model-large', 'cost')).toEqual(['cost'])
    // A failure share that is a floor is striped; the thinking column has no bar.
    expect((grid.querySelector('[data-row="model-small"] [data-col="rate"] [data-part]') as HTMLElement).style.background)
      .toContain('repeating-linear-gradient')
    expect(grid.querySelector('[data-row="model-large"] [data-col="thought"] [data-part]')).toBeNull()
    dispose()
  })

  it('switches every split bar to repository segments with one legend, and keeps the choice in the address', () => {
    const navigated: Record<string, unknown>[] = []
    const { host, dispose } = mount(() => <ModelReport {...props(context(ready(modelBody), navigated))} />)
    pick(host, 'Repository').click()
    flush()
    expect(new URLSearchParams(location.search).get('by')).toBe('repo')
    expect(host.querySelector('[data-colour-by]')?.getAttribute('data-colour-by')).toBe('repo')
    expect(host.querySelector('[data-legend="token"]')).toBeNull()
    expect([...host.querySelectorAll('[data-repo-legend] li')].map(item => item.querySelector("[data-legend-name]")!.textContent)).toEqual(['alpha', 'Other repositories'])
    for (const col of ['requests', 'cost', 'rate', 'tokens']) expect(segmentsOf(host, 'model-large', col)).toEqual(['repo:/w/alpha', 'repo:'])
    const parts = [...host.querySelectorAll('[data-row="model-large"] [data-col="cost"] [data-part]')] as HTMLElement[]
    expect(parts.map(part => part.getAttribute('data-repo'))).toEqual(['0', '-1'])
    expect(parts[0].style.background).toContain('var(--color-series-1)')
    expect(parts.map(part => part.style.flexGrow)).toEqual(['75', '25'])
    pick(host, 'Token kind').click()
    flush()
    expect(new URLSearchParams(location.search).get('by')).toBeNull()
    expect(segmentsOf(host, 'model-large', 'tokens')).toEqual(['input', 'write', 'read', 'output'])
    dispose()
  })

  it('opens coloured by repository when the address says by=repo', () => {
    history.replaceState(null, '', '/?screen=insights&view=models&by=repo')
    const { host, dispose } = mount(() => <ModelReport {...props(context(ready(modelBody)))} />)
    expect(host.querySelector('[data-colour-by]')?.getAttribute('data-colour-by')).toBe('repo')
    expect(segmentsOf(host, 'model-small', 'requests')).toEqual(['repo:/w/alpha', 'repo:'])
    dispose()
  })

  it('gives each kind of repository segment a hover that says how the segments add up to the bar', () => {
    history.replaceState(null, '', '/?screen=insights&view=models&by=repo')
    const { host, dispose } = mount(() => <ModelReport {...props(context(ready(modelBody)))} />)
    const hover = (col: string, part: string) => tip(host, `[data-row="model-large"] [data-col="${col}"] [data-part="${part}"]`)
    expect(hover('requests', 'repo:/w/alpha')).toBe('model-large in Tool A, requests — alpha (/w/alpha): 750 · 75% of this bar · ' +
      '40% of alpha own requests. Whole: 1,000 requests · 20 sessions.')
    expect(hover('cost', 'repo:/w/alpha')).toBe('model-large in Tool A, cost per priced request — alpha (/w/alpha): $0.3 · 75% of this ' +
      'bar. A segment is the repository\'s list-price cost divided by all 1,000 priced requests of model-large, so the segments add ' +
      'up to the bar ($0.4).')
    expect(hover('rate', 'repo:')).toBe('model-large in Tool A, failure share — Other repositories (every repository outside the 8 ' +
      'with the highest cost, summed): 0.5% · 25% of this bar. A segment is the repository\'s failed calls divided by all 2,000 ' +
      'calls of model-large, so the segments add up to the bar (2.0%).')
    expect(hover('tokens', 'repo:/w/alpha')).toBe('model-large in Tool A, tokens per request — alpha (/w/alpha): 7.5 k tokens per ' +
      'request · 75% of this bar. input not from cache 75 · cache write 750 · cache read 6.0 k · output 675. Each token kind of a ' +
      'segment is the repository\'s tokens divided by all requests of model-large that report that kind, so the segments add up to ' +
      'the bar (10 k).')
    dispose()
  })

  it('draws the scatter of cost per priced request against failure share, a floor as a hollow dot', () => {
    const { host, dispose } = mount(() => <ModelReport {...props(context(ready(modelBody)))} />)
    const scatter = host.querySelector('[data-scatter="models-tool-a"]')!
    expect([...scatter.querySelectorAll('[data-point]')].map(point => point.getAttribute('data-point'))).toEqual(['model-large', 'model-small'])
    expect(scatter.querySelector('[data-tick="x1"]')?.textContent).toBe('$0.4')
    expect(scatter.querySelector('[data-tick="y1"]')?.textContent).toBe('8.0%')
    expect(scatter.querySelector('[data-point="model-small"] circle title')?.textContent).toBe(scatterHover(small, 'Tool A'))
    expect(scatterHover(small, 'Tool A')).toBe('model-small in Tool A: $0.05 per priced request at list price over 1,000 priced ' +
      'requests; at least 8.0% of 2,000 tool calls marked failed (a floor: hollow dot). A dot is the model\'s whole, not split by repository.')
    expect(scatter.querySelector('[data-point="model-small"] circle')?.getAttribute('class'))
      .not.toBe(scatter.querySelector('[data-point="model-large"] circle')?.getAttribute('class'))
    dispose()
  })

  it('draws without repo_order or segments: no switch, bars by token kind, no scatter for one model', () => {
    const plain = { ...modelBody, repo_order: undefined, repo_others: undefined,
      tools: [{ tool: 'tool-a', requests: 1000, sessions: 20, models: [modelRow('model-large', {}, false)] }] } as unknown as ModelBody
    expect(modelsSplit(plain)).toBe(false)
    history.replaceState(null, '', '/?screen=insights&view=models&by=repo')
    const { host, dispose } = mount(() => <ModelReport {...props(context(ready(plain)))} />)
    expect(host.querySelector('[data-colour-by]')).toBeNull()
    expect(host.querySelector('[data-legend="token"]')).not.toBeNull()
    expect(segmentsOf(host, 'model-large', 'tokens')).toEqual(['input', 'write', 'read', 'output'])
    expect(host.querySelector('[data-scatter]')).toBeNull()
    expect(modelGridRows(plain.tools[0], 'Tool A', 'repo', undefined)[0].cells.cost!.parts.map(part => part.key)).toEqual(['cost'])
    dispose()
  })
})
