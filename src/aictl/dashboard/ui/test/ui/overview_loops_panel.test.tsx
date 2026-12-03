// @vitest-environment jsdom
// Loops: with no loop the panel says so once.
import { createSignal, flush } from 'solid-js'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { loopOptions, workflowSummary } from '../../src/panels/overview/RowSummaries'
import { installDom, layoutHeaders, mount } from './dom'
import { pairs, panel } from './overviewPanel'

beforeEach(() => { installDom(); layoutHeaders() })

describe('Loops', () => {
  it('counts duplicate transport records once without merging different windows, nodes or targets', () => {
    const loop = { agent_id: 'agent', node_id: 'first', pattern: 'view file fails', since_ts: 12 }
    const value = [loop, { ...loop }, { ...loop, since_ts: 13 }, { ...loop, pattern: 'edit fails' }, { ...loop, node_id: 'second' }]
    const { props } = panel('loops', { reads: [{ state: 'ready', value, rowKeys: ['a','b','c','d','e'] }] })
    const rows = loopOptions(props).rows!()
    expect(rows.map(r => r.row)).toEqual([value[0], ...value.slice(2)])
    expect(new Set(rows.map(r => r.id)).size).toBe(4)
  })
  it('draws no zero tiles and no empty day chart when there is no loop', async () => {
    const { props } = panel('loops', {})
    const [rows, setRows] = createSignal<{ id: string; row: Record<string, unknown> }[]>([
      { id: 'a', row: { repeats: 4, tokens: 100, cost_usd: 0.5, since_ts: 1_800_000_000 } }])
    const { host, dispose } = mount(() => <>{loopOptions(props).summary!(rows)}</>)
    // The day chart is loaded on demand.
    await import('../../src/panels/overview/DailySummary'); await new Promise(resolve => setTimeout(resolve, 0)); flush()
    expect(pairs(host, 'Loop summary')[0]).toEqual(['Loops', '1'])
    setRows([]); flush()
    expect(host.textContent).toBe('')
    dispose()
  })
})

describe('Workflows and prompt files', () => {
  it('says it is empty once: no zero tile and no empty bar chart above the table\'s own empty line', () => {
    const [rows, setRows] = createSignal<{ id: string; row: Record<string, unknown> }[]>([{ id: 'a', row: { type: 'prompt' } }])
    const { host, dispose } = mount(() => <>{workflowSummary(rows)}</>)
    expect(host.textContent).toContain('Matching items')
    setRows([]); flush()
    expect(host.textContent).toBe('')
    dispose()
  })
})

vi.mock('../../src/panels/overview/DailySummary', () => ({ default: () => 'day chart' }))
