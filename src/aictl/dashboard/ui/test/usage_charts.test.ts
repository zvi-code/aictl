// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest'
import { bucketAt, nearestSeries, segmentAt, stepOf } from '../src/ui/chartData'
import { dayTicks, laneDomain, lanePath, laneY, tickIndices, ticksFitting } from '../src/ui/Lanes'
import { assignSlots, colourSlots, resetSeriesColours, SERIES_COLOURS, seriesToken } from '../src/ui/seriesColours'
import { crossBreakdown, type Cross } from '../src/panels/overview/usageSplit'
import { installDom } from './ui/dom'

describe('USAGE-CHARTS-1 · A named thing keeps its colour', () => {
  beforeEach(() => { installDom(); resetSeriesColours() })

  it('gives each shown name its own slot, and keeps it when the order or the set changes', () => {
    const first = assignSlots([], ['opus', 'fable', 'sonnet'])
    expect(first.slots).toEqual([0, 1, 2])
    // Fable is now the largest and sonnet is gone: opus and fable keep their colours, a new name takes a free slot.
    const second = assignSlots(first.saved, ['fable', 'haiku', 'opus'])
    expect(second.slots).toEqual([1, 2, 0])
  })

  it('lets the older name keep a slot two names hold, and moves the newer one', () => {
    const saved = [['a', 0], ['b', 0]] as const
    expect(assignSlots(saved, ['b', 'a']).slots).toEqual([1, 0])
  })

  it('never gives two shown names one slot while a slot is free', () => {
    const names = Array.from({ length: SERIES_COLOURS }, (_, i) => `m${i}`)
    expect(new Set(assignSlots([], names).slots).size).toBe(SERIES_COLOURS)
  })

  it('remembers the colours across page loads, per kind of thing, and gives the folded group the neutral colour', () => {
    expect(colourSlots('model', ['opus', 'fable', null])).toEqual([0, 1, 'other'])
    resetSeriesColours()
    expect(colourSlots('model', ['fable', 'opus'])).toEqual([1, 0])
    expect(colourSlots('project', ['fable'])).toEqual([0])
  })

  it('names one token per slot, a neutral one for Other and the total', () => {
    expect(seriesToken(0, 5)).toBe('--color-series-1')
    expect(seriesToken(undefined, 9)).toBe('--color-series-2')
    expect([seriesToken('other', 0), seriesToken('total', 0)]).toEqual(['--color-series-other', '--color-series-total'])
  })
})

describe('USAGE-CHARTS-2 · What the pointer is on in a bar chart', () => {
  it('finds the bucket from its start up to the next start', () => {
    const xs = [100, 200, 300]
    expect([bucketAt(xs, 99), bucketAt(xs, 100), bucketAt(xs, 199), bucketAt(xs, 250), bucketAt(xs, 900)]).toEqual([null, 0, 0, 1, 2])
    expect(stepOf(xs)).toBe(100)
    expect(stepOf([5])).toBeUndefined()
  })

  it('finds the segment of a stacked bar, skipping hidden and empty series', () => {
    // Running totals: 10, then 10 (nothing), then 25, then 40.
    const tops = [10, 10, 25, 40]
    const shown = [true, true, false, true]
    expect([segmentAt(tops, shown, 5), segmentAt(tops, shown, 12), segmentAt(tops, shown, 39), segmentAt(tops, shown, 41)])
      .toEqual([0, 3, 3, null])
    expect(segmentAt(tops, [true, true, true, true], 12)).toBe(2)
  })

  it('finds the nearest line only within reach', () => {
    expect(nearestSeries([0.98, 0.93, null], [true, true, true], 0.97, 0.02)).toBe(0)
    expect(nearestSeries([0.98, 0.93, null], [false, true, true], 0.97, 0.02)).toBeNull()
  })
})

describe('USAGE-CHARTS-3 · A lane per series, on one scale', () => {
  it('puts the foot of the scale at the bottom of the lane and the top at its top', () => {
    expect([laneY(90, 90, 100), laneY(100, 90, 100), laneY(95, 90, 100), laneY(50, 90, 100)]).toEqual([100, 0, 50, 100])
  })

  it('breaks the line at a gap and draws a lone value as a dot', () => {
    const { line, dots } = lanePath([95, 100, null, 90], 90, 100)
    expect(line).toBe('M125.0 50.0L375.0 0.0')
    expect(dots).toBe('M875.0 100.0h0')
  })

  it('starts the shared scale a round step below the lowest value', () => {
    expect(laneDomain([{ label: 'a', values: [98.2, 99.1] }, { label: 'b', values: [93, null] }], 100)).toEqual([92, 100])
    expect(laneDomain([], 100)).toEqual([0, 100])
  })

  it('names at most eight buckets on the time axis, the first always', () => {
    expect(tickIndices(30)).toEqual([0, 4, 8, 12, 16, 20, 24, 28])
    expect(tickIndices(3)).toEqual([0, 1, 2])
    expect(tickIndices(0)).toEqual([])
  })

  it('names only as many buckets as fit the plot, so a compact plot draws no labels on each other', () => {
    // The cache-share card's compact plot beside its legend is about 75 px wide: seven day names overlapped there.
    const week = Array.from({ length: 7 * 24 }, (_, hour) => Date.UTC(2026, 10, 24) / 1000 + hour * 3600)
    expect(ticksFitting(75)).toBe(1)
    expect(dayTicks(week, ticksFitting(75))).toHaveLength(1)
    expect(dayTicks(week, ticksFitting(200))).toHaveLength(3)
    expect(ticksFitting(2000)).toBe(8)
    // Before the plot is measured (and in jsdom) the axis keeps its most.
    expect(ticksFitting(0)).toBe(8)
  })
})

describe('USAGE-CHARTS-4 · One bar segment, split by the other dimension', () => {
  // Bucket 0: opus in alpha (60) and beta (30), fable in alpha (10); bucket 1: opus in beta (5).
  const cross: Cross = {
    models: ['opus', 'fable'], vendors: ['Anthropic', 'Anthropic'], projects: ['/r/alpha', '/r/beta', null], tools: ['cli'],
    rows: [[0, 0, 0, 0, 60, 6, 0.6], [0, 0, 1, 0, 30, 3, null], [0, 1, 0, 0, 10, 1, 0.1], [0, 1, 2, 0, 4, 1, 0.04], [1, 0, 1, 0, 5, 1, 0.05]],
    folded_projects: 7,
  }

  it('splits a model by project, the largest first, adding up to the model in that bucket', () => {
    expect(crossBreakdown(cross, 'model', 'tokens', 0, 'opus', ['opus', 'fable']))
      .toEqual([{ label: '/r/alpha', value: 60 }, { label: '/r/beta', value: 30 }])
    expect(crossBreakdown(cross, 'model', 'tokens', 0, 'fable', ['opus', 'fable']))
      .toEqual([{ label: '/r/alpha', value: 10 }, { label: 'Other projects (7)', value: 4 }])
  })
  it('filters node project details by the node index, never attributing a legacy tool row to a node', () => {
    const current = { ...cross, nodes: ['example-a', 'example-b'], rows: cross.rows.map((row, i) => [...row, i % 2]) }
    expect(crossBreakdown(current, 'node', 'tokens', 0, 'example-b', current.nodes))
      .toEqual([{ label: '/r/beta', value: 30 }, { label: 'Other projects (7)', value: 4 }])
    expect(crossBreakdown(cross, 'node', 'tokens', 0, 'example-b', current.nodes)).toEqual([])
  })

  it('splits a project by model, and the folded group by what it holds', () => {
    expect(crossBreakdown(cross, 'project', 'tokens', 0, '/r/alpha', ['/r/alpha'])).toEqual([{ label: 'opus', value: 60 }, { label: 'fable', value: 10 }])
    // "Other" is every project not shown: beta and the folded ones.
    expect(crossBreakdown(cross, 'project', 'tokens', 0, null, ['/r/alpha'])).toEqual([{ label: 'opus', value: 30 }, { label: 'fable', value: 4 }])
  })

  it('reads cost and requests, skips a cell with no cost, and gives nothing for a measure it does not hold', () => {
    expect(crossBreakdown(cross, 'model', 'cost', 0, 'opus', ['opus'])).toEqual([{ label: '/r/alpha', value: 0.6 }])
    expect(crossBreakdown(cross, 'vendor', 'requests', 0, 'Anthropic', ['Anthropic']).map(row => row.value)).toEqual([7, 3, 1])
    expect(crossBreakdown(cross, 'model', 'cached_share', 0, 'opus', ['opus'])).toEqual([])
  })
})
