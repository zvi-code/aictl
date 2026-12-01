// @vitest-environment jsdom
// How the Insights charts draw their marks: bars on one linear scale share one track (the columns are set once on the
// list and every row takes them by subgrid), a segment too narrow for its value writes none and never a cut one, a
// legend carries its figures, names are told apart and readable, a sortable grid sorts, a scatter writes the names
// that fit, and a flow band points the way it goes.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { flush } from 'solid-js'
import { beforeEach, describe, expect, it } from 'vitest'
import { Bars, LABELLED, segmentLabel, type BarRow } from '../../src/panels/insights/Bars'
import { BarGrid, nextSort, sortRows, type GridColumn, type GridRow } from '../../src/panels/insights/charts/BarGrid'
import { arrowhead, FlowDiagram } from '../../src/panels/insights/charts/FlowDiagram'
import { placeLabels } from '../../src/panels/insights/charts/Scatter'
import { pauseCallRows } from '../../src/panels/insights/costModel'
import type { PauseBody } from '../../src/panels/insights/insightsModel'
import { REST_COLUMN } from '../../src/panels/insights/flowsModel'
import { sessionsText } from '../../src/panels/insights/InsightCard'
import { Legend } from '../../src/panels/insights/Legend'
import { mcpToolLabel, serverName, type McpBody } from '../../src/panels/insights/mcpModel'
import { OTHER_REPOS, repoLegend, repoName } from '../../src/panels/insights/repoSplit'
import { summedLegend } from '../../src/panels/insights/tones'
import { distinctRepos } from '../../src/panels/insights/workModel'
import { installDom, mount } from './dom'

beforeEach(() => { installDom(); history.replaceState(null, '', '/?screen=insights&range=all') })

const SRC = join(__dirname, '../../src')
const css = (path: string) => readFileSync(join(SRC, path), 'utf8')
/** The bodies of a stylesheet's rules for `selector` outside any media query, in their order ('' when there is none). */
function rule(text: string, selector: string) {
  const flat = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/@media[^{]*\{(?:[^{}]*\{[^}]*\})*[^}]*\}/g, '')
  return flat.split('}').filter(part => part.split('{')[0].split(',').map(name => name.trim()).includes(selector))
    .map(part => part.slice(part.indexOf('{') + 1)).join('\n')
}
/** The value a property ends with over the rules of `selector`: the last one declared wins. */
const last = (body: string, property: string) => [...body.matchAll(new RegExp(`(?:^|[;\\s])${property}:\\s*([^;]+);`, 'g'))].at(-1)?.[1].trim()

describe('INS-MARK · bars that claim one scale share one track', () => {
  // [stylesheet, the list that sets the columns, the rows that take them]
  const LISTS: [string, string, string[]][] = [
    ['panels/insights/Bars.module.css', '.rows', ['.row']],
    ['panels/insights/FlowsBars.module.css', '.rows', ['.row']],
    ['panels/insights/charts/Charts.module.css', '.paired', ['.pairedRow']],
    ['panels/insights/charts/Charts.module.css', '.strip', ['.stripRow']],
    ['panels/insights/charts/PercentileStrip.module.css', '.rows', ['.row', '.scale']],
    ['panels/insights/Work.module.css', '.list', ['.list > li', '.list > li > span', '.hit', '.tracks']],
  ]
  it.each(LISTS)('%s: %s sets the columns once and its rows take them by subgrid', (path, list, rows) => {
    const text = css(path)
    expect(rule(text, list)).toMatch(/grid-template-columns:\s*(?!subgrid)[^;]+;/)
    for (const row of rows) {
      const body = rule(text, row)
      expect(body, row).toMatch(/grid-template-columns:\s*subgrid/)
      expect(body.match(/grid-template-columns/g), row).toHaveLength(1)
    }
  })

  it('draws every row of a shared-scale chart in the same lane, its length the row\'s share of the largest', () => {
    const row = (key: string, value: number): BarRow => ({ key, label: key === 'a' ? 'a very long name of a tool' : key, total: String(value),
      parts: [{ key: 'p', label: 'p', value, text: String(value), hover: `${key}: ${value}`, tone: 'measure' }] })
    const { host, dispose } = mount(() => <Bars name="s" title="S" axis="calls" rows={[row('a', 40), row('b', 10)]} />)
    const rows = [...host.querySelectorAll('[data-row]')]
    // One lane element per row, each a cell of the list's grid, the bar inside it a share of the lane.
    expect(rows.map(item => item.querySelectorAll('[data-lane]').length)).toEqual([1, 1])
    expect(rows.map(item => (item.querySelector('[data-lane] > span') as HTMLElement).style.inlineSize)).toEqual(['100.00%', '25.00%'])
    dispose()
  })
})

describe('INS-MARK · a segment writes its value only where it fits', () => {
  it('writes nothing under the threshold or under the room its text needs, and the whole text otherwise', () => {
    expect(segmentLabel(LABELLED - 0.001, '5')).toBe('')
    expect(segmentLabel(LABELLED, '5')).toBe('5')
    expect(segmentLabel(0.15, '1,234,567 calls')).toBe('')
    expect(segmentLabel(0.6, '1,234,567 calls')).toBe('1,234,567 calls')
  })

  it('renders no text in a segment under the threshold, the full value in the others, and the value in every hover', () => {
    const parts = [60, 30, 6, 4].map((value, i) => ({ key: `p${i}`, label: `p${i}`, value, text: `${value} sessions`, hover: `${value} sessions`,
      tone: (['measure', 'measureLight', 'failed', 'none'] as const)[i] }))
    const { host, dispose } = mount(() => <Bars name="t" title="T" axis="sessions" scale="whole"
      rows={[{ key: 'r', label: 'r', parts, total: '100 sessions' }]} />)
    const written = [...host.querySelectorAll('[data-part]')].map(part => part.querySelector('[data-part-text]')!.textContent)
    expect(written).toEqual(['60 sessions', '30 sessions', '', ''])
    // A written label is never shortened: it is the part's whole text.
    for (const [i, text] of written.entries()) if (text) expect(text).toBe(parts[i].text)
    expect([...host.querySelectorAll('[data-part] [role="tooltip"]')].map(tip => tip.textContent)).toEqual(parts.map(part => part.hover))
    // The stylesheet moves a text wider than its segment out of view; it never cuts it with an ellipsis.
    expect(rule(css('panels/insights/Bars.module.css'), '.partText')).not.toContain('ellipsis')
    dispose()
  })

  it('gives a segment, a tick and a heat cell a hit target larger than the mark', () => {
    expect(rule(css('panels/insights/Bars.module.css'), '.partButton::before')).toMatch(/inset:\s*calc\(-1/)
    expect(rule(css('panels/insights/FlowsBars.module.css'), '.hit::before')).toMatch(/inset:\s*calc\(-1/)
    expect(css('panels/insights/charts/HeatGrid.tsx')).toContain('<Tooltip class={styles.hit}')
    expect(css('panels/insights/FlowsBars.tsx')).not.toMatch(/<title>/)
  })
})

describe('INS-MARK · a legend carries the figures it stands for', () => {
  it('writes each item\'s value after its name, with its hover', () => {
    const items = summedLegend([{ label: 'Succeeded', tone: 'measure' }, { label: 'Failed', tone: 'failed' }],
      [{ tone: 'measure', value: 7 }, { tone: 'failed', value: 2 }, { tone: 'measure', value: 3 }, { tone: 'failed', value: 4, repo: 0 }],
      value => `${value} calls`)
    const { host, dispose } = mount(() => <Legend label="L" items={items} data="calls" />)
    const rows = [...host.querySelectorAll('[data-legend="calls"] [data-legend-item]')]
    expect(rows.map(row => [row.querySelector('[data-legend-name]')!.textContent, row.querySelector('[data-legend-value]')!.textContent,
      row.querySelector('[data-tone]')!.getAttribute('data-tone')])).toEqual([['Succeeded', '10 calls', 'measure'], ['Failed', '2 calls', 'failed']])
    expect(rows[0].getAttribute('title')).toBe('Succeeded: 10 calls, summed over every bar drawn')
    dispose()
  })

  it('writes a repository\'s cost after its name and its cost, requests and sessions in its hover; the others summed', () => {
    const order = [{ repo: '/a/app', name: 'app', cost_usd: 90, requests: 1200, sessions: 1 },
      { repo: '/b/docs', name: 'docs', cost_usd: 30, requests: 300, sessions: 4 }]
    const legend = repoLegend({ repo_order: order, repo_others: { repos: 2, cost_usd: 5, requests: 50, sessions: 3 } })
    expect(legend.map(item => [item.label, item.value])).toEqual([['app', '$90.00'], ['docs', '$30.00'], [OTHER_REPOS, '$5.00']])
    expect(legend[0].title.split('\n')[1]).toBe('$90.00 at list price · 1,200 requests · 1 session')
    expect(legend[2].title.split('\n')[1]).toBe('$5.00 at list price · 50 requests · 3 sessions')
  })
})

describe('INS-MARK · names are told apart and readable', () => {
  it('adds the parent folder to two repositories of the same name, on the legend and in the work views', () => {
    const order = [{ repo: '/work/app', name: 'app' }, { repo: '/scratch/app', name: 'app' }, { repo: '/work/docs', name: 'docs' }]
    expect(order.map(item => repoName(order, item.repo))).toEqual(['work/app', 'scratch/app', 'docs'])
    const body = distinctRepos({ repos: [{ repo: '/work/app', name: 'app' }, { repo: '/scratch/app', name: 'app' }, { repo: '/w/docs', name: 'docs' }] })
    expect(body.repos.map(repo => repo.name)).toEqual(['work/app', 'scratch/app', 'docs'])
  })

  it('names an MCP server known only by its id with the tools it was called for', () => {
    const id = '0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0'
    const body = { servers: [{ server: id, calls_by_tool: [{ tool_name: 'search', calls: 3 }, { tool_name: 'fetch', calls: 9 }, { tool_name: 'x', calls: 1 }] }],
      small_servers: [] } as unknown as McpBody
    expect(serverName(body, id)).toBe('server id 0f1e2d3c (fetch, search)')
    expect(serverName(body, 'github')).toBe('github')
    expect(mcpToolLabel(`mcp__${id}__search`)).toContain('server id 0f1e2d3c')
  })

  it('names the summed column of the next-step matrix by what it sums', () => {
    expect(REST_COLUMN).toBe('all other steps')
  })

  it('says how many sessions a card lists, of how many, and by what', () => {
    expect(sessionsText({ sessions: [1, 2, 3], summary: { sessions: 118 } }, 'by cost')).toBe('Top 3 of 118 sessions, by cost')
    expect(sessionsText({ sessions: [1], summary: { sessions: 1 } }, 'by cost')).toBe('1 session')
    expect(sessionsText({ sessions: [1, 2] }, 'by cost', false)).toBe('2 sessions, by cost')
  })

  it('keeps a column name of a table whole: it wraps between words, never inside one', () => {
    const text = css('ui/Table.module.css')
    expect(last(rule(text, '.paged th'), 'overflow-wrap')).toBe('normal')
    expect(last(rule(text, '.paged th'), 'word-break')).toBe('normal')
    expect(last(rule(text, '.paged th .sort'), 'overflow-wrap')).toBe('normal')
  })
})

describe('INS-MARK · a grid sorts by a column header', () => {
  const columns: GridColumn[] = [{ id: 'cost', label: 'Cost', scale: '$' }, { id: 'model', label: 'Model', scale: '', text: true }]
  const cell = (length: number, text: string) => ({ length, parts: [], text })
  const rows: GridRow[] = [
    { key: 'a', label: 'alpha', cells: { cost: cell(0.2, '$2'), model: cell(0, 'opus') } },
    { key: 'b', label: 'beta', cells: { cost: cell(1, '$10'), model: cell(0, 'haiku') } },
    { key: 'c', label: 'gamma', cells: { cost: null, model: cell(0, 'sonnet') } },
  ]
  it('orders by a bar column largest first, then smallest first, then the answer\'s order; a row with no figure last', () => {
    let sort = nextSort(null, 'cost')
    expect(sortRows(rows, columns, sort).map(row => row.key)).toEqual(['b', 'a', 'c'])
    sort = nextSort(sort, 'cost')
    expect(sortRows(rows, columns, sort).map(row => row.key)).toEqual(['a', 'b', 'c'])
    sort = nextSort(sort, 'cost')
    expect(sort).toBeNull()
    expect(sortRows(rows, columns, nextSort(null, 'name')).map(row => row.key)).toEqual(['a', 'b', 'c'])
    expect(sortRows(rows, columns, nextSort(null, 'model')).map(row => row.key)).toEqual(['c', 'a', 'b'])
  })

  it('sorts the drawn rows when a header is pressed, and says so to a screen reader', () => {
    const { host, dispose } = mount(() => <BarGrid name="g" label="G" head="Repository" columns={columns} rows={rows} />)
    const order = () => [...host.querySelectorAll('[data-grid="g"] [data-row]')].map(row => row.getAttribute('data-row'))
    const head = host.querySelector<HTMLButtonElement>('[data-sort="cost"]')!
    head.click()
    flush()
    expect(order()).toEqual(['b', 'a', 'c'])
    expect(head.getAttribute('aria-label')).toBe('Sort by Cost, now descending')
    dispose()
  })
})

describe('INS-MARK · a scatter writes the names that fit', () => {
  it('places no two names over each other or over a dot, and none outside the plot', () => {
    const points = Array.from({ length: 12 }, (_, i) => ({ key: `k${i}`, label: `claude-model-${i}`, cx: 100 + (i % 3) * 4, cy: 100 + i * 3 }))
    const placed = placeLabels(points, 56, 496)
    expect(placed.length).toBeGreaterThan(0)
    expect(placed.length).toBeLessThan(points.length)
    const boxes = placed.map(item => {
      const width = points.find(point => point.key === item.key)!.label.length * 6.6
      const x0 = item.anchor === 'start' ? item.x : item.x - width
      return { x0, x1: x0 + width, y0: item.y - 4 - 6.5, y1: item.y - 4 + 6.5 }
    })
    for (const box of boxes) expect(box.x0 >= 56 && box.x1 <= 496).toBe(true)
    for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++) {
      const a = boxes[i], b = boxes[j]
      expect(a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1, `${placed[i].key} / ${placed[j].key}`).toBe(false)
    }
    // Points far apart all get their names.
    expect(placeLabels([{ key: 'a', label: 'a', cx: 100, cy: 50 }, { key: 'b', label: 'b', cx: 300, cy: 200 }])).toHaveLength(2)
  })
})

describe('INS-MARK · a flow band points the way it goes', () => {
  it('ends each band in an arrowhead at its right node', () => {
    expect(arrowhead(100, 20)).toBe('M542,100 L550,110 L542,120 Z')
    // A thin band keeps an arrowhead large enough to see.
    expect(arrowhead(0, 1)).toBe('M542,-3.5 L550,0.5 L542,4.5 Z')
    const { host, dispose } = mount(() => <FlowDiagram name="f" title="F" axis="sessions" leftHead="Last step" rightHead="Ending"
      left={[{ key: 'a', name: 'a', text: '2', hover: 'a' }]} right={[{ key: 'x', name: 'x', text: '2', hover: 'x' }]}
      links={[{ from: 'a', to: 'x', value: 2, hover: 'a to x', colour: 'red' }]} />)
    expect(host.querySelectorAll('[data-band] [data-arrow]')).toHaveLength(1)
    dispose()
  })
})

describe('INS-MARK · the flow diagram shows its figures in the shared tooltip', () => {
  const draw = () => mount(() => <FlowDiagram name="f" title="F" axis="sessions" leftHead="Last step" rightHead="Ending"
    left={[{ key: 'a', name: 'a', text: '2', hover: 'Last step a: 2 of 5 sessions' }]} right={[{ key: 'x', name: 'x', text: '2', hover: 'Ended x: 2 sessions' }]}
    links={[{ from: 'a', to: 'x', value: 2, hover: 'a to x: 2 sessions (40%)', colour: 'red' }]} />)

  it('leaves no SVG title in the drawing and gives each mark a tooltip button with its figures', () => {
    const { host, dispose } = draw()
    expect(host.querySelectorAll('svg title')).toHaveLength(0)
    const marks = [...host.querySelectorAll('[data-mark]')]
    expect(marks.map(mark => mark.getAttribute('data-mark'))).toEqual(['band:a:x', 'left:a', 'right:x'])
    expect(marks[0].querySelector('button')!.getAttribute('aria-label')).toBe('a to x: 2 sessions (40%)')
    expect(marks[0].querySelector('[role="tooltip"]')!.textContent).toBe('a to x: 2 sessions (40%)')
    expect(marks[1].querySelector('[role="tooltip"]')!.textContent).toBe('Last step a: 2 of 5 sessions')
    expect(marks[2].querySelector('[role="tooltip"]')!.textContent).toBe('Ended x: 2 sessions')
    dispose()
  })

  it('cuts a band button to the band, not to its box', () => {
    const { host, dispose } = draw()
    expect((host.querySelector('[data-mark="band:a:x"]') as HTMLElement).style.getPropertyValue('--shape')).toMatch(/^polygon\(/)
    dispose()
  })
})

describe('INS-MARK · the calls still running after a long pause, by cost', () => {
  it('ranks the calls by the cost after the pauses, highest first', () => {
    const body = { cause_tools: [{ tool_name: 'a', cost_usd: 1, pauses: 9 }, { tool_name: 'b', cost_usd: 7, pauses: 1 }, { tool_name: 'c', cost_usd: 3, pauses: 2 }] } as unknown as PauseBody
    expect(pauseCallRows(body, 'tone' as never, tool => tool).map(row => row.toolName)).toEqual(['b', 'c', 'a'])
  })
})
