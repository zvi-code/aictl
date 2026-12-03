// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createSignal, flush } from 'solid-js'
import { beforeEach, describe, expect, it } from 'vitest'
import type { FlowEvent } from '../../src/data/contract.gen'
import { contextGrowth, repeatsOf, ROW_PX, scalesOf, tracksOf, turnFacts } from '../../src/drawer/chartModel'
import { chartColumns, FlowChart } from '../../src/drawer/FlowChart'
import { createHover } from '../../src/drawer/FlowParts'
import { clockTime, flowModel, fullTime, oneDayOf } from '../../src/drawer/flowModel'
import { LANE_PREFS_KEY, lanesOf, MODEL_WEIGHT } from '../../src/drawer/diagramModel'
import { diagramChars, diagramWidth } from '../../src/drawer/FlowDiagram'
import { rowsOf, stepsOf } from '../../src/drawer/flowSteps'
import { resolveWidths } from '../../src/drawer/flowWidths'
import { installDom, mount } from './dom'

// A flow read from the session's start: each step's number (step_n) is its identity (step).
const event = (type: string, ts: number, extra: Partial<FlowEvent> = {}): FlowEvent =>
  ({ type, ts, source: 'store', rt_tokens: null, cum_tokens: null, ...extra, ...extra.step != null ? { step_n: extra.step } : {} })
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

function render(options: { selected?: string; events?: FlowEvent[]; turns?: boolean; diagram?: boolean; day?: string } = {}) {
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
    moveColumn={() => {}} hideColumn={() => {}} resize={() => {}} diagram={options.diagram ? { lanes: lanesOf(steps) } : undefined} day={options.day} />)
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
    // The turn says the largest context of its requests: 301,202 tokens.
    expect(head.textContent).toContain('20 s · 2 requests · context up to 301 k · 1 tool call · $0.15')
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
    // No lane of the person: the prompt heads its turn and a reply is a mark on the model's box.
    expect(texts(host, '[data-lane-head]')).toEqual([
      'Modeleach request: its time · its context', 'Commandsshell commands, and waits on their output', 'Read and searchfiles it read or searched'])
    expect(host.querySelector('[data-diagram-head]')?.textContent).toContain('Step took')
    // A lane head names the tools it holds on hover.
    expect(host.querySelector('[data-lane-head=run]')?.getAttribute('title')).toContain('Tools here: Bash (1).')
    expect(host.querySelector('[class*="chartHeader"]')).toBeNull()
    expect(render().host.querySelector('[class*="chartHeader"]')).not.toBeNull()
    dispose()
  })

  it('names what remains in Other in its head, so an unknown tool is never a bare "other"', () => {
    const { host, dispose } = render({ diagram: true, events: [
      event('api_call', 1, { step: 1, model: 'm', duration_ms: 1000 }),
      event('tool_use', 1, { step: 1, to: 'brand_new_tool', duration_ms: 5 }), event('tool_use', 1, { step: 1, to: 'brand_new_tool', duration_ms: 5 }),
      event('tool_use', 1, { step: 1, to: 'odd_one', duration_ms: 5 }),
    ] })
    expect(host.querySelector('[data-lane-head=other] small')?.textContent).toBe('brand_new_tool (2), odd_one (1)')
    dispose()
  })

  it('draws each tool call and return between its boxes, badging reported returns from 4 KiB', () => {
    const { host, dispose } = render({ diagram: true })
    const rows = Array.from(host.querySelectorAll<HTMLElement>('[data-diagram-row]'))
    expect(rows).toHaveLength(4)
    const drawn = (row: Element) => Array.from(row.querySelectorAll<HTMLElement>('[data-node]')).map(node => [node.dataset.node, node.dataset.role, node.textContent, node.dataset.arrow ?? ''])
    // A prompt that is not the head of a turn is a note on the model's line: no lane of the person.
    expect(drawn(rows[0])).toEqual([['model', 'note', 'Fix the flow chart', '']])
    // The model's box is its time and its context; a command over a second writes its time; the arrow reaches it
    // from the model, before it in the row.
    expect(drawn(rows[1])).toEqual([['model', 'actor', '6 s226 k', ''], ['run', 'target', 'python3 check.py1.3 s↓ 4.1 KB', 'start']])
    const command = rows[1].querySelector('[data-node=run]')!
    expect(command.hasAttribute('title')).toBe(false)
    expect(command.getAttribute('aria-label')).toContain('python3 check.py')
    // A read of 20 ms says what was read, and its time only on hover.
    expect(drawn(rows[2])).toEqual([['model', 'actor', '5 s226 k', ''], ['read', 'target', 'Read a.ts', 'start']])
    expect(rows[2].querySelector('[data-node=read]')?.getAttribute('title')).toBe('Read and search · Read a.ts · took 20 ms')
    // The reply is a mark at the end of the model's box: no arrow, no other box.
    expect(drawn(rows[3])).toEqual([['model', 'actor', '4 s226 k', '']])
    expect(rows.slice(1, 3).map(row => row.querySelectorAll('[data-edge]').length)).toEqual([1, 1])
    expect(rows[1].querySelector('[data-edge][data-dual][data-return="medium"]')?.children).toHaveLength(2)
    expect(rows[2].querySelector('[data-edge][data-dual][data-return="unknown"]')?.children).toHaveLength(2)
    expect(rows[3].querySelectorAll('[data-edge]')).toHaveLength(0)
    // No bare multiplier and no running number anywhere in the diagram.
    expect(rows.map(row => row.textContent).join(' ')).not.toMatch(/×|8768|8769/)
    dispose()
  })

  it('writes the context on each model box in compact form, with the exact tokens on hover', () => {
    const { host, dispose } = render({ diagram: true })
    const model = host.querySelectorAll<HTMLElement>('[data-diagram-row]')[1].querySelector<HTMLElement>('[data-node=model]')!
    expect(model.querySelector('[data-context]')?.textContent).toBe('226 k')
    expect(model.querySelector('[data-context]')?.getAttribute('title')).toBe('context 226,202 tokens (input 2 · cache read 225,000 · cache write 1,200)')
    expect(model.getAttribute('title')).toBe('Model · took 6 s · context 226,202 tokens (input 2 · cache read 225,000 · cache write 1,200)')
    dispose()
  })

  it('keeps the heavy failed return on its own target, including when the actor is hidden', () => {
    const { host, dispose } = render({ diagram: true, events: [
      event('api_call', 1, { step: 1, model: 'm' }),
      event('tool_use', 1, { step: 1, to: 'Read', target: 'a.ts', output_bytes: 4095 }),
      event('tool_use', 1, { step: 1, to: 'report_intent', output_bytes: 16_384, success: false }),
    ] })
    const row = () => host.querySelector('[data-diagram-row]')!
    const edges = Array.from(row().querySelectorAll('[data-edge]'))
    expect(edges.map(el => [el.getAttribute('data-return'), el.hasAttribute('data-failed')])).toEqual([['heavy', true], ['medium', false]])
    expect(row().querySelector('[data-node=read] [data-return-size]')).toBeNull()
    const badge = () => row().querySelector('[data-node=context] [data-return-size="heavy"]')?.textContent
    expect(badge()).toBe('↓ 16.4 KB')
    host.querySelector<HTMLButtonElement>('[data-lane-hide=model]')!.click()
    flush()
    expect(row().querySelector('[data-edge]')).toBeNull()
    expect(badge()).toBe('↓ 16.4 KB')
    dispose()
  })

  it('marks a reply at the end of the model box, its text on hover', () => {
    const { host, dispose } = render({ diagram: true, events: [
      ...events,
      event('api_call', 140, { step: 5, model: 'claude-opus-5-5', duration_ms: 3000, tokens }),
      event('api_response', 140, { step: 5, response_preview: 'The chart is fixed.\nTests pass.' }),
    ] })
    const rows = Array.from(host.querySelectorAll<HTMLElement>('[data-diagram-row]'))
    const marks = rows.map(row => row.querySelector<HTMLElement>('[data-node=model] [data-reply]'))
    // Only the rounds that answered with no call carry the mark; it is the last thing in the model's box.
    expect(marks.map(mark => !!mark)).toEqual([false, false, false, true, true])
    expect(marks[3]!.getAttribute('title')).toBe('The model answered here; the text of its reply is not stored.')
    expect(marks[4]!.getAttribute('title')).toBe('Reply: The chart is fixed.')
    expect(marks[4]!.getAttribute('aria-label')).toBe('Reply')
    expect(marks[4]!.parentElement!.lastElementChild).toBe(marks[4])
    dispose()
  })

  it('names the model on the arrow of the first request and where it changes, and not on the others', () => {
    const { host, dispose } = render({ diagram: true, events: [
      ...events.slice(0, 5),
      event('api_call', 125, { step: 5, model: 'claude-sonnet-5', duration_ms: 1000 }), event('tool_use', 125, { step: 5, to: 'Read', target: '/b.ts', duration_ms: 3 }),
    ] })
    const rows = Array.from(host.querySelectorAll<HTMLElement>('[data-diagram-row]'))
    expect(rows.map(row => row.querySelector('[data-edge-model]')?.textContent ?? '')).toEqual(['', 'opus-5-5', '', 'sonnet-5'])
    // The model's name sits in the lane the arrow reaches, before the box, with the full name on hover.
    const label = rows[1].querySelector<HTMLElement>('[data-edge-model]')!
    expect(label.closest('[class*="dCell"]')?.querySelector('[data-node]')?.getAttribute('data-node')).toBe('run')
    expect(label.getAttribute('title')).toBe('Model claude-opus-5-5: the model that made this call')
    // The arrow comes from the model, before the box in the row: the name is on that side of the box.
    expect(label.dataset.side).toBe('start')
    dispose()
  })

  it("writes a subagent's model on the arrow on the side it comes from, whole, beside the box it reaches", () => {
    const { host, dispose } = render({ diagram: true, events: [
      event('api_call', 1, { step: 1, model: 'claude-opus-5-5', duration_ms: 1000 }),
      event('subagent', 2, { step: 2, agent_id: 'a1', model: 'gpt-6-astra', prompt: 'Find the tests' }),
      event('api_call', 3, { step: 3, agent_id: 'a1', model: 'gpt-6-astra', duration_ms: 2000 }),
      event('tool_use', 3, { step: 3, agent_id: 'a1', to: 'Read', target: '/a.ts', duration_ms: 3 }),
    ] })
    const labels = Array.from(host.querySelectorAll<HTMLElement>('[data-edge-model]'))
    // The start of the subagent names its model in the Subagents lane; its first call, coming back from that lane, too.
    expect(labels.map(label => [label.textContent, label.dataset.side])).toEqual([['gpt-6-astra', 'start'], ['gpt-6-astra', 'end']])
    const css = readFileSync(resolve(__dirname, '../../src/drawer/flow.module.css'), 'utf8')
    // The name is never cut to a letter: the box beside it gives way.
    expect(css).toMatch(/\.dModel \{[^}]*flex: none;/)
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

  it('heads a turn with two lines of its prompt in a taller row, the whole prompt on hover, never wider than the list', () => {
    const prompt = 'Fix the flow chart.\nThe person column is a waste of time; the prompt of a turn should be bigger.'
    const { host, dispose } = render({ diagram: true, turns: true, events: [event('user_message', 100, { step: 1, message: prompt }), ...events.slice(1)] })
    const row = host.querySelector<HTMLElement>('[data-turn-row]')!
    const text = row.querySelector<HTMLElement>('[data-turn-prompt]')!
    // The prompt's lines run on as one text the row clamps to two lines; the first line alone would hide the rest.
    expect(text.textContent).toBe('Fix the flow chart. The person column is a waste of time; the prompt of a turn should be bigger.')
    expect(text.getAttribute('title')).toBe(prompt)
    expect(row.closest<HTMLElement>('[data-row-id]')!.style.blockSize).toBe(`${ROW_PX.turn}px`)
    expect(host.querySelectorAll<HTMLElement>('[data-row-id]')[1].style.blockSize).toBe(`${ROW_PX.step}px`)
    const css = readFileSync(resolve(__dirname, '../../src/drawer/flow.module.css'), 'utf8')
    expect(css).toMatch(/\.turnPrompt \{[^}]*-webkit-line-clamp: 2;[^}]*font-size: var\(--text-md\)/)
    expect(css).toMatch(/\.chartItem > \.turnRow \{[^}]*inline-size: min\(100%, 100cqi\)/)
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

describe('DRW-FL-23 · Lanes the reader resizes and hides', () => {
  const columns = (host: Element, selector: string) => host.querySelector<HTMLElement>(selector)!.style.gridTemplateColumns.split(' minmax').length
  const stored = () => JSON.parse(localStorage.getItem(LANE_PREFS_KEY) ?? 'null')
  const pointer = (target: Element, type: string, clientX: number) =>
    target.dispatchEvent(new PointerEvent(type, { clientX, bubbles: true, cancelable: true, pointerId: 1 }))

  it('hides a lane from its head with no empty column left, names its calls on the row, and shows it again from the menu', () => {
    const { host, dispose } = render({ diagram: true })
    expect(columns(host, '[data-diagram-head] [class*="dLanes"]')).toBe(3)
    host.querySelector<HTMLButtonElement>('[data-lane-hide=read]')!.click()
    flush()
    expect(host.querySelector('[data-lane-head=read]')).toBeNull()
    // Head and every row lose the column: no empty column stays.
    expect(columns(host, '[data-diagram-head] [class*="dLanes"]')).toBe(2)
    const rows = Array.from(host.querySelectorAll<HTMLElement>('[data-diagram-row]'))
    expect(rows.every(row => row.querySelectorAll('[class*="dCell"]').length === 2)).toBe(true)
    expect(stored()).toEqual({ widths: {}, hidden: ['read'] })
    // The read of row 3 still counts in the row's time and is named on the row's mark.
    expect(rows[2].querySelector('[data-node=read]')).toBeNull()
    expect(rows[2].querySelector('[data-hidden-calls]')?.getAttribute('title')).toBe('In hidden lanes, counted in this step\'s time: Read and search: Read a.ts, took 20 ms')
    expect(rows[2].querySelector('[class*="dTime"] [class*="value"]')?.textContent).toBe('5.2 s')
    // The lanes menu under Time says how many are hidden and brings one back.
    const menu = host.querySelector<HTMLElement>('[data-lane-menu]')!
    expect(menu.querySelector('button')?.textContent).toBe('1 hidden')
    const show = Array.from(menu.querySelectorAll<HTMLButtonElement>('[role=menuitem]')).find(item => item.textContent === 'Show Read and search')!
    show.click()
    flush()
    expect(host.querySelector('[data-lane-head=read]')).not.toBeNull()
    expect(columns(host, '[data-diagram-head] [class*="dLanes"]')).toBe(3)
    expect(localStorage.getItem(LANE_PREFS_KEY)).toBeNull()
    dispose()
  })

  it('keeps hidden lanes and widths across a reload', () => {
    localStorage.setItem(LANE_PREFS_KEY, JSON.stringify({ widths: { run: 3 }, hidden: ['read'] }))
    const { host, dispose } = render({ diagram: true })
    expect(Array.from(host.querySelectorAll<HTMLElement>('[data-lane-head]')).map(head => head.dataset.laneHead)).toEqual(['model', 'run'])
    expect(host.querySelector<HTMLElement>('[data-diagram-head] [class*="dLanes"]')!.style.gridTemplateColumns).toBe('minmax(8.5rem, 1.6fr) minmax(0, 3fr)')
    expect(host.querySelector('[data-lane-resize=run]')?.getAttribute('aria-valuenow')).toBe('3')
    dispose()
  })

  it('resizes a lane with the arrow keys and by dragging its edge, and resets the widths from the menu', () => {
    const { host, dispose } = render({ diagram: true })
    const head = () => host.querySelector<HTMLElement>('[data-diagram-head] [class*="dLanes"]')!.style.gridTemplateColumns
    const handle = () => host.querySelector<HTMLElement>('[data-lane-resize=run]')!
    const before = Number(handle().getAttribute('aria-valuenow'))
    handle().focus()
    key(handle(), 'ArrowRight')
    flush()
    expect(Number(handle().getAttribute('aria-valuenow'))).toBeCloseTo(before + 0.2, 2)
    key(handle(), 'ArrowLeft'); flush()
    key(handle(), 'ArrowLeft'); flush()
    flush()
    expect(Number(handle().getAttribute('aria-valuenow'))).toBeCloseTo(before - 0.2, 2)
    // A row follows its head: the same columns.
    expect(host.querySelector<HTMLElement>('[data-diagram-row] [class*="dLanes"]')!.style.gridTemplateColumns).toBe(head())
    // Dragging: a lane not laid out counts 50 px a share, so 100 px wider is two shares more.
    const start = Number(handle().getAttribute('aria-valuenow'))
    pointer(handle(), 'pointerdown', 200)
    pointer(handle(), 'pointermove', 300)
    pointer(handle(), 'pointerup', 300)
    flush()
    expect(Number(handle().getAttribute('aria-valuenow'))).toBeCloseTo(start + 2, 2)
    pointer(handle(), 'pointermove', 500)
    flush()
    // After the button is let go, moving does nothing.
    expect(Number(handle().getAttribute('aria-valuenow'))).toBeCloseTo(start + 2, 2)
    expect(stored().widths.run).toBeCloseTo(start + 2, 2)
    const reset = Array.from(host.querySelectorAll<HTMLButtonElement>('[data-lane-menu] [role=menuitem]')).find(item => item.textContent === 'Reset lane widths')!
    reset.click()
    flush()
    expect(Number(handle().getAttribute('aria-valuenow'))).toBe(before)
    expect(localStorage.getItem(LANE_PREFS_KEY)).toBeNull()
    dispose()
  })

  it('keeps the least width of seven busy lanes inside a drawer on a 1440 px screen', () => {
    // The drawer's list is about 990 px wide at 1440 px; a character of the rows is about 7 px.
    const busy = { ids: ['model', 'skill', 'run', 'read', 'edit', 'mcp', 'agent'] as const, weights: [MODEL_WEIGHT, 2.2, 2.2, 2.2, 2.2, 2.2, 2.2] }
    expect(diagramChars({ ids: [...busy.ids], weights: busy.weights }) * 7).toBeLessThanOrEqual(990)
    // However many lanes, a row is never wider than the drawer: its lanes narrow instead of running out of sight.
    expect(diagramWidth({ ids: [...busy.ids], weights: busy.weights })).toMatch(/^min\(\d+ch, 100%\)$/)
  })

  it('does not let the last lane be hidden', () => {
    const { host, dispose } = render({ diagram: true, events: [event('api_call', 1, { step: 1, model: 'm', duration_ms: 1000, finish_reason: 'stop' })] })
    expect(Array.from(host.querySelectorAll<HTMLElement>('[data-lane-head]')).map(head => head.dataset.laneHead)).toEqual(['model'])
    expect(host.querySelector<HTMLButtonElement>('[data-lane-hide=model]')!.disabled).toBe(true)
    dispose()
  })
})

describe('DRW-FL-24 · Every time in Flow says its day', () => {
  // The Flow tab showed "10:00:41" on rows, the axis and every hover of a six-day session: no time said which day.
  const DAY = 86_400
  it('names the day once in the Time header when every step is on one day, and on each row when they span days', () => {
    const day = oneDayOf(events.map(item => item.ts))!
    expect(day).toMatch(/^[A-Z][a-z]{2} \d{1,2}$/)
    for (const diagram of [false, true]) {
      const one = render({ diagram, day })
      expect(one.host.textContent).toContain(`Time · ${day}`)
      const time = one.host.querySelector('[data-step-row] time')!
      expect(time.textContent).toBe(clockTime(Number(events[0].ts)))
      expect(time.getAttribute('title') ?? '').toContain(day)
      one.dispose()
    }
    const spread = events.map((item, index) => index > 2 ? { ...item, ts: Number(item.ts) + 2 * DAY } : item)
    expect(oneDayOf(spread.map(item => Number(item.ts)))).toBeUndefined()
    const many = render({ diagram: true, events: spread, day: undefined })
    const times = Array.from(many.host.querySelectorAll('[data-step-row] time')).map(time => time.textContent)
    expect(times.at(-1)).toBe(fullTime(Number(spread.at(-1)!.ts)))
    expect(many.host.querySelector('[data-diagram-head]')?.getAttribute('data-days')).toBe('many')
    many.dispose()
  })

  it('names the day in the accessible name of a step, never the clock alone', () => {
    const { host, dispose } = render({ day: oneDayOf(events.map(item => item.ts)) })
    const label = host.querySelector('[data-step-row]')!.getAttribute('aria-label') ?? ''
    expect(label).toContain(fullTime(Number(events[0].ts)))
    dispose()
  })
})
