// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { flush } from 'solid-js'
import { beforeEach, describe, expect, it } from 'vitest'
import type { DetailAgent } from '../../src/data/contract.gen'
import type { TabProps } from '../../src/drawer/shared'
import Turns from '../../src/drawer/tabs/Turns'
import { numberedTurns } from '../../src/drawer/turnModel'
import { wallTimes } from '../../src/drawer/turnTimeModel'
import type { DrawerProps } from '../../src/shell/drawerTypes'
import { installDom, layoutHeaders, mount } from './dom'

const block = (host: Element, n: number) => host.querySelector(`li[data-turn="${n}"]`)!

const base = new Date(2026, 10, 16, 14, 51, 0).getTime() / 1000
const long = 'answering your 4 questions: for now, either the database takes care of writing to a new location, or we use fork so the freeze happens on the source'
const turn = (extra: object) => ({ ts: base, text: 'prompt', tools: 3, model: 'gemini-4-argon', input: 4833, output: 582, cache_read: 142453, cache_write: 0,
  cost_usd: 0.029731, subagent_calls: 0, reply_ms: 15733, ...extra })
const detail = { agent: { id: 's', msgs: { user: 7 } }, turns: [turn({ ts: base + 40, text: long, cost_usd: 8.744495, subagent_calls: 155, reply_ms: 2468517 }),
  turn({ ts: base + 20, reply_ms: null, cost_usd: null })] } as unknown as DetailAgent
// The Turns tab reads the session's memory changes beside its turns: these tests have none.
const props = (data: DetailAgent) => ({ shell: { ctx: { copy() {}, scope: () => 'local', nodeId: () => null,
  detail: () => Object.assign(() => undefined, { retry() {} }) } } as unknown as DrawerProps,
  entry: { type: 'agent', id: 's', tab: 'turns' }, detail: Object.assign(() => ({ data, status: 'ready' as const, error: null }), { retry() {} }),
  agent: () => data.agent, runtime: () => undefined, session: () => 's' } as unknown as TabProps)

beforeEach(() => { installDom(); layoutHeaders() })

describe('DRW-TN-01 · The Turns tab', () => {
  it('numbers the turns, counted back from the total of the session when only the newest are listed', () => {
    expect(numberedTurns([{}, {}], 7)?.map(row => row.n)).toEqual([7, 6])
    expect(numberedTurns([{}, {}], undefined)?.map(row => row.n)).toEqual([2, 1])
    expect(numberedTurns(null, 3)).toBeUndefined()
  })

  it('shows each turn as a block: its number, the time to the second, its model, cost, tools, subagent calls and summed model time', () => {
    const { host, dispose } = mount(() => <Turns {...props(detail)} />)
    expect(Array.from(host.querySelectorAll('li[data-turn] > div > button')).map(button => button.textContent)).toEqual(['Turn 7', 'Turn 6'])
    const newest = block(host, 7).textContent!
    expect(newest).toMatch(/:40/)
    expect(newest).toContain('gemini-4-argon')
    expect(newest).toContain('$8.74')
    expect(newest).toContain('155 subagent model calls')
    expect(newest).toContain('model time 41 min, summed across agents')
    // A turn without a reported cost or model time says nothing of them, rather than "n/a".
    expect(block(host, 6).textContent).not.toMatch(/\$|model time|n\/a/)
    dispose()
  })

  it('gives the whole prompt, two lines of it until a click shows all of it', () => {
    const { host, dispose } = mount(() => <Turns {...props(detail)} />)
    const prompt = block(host, 7).querySelector<HTMLButtonElement>('button[aria-expanded]')!
    expect(prompt.textContent).toBe(long)
    prompt.click()
    flush()
    expect(block(host, 7).querySelector('button[aria-expanded]')?.getAttribute('aria-expanded')).toBe('true')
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
    const wall = Array.from(block(host, 1).querySelectorAll('[title]')).find(node => /to the end of the session$/.test(node.getAttribute('title')!))
    expect(wall?.textContent).toBe('16 h')
    expect(block(host, 1).textContent).toContain('model time 2 d 5 h, summed across agents')
    expect(block(host, 1).textContent).toContain('11,418 subagent model calls')
    expect(host.textContent).not.toContain('Reply time')
    dispose()
  })

  // f2cf44a6: "10 h 3 min from the first prompt to the end" of a session whose header said its first prompt was 10 h 5 min
  // before its end: the newest turn was measured to the process exit, not to the last recorded activity.
  it('measures from the first prompt to the end the header gives', () => {
    const turns = [turn({ ts: base + 3600 }), turn({ ts: base })]
    const data = { agent: { id: 's', msgs: { user: 2 }, started_at: base - 60, ended_at: base + 36_180,
      last_activity_at: base + 36_310 }, turns } as unknown as DetailAgent
    const { host, dispose } = mount(() => <Turns {...props(data)} />)
    expect(host.querySelector('[data-turns-lead]')?.textContent).toContain('10 h 5 min from the first prompt to the end')
    dispose()
  })

  it('gives the token kinds a legend with their totals, on one scale for every turn', () => {
    const { host, dispose } = mount(() => <Turns {...props(detail)} />)
    const legend = host.querySelector('[aria-label="Tokens by kind, all turns"]')!.textContent!
    expect(legend).toContain('Input9,666')
    expect(legend).toContain('Output1,164')
    expect(legend).toContain('Cache read284,906')
    expect(legend).toContain('Cache write0')
    dispose()
  })
})

// The largest turn's bar took the whole row and pushed its "444.6 M tokens" out of the block. jsdom has no layout,
// so the rule itself is checked: the bar sits in a track that shrinks, its figure in a column of its own.
describe('DRW-TN-03 · A turn bar keeps its figure inside the block', () => {
  it('lays the bar and its figure out as a shrinking track and a column of their own', () => {
    const css = readFileSync(resolve(__dirname, '../../src/drawer/steer.module.css'), 'utf8')
    expect(/^\.turnBar \{([^}]*)\}/m.exec(css)?.[1]).toMatch(/grid-template-columns: minmax\(0, 1fr\) auto/)
    const { host, dispose } = mount(() => <Turns {...props(detail)} />)
    expect(block(host, 7).querySelector('[role="img"]')?.parentElement?.parentElement?.className).toMatch(/turnBar/)
    dispose()
  })
})
