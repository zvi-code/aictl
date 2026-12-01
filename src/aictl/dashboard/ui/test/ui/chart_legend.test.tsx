// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest'
import { Chart } from '../../src/ui/Chart'
import { installDom, mount } from './dom'

beforeEach(() => { installDom() })

// The Health trend legends read one bucket's values with nothing to say so ("Rows dropped 38,970" beside a window
// total of 39,466), and a node series was a bare "[0]" that led nowhere.
describe('a chart legend', () => {
  it('says which bucket its values are of, and opens what a series names', () => {
    const opened: string[] = []
    const { host, dispose } = mount(() => <Chart label="Rows" description="Rows per second" xAxis="time"
      series={[{ label: '[0] mac', color: 0, open: { label: 'View node [0] ([0] mac)', run: () => opened.push('mac') } },
        { label: 'Rows dropped', color: 1 }]}
      points={[{ x: 0, values: [1, 2] }]} readout={['1/s', '38,970']} readoutAt="At Nov 30, 14:00 – 14:06" />)
    const items = [...host.querySelectorAll('ul[aria-label="Chart series"] > li')]
    expect(items[0].textContent).toBe('At Nov 30, 14:00 – 14:06')
    expect(items[2].textContent).toBe('Rows dropped38,970')
    const open = items[1].querySelector<HTMLButtonElement>('button[aria-label="View node [0] ([0] mac)"]')!
    open.click()
    expect(opened).toEqual(['mac'])
    expect(items[2].querySelector('button')).toBeNull()
    dispose()
  })
})
