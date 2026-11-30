// @vitest-environment jsdom
import { createSignal, flush } from 'solid-js'
import { beforeEach, describe, expect, it } from 'vitest'
import type { FlowEvent } from '../../src/data/contract.gen'
import { contextGrowth, repeatsOf, scalesOf, tracksOf, turnFacts } from '../../src/drawer/chartModel'
import { chartColumns, FlowChart } from '../../src/drawer/FlowChart'
import { createHover } from '../../src/drawer/FlowParts'
import { flowModel } from '../../src/drawer/flowModel'
import { lanesOf } from '../../src/drawer/diagramModel'
import { rowsOf, stepsOf } from '../../src/drawer/flowSteps'
import { resolveWidths } from '../../src/drawer/flowWidths'
import { installDom, mount } from './dom'

const event = (type: string, ts: number, extra: Partial<FlowEvent> = {}): FlowEvent =>
  ({ type, ts, source: 'store', rt_tokens: null, cum_tokens: null, ...extra })
const tokens = { input: 2, output: 383, cache_read: 225_000, cache_creation: 1_200 }

const events = [
  event('user_message', 100, { step: 1, message: 'Fix the flow chart' }),
  event('api_call', 110, { step: 2, request_n: 8768, model: 'claude-opus-5-5', duration_ms: 6000, tokens, cost_usd: 0.12 }),
  event('tool_use', 110.5, { step: 2, to: 'Bash', params: JSON.stringify({ command: 'cd /Users/zvi/Projects/aictl && python3 scripts/check.py' }),
    target: 'cd /Users/zvi/Projects/aictl && python3 scripts/check.py', duration_ms: 1250, output_bytes: 4096 }),
  event('api_call', 120, { step: 3, request_n: 8769, model: 'claude-opus-5-5', duration_ms: 5000, tokens }),
  event('tool_use', 120.2, { step: 3, to: 'Read', target: '/repo/src/a.ts', duration_ms: 20 }),
  event('api_call', 130, { step: 4, request_n: 8770, model: 'claude-opus-5-5', duration_ms: 4000, tokens, finish_reason: 'end_turn' }),
]

function render(options: { selected?: string; events?: FlowEvent[]; turns?: boolean; diagram?: boolean } = {}) {
  const steps = stepsOf(flowModel(options.events ?? events).events)
  const rows = rowsOf(steps)
  const scales = scalesOf(steps)
  const tracks = tracksOf(steps)
  const columns = chartColumns(scales, tracks.count)
  const picked: string[] = []
  let closed = 0
  const [selected, select] = createSignal(options.selected)
  const view = mount(() => <FlowChart rows={rows} columns={columns} widths={resolveWidths(columns, { widths: {} })} tracks={tracks} scales={scales}
    repeats={repeatsOf(steps)} scopeAgent="" turns={options.turns ? turnFacts(steps) : undefined} growth={contextGrowth(steps)} selected={selected()} select={id => { picked.push(id); select(id) }} hover={createHover()}
    onStart={() => {}} onRange={() => {}} initial={() => 0} toggleSpan={() => {}} toggleRun={() => {}} close={() => { closed++ }}
    moveColumn={() => {}} hideColumn={() => {}} resize={() => {}} diagram={options.diagram ? { lanes: lanesOf(steps) } : undefined} />)
  return { ...view, picked, closed: () => closed, steps }
}

const stepRows = (host: Element) => Array.from(host.querySelectorAll<HTMLButtonElement>('[data-step-row]'))
const key = (target: Element, name: string) => target.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true }))

beforeEach(() => { installDom() })

describe('DRW-FL-15 · The Flow chart', () => {
  it('spends the row on what varies: no running request or step number in the visible text', () => {
    const { host, dispose } = render()
    const rows = stepRows(host)
    expect(rows).toHaveLength(4)
    const text = rows.map(row => row.textContent).join(' | ')
    expect(text).not.toMatch(/req|#\d|8768|8769/)
    expect(rows[1].textContent).toContain('python3 check.py')
    expect(rows[1].textContent).not.toContain('cd /Users')
    dispose()
  })

  it('carries the exact values and the step and request ids on hover and in the accessible name', () => {
    const { host, dispose } = render()
    const round = stepRows(host)[1]
    expect(round.getAttribute('aria-label')).toMatch(/^Step 2, request 8768 at /)
    const bars = Array.from(round.querySelectorAll<HTMLElement>('[data-work]')).map(bar => bar.getAttribute('title')).filter(Boolean)
    expect(bars).toContain('Model reply · claude-opus-5-5 · 6 s · request 8768')
    expect(bars.some(title => /^Bash · python3 check\.py · 1\.3 s$/.test(title!))).toBe(true)
    const titles = Array.from(round.querySelectorAll<HTMLElement>('[title]')).map(node => node.getAttribute('title'))
    expect(titles).toContain('Context 226,202 tokens')
    expect(titles).toContain('Output 383 tokens')
    expect(titles).toContain('Results returned: 4,096 bytes')
    // A call without a reported size says so; it is not drawn as zero.
    const read = stepRows(host)[2]
    expect(read.querySelector('[data-missing]')?.textContent).toBe('not reported')
    dispose()
  })

  it('names each column with its scale, and explains the scale on hover', () => {
    const { host, dispose } = render()
    const heads = Array.from(host.querySelectorAll<HTMLElement>('[title]')).filter(node => node.closest('[class*="chartHeader"]'))
    const names = heads.map(head => head.textContent?.trim()).filter(Boolean)
    expect(names.slice(0, 2)).toEqual(['Time', 'Step'])
    expect(names.some(name => /^Took ≤ /.test(name!))).toBe(true)
    expect(heads.find(head => /^Took/.test(head.textContent ?? ''))?.getAttribute('title')).toMatch(/full width is/)
    dispose()
  })

  it('moves between steps with the arrow keys, opens one with Enter and closes the detail with Escape', () => {
    const { host, dispose, picked, closed } = render()
    const rows = stepRows(host)
    rows[0].focus()
    // With no step open, Escape is not the chart's: it goes on to the drawer.
    expect(key(rows[0], 'Escape')).toBe(true)
    expect(closed()).toBe(0)
    key(rows[0], 'ArrowDown')
    expect(document.activeElement).toBe(rows[1])
    key(rows[1], 'End')
    expect(document.activeElement).toBe(stepRows(host)[3])
    key(document.activeElement!, 'Home')
    expect(document.activeElement).toBe(stepRows(host)[0])
    ;(document.activeElement as HTMLButtonElement).click()
    expect(picked).toEqual(['step:1'])
    flush()
    expect(stepRows(host)[0].getAttribute('aria-pressed')).toBe('true')
    key(stepRows(host)[0], 'Escape')
    expect(closed()).toBe(1)
    dispose()
  })

  it('names the skills a step used as chips, once each, with the evidence on hover', () => {
    const { host, dispose } = render({ events: [
      event('user_message', 100, { step: 1, message: 'Review it' }),
      event('api_call', 110, { step: 2, model: 'm', duration_ms: 6000, tokens }),
      event('tool_use', 110, { step: 2, to: 'skill', params: JSON.stringify({ skill: 'doc-types' }), duration_ms: 260 }),
      event('tool_use', 110, { step: 2, to: 'skill', params: JSON.stringify({ skill: 'work-list' }), duration_ms: 260 }),
      event('skill_event', 110.3, { step: 3, name: 'doc-types', phase: 'invoked', source: 'skill.invoked' }),
      event('skill_event', 110.3, { step: 4, name: 'work-list', phase: 'invoked', source: 'skill.invoked' }),
      event('skill_event', 150, { step: 5, name: 'plain-writing', phase: 'loaded', source: 'session_loaded_files' }),
    ] })
    const rows = stepRows(host)
    // Seven events, three rows: the records of the two calls are in the row of their round.
    expect(rows).toHaveLength(3)
    const chips = Array.from(rows[1].querySelectorAll<HTMLElement>('[data-skill]'))
    expect(chips.map(chip => chip.textContent)).toEqual(['doc-types', 'work-list'])
    expect(chips[0].getAttribute('title')).toBe('Skill doc-types\nThe model called the Skill tool (260 ms).\nInvoked: source skill.invoked.')
    expect(rows[1].getAttribute('aria-label')).toContain('Skills doc-types, work-list')
    // A skill with no call keeps its row and says what the store holds for it.
    expect(rows[2].textContent).toContain('plain-writing')
    expect(rows[2].textContent).toContain('loaded')
    dispose()
  })

  it('heads each turn with its prompt and what the turn did, and marks what a request added to the context', () => {
    const { host, dispose, picked } = render({ turns: true, events: [
      ...events.slice(0, 3),
      event('api_call', 120, { step: 3, request_n: 8769, model: 'claude-opus-5-5', duration_ms: 5000, tokens: { ...tokens, cache_read: 300_000 }, cost_usd: 0.03 }),
    ] })
    const head = host.querySelector<HTMLButtonElement>('[data-turn-row]')!
    expect(head.textContent).toContain('Turn 1')
    expect(head.textContent).toContain('Fix the flow chart')
    expect(head.textContent).toContain('20 s · 2 requests · 1 tool call · $0.15')
    head.click()
    expect(picked).toEqual(['step:1'])
    // The first request has nothing before it; the second added 75,000 tokens.
    const rows = stepRows(host)
    expect(rows[1].querySelector('[data-added]')).toBeNull()
    expect(rows[2].querySelector('[data-added]')).not.toBeNull()
    const titles = Array.from(rows[2].querySelectorAll<HTMLElement>('[title]')).map(node => node.getAttribute('title'))
    expect(titles).toContain('Context 301,202 tokens; 75,000 more than the request before it')
    dispose()
  })
})

describe('DRW-FL-21 · The Flow diagram rows', () => {
  const texts = (host: Element, selector: string) => Array.from(host.querySelectorAll<HTMLElement>(selector)).map(item => item.textContent?.replace(/\s+/g, ' ').trim())

  it('heads the diagram with a lane per actor, each named with what a box in it is, and no column of the table', () => {
    const { host, dispose } = render({ diagram: true })
    expect(texts(host, '[data-lane-head]')).toEqual([
      'Personprompts and replies', 'Modeltime each request took', 'Commandsshell commands it ran', 'Read and searchfiles it read or searched'])
    expect(host.querySelector('[data-diagram-head]')?.textContent).toContain('Step took')
    expect(host.querySelector('[class*="chartHeader"]')).toBeNull()
    expect(render().host.querySelector('[class*="chartHeader"]')).not.toBeNull()
    dispose()
  })

  it('draws each step as boxes in the lanes of who acted and what was called, with one arrow line between them', () => {
    const { host, dispose } = render({ diagram: true })
    const rows = Array.from(host.querySelectorAll<HTMLElement>('[data-diagram-row]'))
    expect(rows).toHaveLength(4)
    const drawn = (row: Element) => Array.from(row.querySelectorAll<HTMLElement>('[data-node]')).map(node => [node.dataset.node, node.dataset.role, node.textContent, node.dataset.arrow ?? ''])
    // The prompt: the person's box, and the arrow ends on the model's line.
    expect(drawn(rows[0])[0].slice(0, 2)).toEqual(['person', 'actor'])
    // A command over a second writes its time; the arrow reaches it from the model, before it in the row.
    expect(drawn(rows[1])).toEqual([['model', 'actor', 'claude-opus-5-56 s', ''], ['run', 'target', 'python3 check.py1.3 s', 'start']])
    // A read of 20 ms says what was read, and its time only on hover.
    expect(drawn(rows[2])).toEqual([['model', 'actor', '5 s', ''], ['read', 'target', 'Read a.ts', 'start']])
    expect(rows[2].querySelector('[data-node=read]')?.getAttribute('title')).toBe('Read and search · Read a.ts · took 20 ms')
    // The reply goes back to the person: the head is on the end side of that box.
    expect(drawn(rows[3])).toEqual([['person', 'target', 'Reply', 'end'], ['model', 'actor', '4 s', '']])
    for (const row of rows) expect(row.querySelectorAll('[data-edge]'), row.textContent ?? '').toHaveLength(1)
    // No bare multiplier and no running number anywhere in the diagram.
    expect(rows.map(row => row.textContent).join(' ')).not.toMatch(/×|8768|8769/)
    dispose()
  })

  it('lets only the last box of a row run over the lanes after it', () => {
    const { host, dispose } = render({ diagram: true })
    const rows = Array.from(host.querySelectorAll<HTMLElement>('[data-diagram-row]'))
    for (const row of rows) expect(row.querySelectorAll('[data-wide]'), row.textContent ?? '').toHaveLength(1)
    expect(rows[1].querySelector('[data-wide]')?.getAttribute('data-node')).toBe('run')
    expect(rows[3].querySelector('[data-wide]')?.getAttribute('data-node')).toBe('model')
    dispose()
  })

  it('selects a step from its diagram row as the table does', () => {
    const { host, dispose, picked, steps } = render({ diagram: true })
    host.querySelectorAll<HTMLElement>('[data-diagram-row]')[2].click()
    flush()
    expect(picked).toEqual([steps[2].id])
    expect(host.querySelectorAll('[data-diagram-row][aria-pressed=true]')).toHaveLength(1)
    dispose()
  })
})
