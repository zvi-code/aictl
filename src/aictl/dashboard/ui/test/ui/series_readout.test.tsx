// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flush } from 'solid-js'
import { SeriesView } from '../../src/panels/kinds/Series'
import type { PanelProps, Read } from '../../src/panels/types'
import { installDom, key, mount } from './dom'

vi.mock('uplot', () => ({ default: class { setSize() {} setData() {} setSeries() {} redraw() {} destroy() {} } }))
vi.mock('uplot/dist/uPlot.min.css', () => ({}))

const units: Record<string, string> = { failed: 'count', share: 'ratio', opus: 'ratio', a: 'tokens', b: 'tokens' }
const ctx = {
  metadata: (path: string) => ({ unit: units[path] }),
  board: () => ({ bucket_s: 3600 }),
  select: () => {}, refresh: () => {},
} as unknown as PanelProps['ctx']
const panel = { ctx, def: { title: 'Failures', empty: 'none' } } as unknown as PanelProps
const ready = (value: unknown): Read => ({ state: 'ready', value })

beforeEach(() => installDom())

function view() {
  const source = ready({ failed: [2, 215, 0], share: [0.5, 0.7, null] })
  return mount(() => <SeriesView panel={panel} select time
    columns={() => [{ path: 'failed', label: 'Tool failures' }, { path: 'share', label: 'Share' }]}
    source={() => source} axis={() => ready([3600, 7200, 10800])} description="Failures" />)
}
const readout = (host: Element) => host.querySelector('[class*="chartTools"] > span')!.textContent
// The value of each series is in the legend, beside its colour.
const legend = (host: Element) => Array.from(host.querySelectorAll('figure li')).map(li => li.textContent)

describe('SERIES-READOUT · the values a chart shows in its legend', () => {
  it('shows the range total, not the oldest bucket, until a bucket is picked', () => {
    const { host, dispose } = view()
    expect(readout(host)).toBe('Range')
    expect(legend(host)).toEqual(['Tool failures217', 'Share60% avg'])
    dispose()
  })

  it('keeps range values stable while the floating inspector follows the keyboard and hides zero series', () => {
    const { host, dispose } = view()
    const bucket = host.querySelector<HTMLElement>('[aria-label="Inspect Failures buckets"]')!
    bucket.focus(); flush()
    const tip = () => host.querySelector(`[id="${bucket.getAttribute('aria-describedby')}"]`)!
    expect(tip().querySelector('[data-tip-series="Tool failures"]')!.textContent).toContain('2')
    key(bucket, 'ArrowRight'); flush()
    expect(readout(host)).toBe('Range')
    expect(tip().querySelector('[data-tip-series="Tool failures"]')!.textContent).toContain('215')
    key(bucket, 'ArrowRight'); flush()
    expect(tip().querySelectorAll('[data-tip-series]')).toHaveLength(0)
    key(bucket, 'Escape'); flush()
    expect(tip().hasAttribute('data-open')).toBe(false)
    expect(legend(host)).toEqual(['Tool failures217', 'Share60% avg'])
    dispose()
  })
})

describe('SERIES-READOUT · stacked bars and lanes', () => {
  it('gives each part of a stack its share of the total in the legend, and the total above it', () => {
    const source = ready({ a: [30, 10], b: [10, 50] })
    const { host, dispose } = mount(() => <SeriesView panel={panel} select time stack
      columns={() => [{ path: 'a', label: 'Opus' }, { path: 'b', label: 'Fable' }]}
      source={() => source} axis={() => ready([3600, 7200])} description="Tokens" />)
    expect(readout(host)).toBe('Range · Total 100')
    expect(legend(host)).toEqual(['Opus40 · 40%', 'Fable60 · 60%'])
    dispose()
  })

  it('draws a rate as one lane per series, each with its own reading, on one scale', () => {
    const source = ready({ share: [0.98, 0.99, null], opus: [0.93, null, 0.95] })
    const { host, dispose } = mount(() => <SeriesView panel={panel} select time lanes
      columns={() => [{ path: 'share', label: 'All input' }, { path: 'opus', label: 'Opus' }]}
      source={() => source} axis={() => ready([3600, 7200, 10800])} description="Cache hit rate" />)
    expect(Array.from(host.querySelectorAll('[data-lane]')).map(li => li.textContent)).toEqual(['All input98.5% avg', 'Opus94% avg'])
    // A line and a layer of lone dots per lane; Opus has a gap, so its two values are dots.
    // The scale runs from 92 % (y 100) to 100 % (y 0): 98 % is at 25, 93 % at 87.5.
    const paths = Array.from(host.querySelectorAll('svg[viewBox="0 0 1000 100"] path')).map(path => path.getAttribute('d'))
    expect(paths).toEqual(['M166.7 25.0L500.0 12.5', '', '', 'M166.7 87.5h0M833.3 62.5h0'])
    expect(host.textContent).toContain('One scale: 92% at the foot of a row, 100% at its top.')
    dispose()
  })

  it('shows in its tooltip the bucket under the pointer, and follows the pointer to the next one', () => {
    const source = ready({ share: [0.98, 0.99, null], opus: [0.93, null, 0.95] })
    const { host, dispose } = mount(() => <SeriesView panel={panel} select time lanes
      columns={() => [{ path: 'share', label: 'All input' }, { path: 'opus', label: 'Opus' }]}
      source={() => source} axis={() => ready([3600, 7200, 10800])} description="Cache hit rate" />)
    const plots = host.querySelector<HTMLElement>('[class*="plots"]')!
    plots.getBoundingClientRect = () => ({ left: 0, top: 0, width: 300, height: 100, right: 300, bottom: 100, x: 0, y: 0, toJSON: () => ({}) })
    const point = (x: number) => { plots.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: x, clientY: 10 })); flush() }
    const tip = () => Array.from(host.querySelectorAll('[data-chart-tip] [data-tip-series]')).map(row => row.textContent)
    point(50)
    expect(tip()).toEqual(['All input98%', 'Opus93%'])
    point(150)
    expect(tip()).toEqual(['All input99%'])
    point(250)
    expect(tip()).toEqual(['Opus95%'])
    dispose()
  })
})

