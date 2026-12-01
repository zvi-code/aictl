// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest'
import { flush } from 'solid-js'
import Evidence from '../../src/drawer/tabs/Evidence'
import { cell, harness, headers } from './drawer_harness'
import { bodyRows, installDom, layoutHeaders, mount } from './dom'

beforeEach(() => { installDom(); layoutHeaders() })

const step = (kind: string, n: number) => ({ step_key: `k${n}`, session_id: 's', kind, source: 'x', tool: 'copilot-cli', ts: 1000 + n, text_status: 'not_reported', phase: null })
const page = (rows: object[], extra: object = {}) => ({ session_id: 'sess-1', rows, has_more: false, offset: 0, limit: 100, ...extra })
const routes = (rows: object[], counts: object) => ({
  '/api/session-evidence': (query: URLSearchParams) => query.get('counts') ? counts : page(rows),
})
const chips = (host: Element) => Array.from(host.querySelectorAll('[aria-label="Steps by kind"] button'))

describe('EVI-UI · Source steps tab', () => {
  it('counts the steps with thousands grouped and offers the kinds the session has as a legend that filters', () => {
    const { tab, asked } = harness(routes([step('round', 1), step('agent_prompt', 2)],
      page([], { total: 12190, kinds: [{ kind: 'round', steps: 12120 }, { kind: 'agent_prompt', steps: 60 }, { kind: 'agent', steps: 10 }] })))
    const { host, dispose } = mount(() => <Evidence {...tab} />)
    expect(host.querySelector('h3')?.textContent).toBe('Source steps · 12,190')
    expect(chips(host).map(chip => chip.textContent)).toEqual(['All kinds 12,190', 'round 12,120', 'agent prompt 60', 'agent 10'])
    expect(chips(host)[0].getAttribute('aria-pressed')).toBe('true')
    expect(host.textContent).toContain('Rows 1–2 of 12,190')
    expect(bodyRows(host).length).toBe(2)
    ;(chips(host)[1] as HTMLElement).click()
    flush()
    expect(chips(host)[1].getAttribute('aria-pressed')).toBe('true')
    expect(asked.some(path => path.includes('kind=round'))).toBe(true)
    expect(host.textContent).toContain('of 12,120')
    dispose()
  })

  // f2cf44a6: "tool call 10,722" of 5,361 tool calls: each call is two steps, the model's request of it and the tool's start.
  it('counts the tool calls once each, with their steps on hover', () => {
    const { tab } = harness(routes([], page([], { total: 10_730, kinds: [{ kind: 'tool_call', steps: 10_722, calls: 5_361 }, { kind: 'round', steps: 8 }] })))
    const { host, dispose } = mount(() => <Evidence {...tab} />)
    expect(chips(host).map(chip => chip.textContent)).toEqual(['All kinds 10,730', 'tool call 5,361 calls', 'round 8'])
    expect(chips(host)[1].getAttribute('title')).toBe("5,361 calls in 10,722 source steps: a call's request and its start")
    dispose()
  })

  it('opens a step from its Step cell, which merges kind and phase with the source on hover, and drops columns no row fills', () => {
    const rows = [
      { ...step('message', 1), phase: 'final_answer', source: 'assistant.message', agent_name: 'writer', name: 'edit', model: 'm1',
        input_tokens: 1200, output_tokens: 34, duration_ms: 1500, ts: 1_800_000_007 },
      { ...step('turn', 2), phase: 'started', source: 'assistant.turn_start', agent_name: 'checker', name: 'view', model: 'm2', ts: 1_800_000_009 },
    ]
    const { tab, opened } = harness(routes(rows, page([], { total: 2, kinds: [] })))
    const { host, dispose } = mount(() => <Evidence {...tab} />)
    // The two steps are a message and a turn: their names are kinds of step, not tools, so no Tool column.
    expect(headers(host)).toEqual(['ts', 'step', 'agent_name', 'model', 'tokens', 'duration_ms'])
    const [first] = bodyRows(host)
    expect(cell(first, 'step')?.textContent).toBe('message · final answer')
    expect(cell(first, 'step')?.getAttribute('title')).toBe('Source: assistant.message')
    expect(cell(first, 'tokens')?.textContent).toBe('1.2 k')
    expect(cell(first, 'tokens')?.getAttribute('title')).toBe('Input 1,200 · output 34 tokens')
    expect(cell(first, 'ts')?.textContent).toMatch(/\d\d:\d\d:\d\d$/)
    ;(cell(first, 'step')?.querySelector('button') as HTMLElement).click()
    flush()
    expect(host.textContent).toContain('Back to source steps')
    expect(opened).toEqual([])
    dispose()
  })

  it('says the steps are not imported when the session has none, not that nothing matched', () => {
    const { tab } = harness(routes([], page([], { total: 0, kinds: [] })))
    const { host, dispose } = mount(() => <Evidence {...tab} />)
    expect(host.textContent).toContain('Source steps are not imported for this session.')
    expect(host.textContent).not.toContain('No matching source steps.')
    dispose()
  })

  it('says nothing matched when the session has steps but the page shows none', () => {
    const { tab } = harness(routes([], page([], { total: 5, kinds: [{ kind: 'round', steps: 5 }] })))
    const { host, dispose } = mount(() => <Evidence {...tab} />)
    expect(host.textContent).toContain('No matching source steps.')
    expect(host.textContent).not.toContain('not imported')
    dispose()
  })
})
