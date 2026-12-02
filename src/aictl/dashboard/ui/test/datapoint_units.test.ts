import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { DATAPOINTS } from '../src/data/datapoints.gen'
import { presentation } from '../src/panels/kinds/model'
import { overviewA } from '../src/panels/overview/a'
import { overviewB, breakdown } from '../src/panels/overview/b'
import { healthPanels } from '../src/panels/health'
import type { PanelContext } from '../src/panels/types'

// The board formats a value by its catalog unit. The catalog once reached the UI only through a store read,
// and a store that had lost rows served 35 of 230 datapoints: a cost read "12,712", a cached share "0.972"
// and a latency legend added percentiles up to "p50 127 k". The units now ship with the build.
const ctx = { metadata: (key: string) => DATAPOINTS[key] } as unknown as PanelContext
const src = fileURLToPath(new URL('../src/', import.meta.url))

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => entry.isDirectory() ? sources(join(dir, entry.name)) :
    /\.tsx?$/.test(entry.name) && !entry.name.endsWith('.gen.ts') ? [join(dir, entry.name)] : [])
}

// A catalog key as the panels name it: `datapoint: 'k'`, `metric(path, 'k'`, `field(path, label, 'k'` or `count(path, label, 'k'`.
const REFERENCE = /(?:datapoint:\s*|metric\([^,()]+,\s*|(?:field|count)\([^,()]+,\s*[^,()]+,\s*)'([a-z][\w]*(?:\.[\w]+)+)'/g
const referenced = new Set(sources(src).flatMap(file => [...readFileSync(file, 'utf8').matchAll(REFERENCE)].map(match => match[1])))
const columns = [...overviewA, ...overviewB, ...healthPanels].flatMap(def => def.columns)
const kpis = ['running', 'messages', 'tokens', 'cached_share', 'cost_usd', 'tool_calls', 'failures', 'loops', 'fail_rate']

describe('DATAPOINT-UNITS · every number the board shows carries its unit', () => {
  it('finds the references it checks', () => {
    expect(referenced.size).toBeGreaterThan(50)
    expect(referenced).toContain('board.kpi.cost_usd')
    expect(referenced).toContain('overview.mem_mb')
  })

  it('defines every datapoint a board panel references, with a unit, in the catalog the build ships', () => {
    const keys = [...referenced, ...columns.flatMap(column => column.datapoint ? [column.datapoint] : []),
      ...Object.values(breakdown).flat().flatMap(column => column.datapoint ? [column.datapoint] : []),
      ...kpis.map(key => `board.kpi.${key}`)]
    expect(keys.filter(key => !DATAPOINTS[key]?.unit)).toEqual([])
  })

  it('formats the tiles the review found bare: money, shares, failure rate, memory', () => {
    const show = (datapoint: string, value: number, scale?: number) => presentation(ctx, { path: 'x', datapoint, scale }).format(value)
    expect(show('board.kpi.cost_usd', 12712)).toMatch(/^\$12,712/)
    expect(show('board.kpi.cached_share', 0.972)).toBe('97.2%')
    expect(show('board.kpi.fail_rate', 0.0154)).toMatch(/^1\.5\d?%$/)
    expect(show('overview.mem_mb', 16.6 * 1024, 1048576)).toMatch(/GB$/)
    expect(show('procs.tool.mem_rss', 512, 1048576)).toMatch(/MB$/)
    expect(show('board.latency.reply', 127_000, 0.001)).not.toMatch(/^\d+(\.\d+)?$/)
  })

  it('never sums a rate, a percentile or a sample in a legend', () => {
    const averaged = ['board.series.cache_rate', 'board.latency.reply', 'board.latency.tool', 'board.latency.turn',
      'overview.mem_mb', 'overview.cpu', 'procs.tool.mem_rss', 'memory.growth_chart', 'board.kpi.cached_share']
    expect(averaged.map(datapoint => presentation(ctx, { path: 'x', datapoint }).aggregate)).toEqual(averaged.map(() => 'mean'))
    const rates = new Set(['percent', 'ratio', 'seconds', 'bytes', 'rate_bps'])
    expect(Object.entries(DATAPOINTS).filter(([, entry]) => rates.has(entry.unit) && entry.aggregate !== 'mean')).toEqual([])
    // A column with no catalog entry has no known unit: it is averaged, never added up.
    expect(presentation(ctx, { path: 'p50' }).aggregate).toBe('mean')
  })

  it('adds up counts, tokens and money', () => {
    expect(['board.kpi.cost_usd', 'board.kpi.tokens', 'board.series.messages'].map(datapoint =>
      presentation(ctx, { path: 'x', datapoint }).aggregate)).toEqual(['sum', 'sum', 'sum'])
  })
})
