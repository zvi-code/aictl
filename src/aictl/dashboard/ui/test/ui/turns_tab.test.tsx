// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest'
import type { DetailAgent } from '../../src/data/contract.gen'
import type { TabProps } from '../../src/drawer/shared'
import Turns from '../../src/drawer/tabs/Turns'
import { numberedTurns } from '../../src/drawer/turnModel'
import { wallTimes } from '../../src/drawer/turnTimeModel'
import type { DrawerProps } from '../../src/shell/drawerTypes'
import { bodyRows, installDom, layoutHeaders, mount } from './dom'

const cells = (row: Element) => Array.from(row.querySelectorAll('td')).map(td => td.textContent)
const heads = (host: Element) => Array.from(host.querySelectorAll('thead th')).map(th => th.textContent?.replace(/\s*↕$/, '').trim())

const base = new Date(2026, 10, 16, 14, 51, 0).getTime() / 1000
const long = 'answering your 4 questions: for now, either the database takes care of writing to a new location, or we use fork so the freeze happens on the source'
const turn = (extra: object) => ({ ts: base, text: 'prompt', tools: 3, model: 'gemini-4-argon', input: 4833, output: 582, cache_read: 142453, cache_write: 0,
  cost_usd: 0.029731, subagent_calls: 0, reply_ms: 15733, ...extra })
const detail = { agent: { id: 's', msgs: { user: 7 } }, turns: [turn({ ts: base + 40, text: long, cost_usd: 8.744495, subagent_calls: 155, reply_ms: 2468517 }),
  turn({ ts: base + 20, reply_ms: null, cost_usd: null })] } as unknown as DetailAgent
const props = (data: DetailAgent) => ({ shell: { ctx: { copy() {}, scope: () => 'local', nodeId: () => null } } as unknown as DrawerProps,
  entry: { type: 'agent', id: 's', tab: 'turns' }, detail: Object.assign(() => ({ data, status: 'ready' as const, error: null }), { retry() {} }),
  agent: () => data.agent, runtime: () => undefined, session: () => 's' } as unknown as TabProps)

beforeEach(() => { installDom(); layoutHeaders() })

describe('DRW-TN-01 · The Turns tab', () => {
  it('numbers the turns, counted back from the total of the session when only the newest are listed', () => {
    expect(numberedTurns([{}, {}], 7)?.map(row => row.n)).toEqual([7, 6])
    expect(numberedTurns([{}, {}], undefined)?.map(row => row.n)).toEqual([2, 1])
    expect(numberedTurns(null, 3)).toBeUndefined()
  })

  it('shows the turn number, the time to the second, the summed model time as a duration and the subagent model calls', () => {
    const { host, dispose } = mount(() => <Turns {...props(detail)} />)
    expect(heads(host).slice(0, 8)).toEqual(['Turn', 'Time', 'Prompt', 'Model', 'Wall time', 'Model time, summed across agents',
      'Subagent model calls', 'Tool calls'])
    const rows = bodyRows(host).map(cells)
    expect(rows[0].slice(0, 2)[0]).toBe('7')
    expect(rows[0][1]).toMatch(/:40$/)
    expect(rows[0].slice(3, 7)).toEqual(['gemini-4-argon', 'n/aNot available from this source', '41 min', '155'])
    expect(rows[1].at(-1)).toBe('n/aNot available from this source')
    expect(rows[1][5]).toBe('n/aNot available from this source')
    expect(rows[0].at(-1)).toBe('$8.74')
    dispose()
  })

  it('gives the whole prompt and the whole model name on hover', () => {
    const { host, dispose } = mount(() => <Turns {...props(detail)} />)
    const first = bodyRows(host)[0]
    expect(first.querySelector('td[data-col="text"]')?.getAttribute('title')).toBe(long)
    expect(first.querySelector('td[data-col="model"]')?.getAttribute('title')).toBe('gemini-4-argon')
    dispose()
  })
})

// A Copilot CLI session of 16 h: the turn's model requests, of the main agent and its subagents, add up to 2 d 5 h.
describe('DRW-TN-02 · A turn takes its wall time', () => {
  const day = turn({ ts: base, reply_ms: (2 * 24 + 5) * 3600_000, subagent_calls: 11418 })
  const session = { agent: { id: 's', msgs: { user: 1 }, started_at: base, ended_at: base + 16 * 3600 }, turns: [day] } as unknown as DetailAgent

  it('measures each turn to the next prompt, and the newest to the end of the session', () => {
    expect([...wallTimes([{ ts: 50 }, { ts: 20 }, { ts: 10 }], 80)]).toEqual([[10, 10_000], [20, 30_000], [50, 30_000]])
    expect([...wallTimes([{ ts: 50 }], null)]).toEqual([])
  })

  it('shows 16 h of wall time, and labels the summed model time and the subagent model calls as such', () => {
    const { host, dispose } = mount(() => <Turns {...props(session)} />)
    const row = bodyRows(host)[0]
    expect(row.querySelector('td[data-col="wall_ms"]')?.textContent).toBe('16 h')
    expect(row.querySelector('td[data-col="wall_ms"]')?.getAttribute('title')).toMatch(/to the end of the session$/)
    expect(heads(host)).toContain('Model time, summed across agents')
    expect(heads(host)).not.toContain('Reply time')
    expect(heads(host)).not.toContain('Subagent calls')
    dispose()
  })

  it('gives the token parts a legend with their totals', () => {
    const { host, dispose } = mount(() => <Turns {...props(detail)} />)
    const chart = host.querySelector('[data-chart="turn-tokens"]')!
    expect(chart.querySelector('[aria-label$="legend"]')?.textContent).toBe('Input 9.7 kOutput 1.2 kCache read 285 kCache write 0')
    expect(Array.from(chart.querySelectorAll('li[data-row] button[data-open]')).map(button => button.textContent)).toEqual(['Turn 7', 'Turn 6'])
    dispose()
  })
})
