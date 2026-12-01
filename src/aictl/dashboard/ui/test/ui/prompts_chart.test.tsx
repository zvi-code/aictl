// @vitest-environment jsdom
// Prompts: the chart counts every prompt of the range, not the first page the list holds.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import DailySummary from '../../src/panels/overview/DailySummary'
import { promptCounts } from '../../src/panels/overview/RowSummaries'
import { installDom, mount } from './dom'

vi.mock('uplot', () => ({ default: class { setSize() {} setData() {} setSeries() {} redraw() {} destroy() {} } }))
vi.mock('uplot/dist/uPlot.min.css', () => ({}))

beforeEach(() => installDom())

describe('BRD · Prompts chart', () => {
  it('draws the prompts series of the whole range, where the list holds 100 of 1,625', () => {
    const range = { since: 0, until: 300, bucket_s: 100, bucket_starts: [0, 100, 200] }
    const listed = [{ id: 'a', row: { ts: 10 } }]
    const { host, dispose } = mount(() => <DailySummary label="Prompts in the selected time" rows={listed} path="ts"
      range={range} counts={promptCounts([900, null, 725])} />)
    const values = Array.from(host.querySelectorAll('li')).map(li => li.textContent?.split(': ').at(-1))
    expect(values).toEqual(['900', '0', '725'])
    dispose()
    expect(promptCounts(['x'])).toBeUndefined()
  })
})
