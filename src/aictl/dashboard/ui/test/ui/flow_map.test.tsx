// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { flush } from 'solid-js'
import { beforeEach, describe, expect, it } from 'vitest'
import type { FlowEvent } from '../../src/data/contract.gen'
import { FlowReading } from '../../src/drawer/FlowEvidence'
import { FlowMap } from '../../src/drawer/FlowMap'
import { flowModel, fullTime } from '../../src/drawer/flowModel'
import { stepsOf } from '../../src/drawer/flowSteps'
import { installDom, key, mount, pointer } from './dom'
import { harness } from './drawer_harness'

const event = (type: string, ts: number, extra: Partial<FlowEvent> = {}): FlowEvent =>
  ({ type, ts, source: 'store', rt_tokens: null, cum_tokens: null, ...extra })
const tokens = (context: number) => ({ input: 0, output: 1, cache_read: context, cache_creation: 0 })
const skill = (ts: number, step: number, name: string) => event('tool_use', ts, { step, to: 'skill', params: JSON.stringify({ skill: name }), duration_ms: 1000 })

const events = [
  event('user_message', 1000, { step: 1, message: 'Review the design' }),
  event('api_call', 1040, { step: 2, model: 'm', duration_ms: 40_000, ttft_ms: 30_000, tokens: tokens(100) }),
  skill(1040, 2, 'doc-types'),
  event('skill_event', 1040.3, { step: 3, name: 'doc-types', phase: 'invoked', source: 'skill.invoked' }),
  event('api_call', 1100, { step: 4, model: 'm', duration_ms: 50_000, tokens: tokens(300) }),
  event('tool_use', 1080, { step: 4, to: 'Bash', target: 'make', duration_ms: 20_000, success: false }),
  event('user_message', 2100, { step: 5, message: 'Now fix it' }),
  event('api_call', 2150, { step: 6, model: 'm', duration_ms: 50_000, tokens: tokens(200) }),
  skill(2150, 6, 'plain-writing'),
]

function render(list: FlowEvent[] = events, commits?: Record<string, unknown>[]) {
  const picked: string[] = [], opened: string[] = []
  const view = mount(() => <FlowMap steps={stepsOf(flowModel(list).events)} scopeAgent="" pick={id => picked.push(id)} openSkill={name => opened.push(name)}
    commits={commits} />)
  return { ...view, picked, opened }
}
const all = (host: Element, selector: string) => Array.from(host.querySelectorAll<HTMLElement>(selector))
function hover(host: Element, target: Element, clientX = 0) {
  pointer(target, 'pointermove', clientX, { clientY: 100 })
  const card = host.querySelector<HTMLElement>('[data-map-card][popover="manual"][data-open]')
  expect(card).not.toBeNull()
  return card!
}
const metrics = (card: Element) => Object.fromEntries(all(card, 'dl dt').map(dt => [dt.textContent, dt.nextElementSibling?.textContent]))
const keyRows = (host: Element, key: string) => all(host, `${key} li:has(strong)`).map(li =>
  [li.querySelector('i + strong')?.textContent, li.querySelector('strong + span')?.textContent])

beforeEach(() => { installDom() })

describe('DRW-FL-19 · The session map', () => {
  it('draws a lane for the turns, the skills, the time spent, the context and the failures, and names each', () => {
    const { host, dispose } = render()
    expect(all(host, '[data-lane-name]').map(lane => lane.textContent)).toEqual(['Turns', 'Skills', 'Time spent', 'Context', 'Cached in', 'Tokens out', 'Failed'])
    expect(all(host, '[data-map-turn]').map(turn => turn.textContent)).toEqual(['1Review the design', '2Now fix it'])
    // Each kind of work in the band is one of the colours of the key under it.
    const drawn = new Set(all(host, 'rect[data-work]').map(rect => rect.getAttribute('data-work')))
    expect([...drawn].sort()).toEqual(['failed', 'model', 'skill'])
    expect(host.querySelector('[class*="mapMax"]')?.textContent).toBe('max 300')
    expect(all(host, '[data-map-fail]')).toHaveLength(1)
    // The pause between the turns is a break with its length, and the readout says how much was paused.
    // Its hover is on the axis: over the lanes it took the hover of the turn buttons it covered.
    expect(host.querySelector('[data-axis-break]')?.getAttribute('title')).toBe('Paused 16 m 40 s: no step was recorded')
    expect(host.querySelector('[data-map-break]')?.hasAttribute('title')).toBe(false)
    expect(host.querySelector('[data-map-break]')?.getAttribute('aria-hidden')).toBe('true')
    expect(host.querySelector('[data-map-readout]')?.textContent).toContain('active · 16 m 40 s paused')
    dispose()
  })

  it('keeps 80 crowded turns clickable and names them in the card, not in clipped fragments', () => {
    const prompts = Array.from({ length: 80 }, (_, i) => event('user_message', 1000 + (i === 0 ? 0 : i === 1 ? 20 : i + 22),
      { step: i + 1, message: `Prompt ${i + 1}` }))
    const { host, dispose, picked } = render([...prompts, event('api_call', 1102)])
    const marks = all(host, '[data-map-turn]')
    expect(marks.map(m => m.textContent).slice(0, 3)).toEqual(['1Prompt 1', '2', ''])
    expect(marks[69].getAttribute('aria-label')).toContain('Turn 70')
    const card = hover(host, marks[69])
    expect(card.querySelector('header strong')?.textContent).toBe('Turn #70')
    expect(card.textContent).toContain('Prompt 70')
    marks[69].click()
    expect(picked).toEqual(['step:70'])
    dispose()
  })

  it('scrubs the work stack without changing the summary and yields the plot card to Skills', () => {
    const { host, dispose } = render([
      event('api_call', 1010, { step: 1, model: 'm', duration_ms: 10_000 }),
      event('tool_use', 1000, { step: 2, to: 'Bash', duration_ms: 10_000, success: false, error_message: 'Command stopped' }),
      skill(1010, 3, 'review'),
    ])
    const summary = host.querySelector('[data-map-readout]')!.textContent
    const card = hover(host, host.querySelector('[data-map-plot] [data-lane="work"]')!)
    expect(card.querySelector('header')?.textContent).toContain('Time spent')
    expect(all(card, 'li').map(li => li.textContent)).toEqual(['Model50% · 46 ms', 'Failed50% · 46 ms'])
    expect(card.querySelector('footer')?.textContent).toBe('Click to jump to step')
    expect(host.querySelector('[data-map-readout]')!.textContent).toBe(summary)
    expect(hover(host, host.querySelector('[data-map-fail]')!).textContent).toContain('Command stopped')
    const mark = host.querySelector('[data-map-skill]')!
    pointer(mark, 'pointerenter', 0)
    expect(all(host, '[popover][data-open]')).toHaveLength(1)
    expect(host.querySelector('[popover][data-open] [data-jump-skill]')).not.toBeNull()
    dispose()
  })

  it('reads the scoped context measurement and the specific subagent under the pointer', () => {
    const { host, dispose } = render([
      event('api_call', 1000, { step: 1, tokens: tokens(40), model: 'm' }),
      event('subagent', 1001, { step: 2, agent_id: 'child-1', prompt: 'Check the measurements' }),
      event('api_call', 1002, { step: 3, agent_id: 'child-1', tokens: tokens(5000) }),
      event('subagent_end', 1003, { step: 4, agent_id: 'child-1', outcome: 'completed' }),
      event('api_call', 1004, { step: 5, tokens: tokens(160), model: 'm' }),
    ])
    const context = hover(host, host.querySelector('[data-map-plot] [data-lane="context"]')!)
    expect(metrics(context)).toEqual({ 'Context tokens': '40', '% of max': '25%' })
    expect(context.querySelector('time')?.textContent).toBe(fullTime(1000))
    const agent = hover(host, host.querySelector('[data-lane="agents"] button')!)
    for (const text of ['child-1', 'completed', 'Check the measurements']) expect(agent.textContent).toContain(text)
    key(agent, 'Escape')
    expect(agent.hasAttribute('data-open')).toBe(false)
    dispose()
  })

  it('shows every skill used once, by name, and goes to its step or opens the skill', () => {
    const { host, dispose, picked, opened } = render()
    // One use of doc-types: the tool call and the record the tool wrote for it are the same use.
    const marks = all(host, '[data-map-skill]')
    expect(marks.map(mark => mark.textContent)).toEqual(['doc-types', 'plain-writing'])
    marks[1].click()
    expect(picked).toEqual(['step:6'])
    expect(host.querySelector('[data-skills-used]')).toBeNull()
    pointer(marks[0], 'pointerenter', 0)
    const card = host.querySelector('[popover][data-open]')!
    expect(card.querySelector('header')?.textContent).toContain('doc-types1 use')
    expect(card.querySelector('time')?.textContent).toBe(fullTime(1040))
    all(card, '[data-open-skill]')[0].click()
    expect(opened).toEqual(['doc-types'])
    all(card, '[data-jump-skill]')[0].click()
    expect(picked).toEqual(['step:6', 'step:2'])
    dispose()
  })

  it('keeps the name and step of each use when nearby skills share a mark', () => {
    const { host, dispose, picked, opened } = render([...events, skill(1040.1, 7, 'lint')])
    const mark = all(host, '[data-map-skill]').find(el => el.getAttribute('aria-label')?.includes('lint'))!
    pointer(mark, 'pointerenter', 0)
    const card = host.querySelector('[popover][data-open]')!
    expect(card.querySelector('header')?.textContent).toContain('2 uses')
    const sections = all(card, 'section')
    expect(sections.map(s => s.getAttribute('aria-label'))).toEqual(['doc-types', 'lint'])
    all(sections[1], '[data-open-skill]')[0].click()
    all(sections[1], '[data-jump-skill]')[0].click()
    expect(opened).toEqual(['lint'])
    expect(picked).toEqual(['step:7'])
    dispose()
  })

  it('resolves a historical unfiltered timeline mark with the session’s Loaded skill aliases', () => {
    const ref = `sha256:${'a'.repeat(64)}`
    const { shell, asked } = harness({ '/api/board/agent': () => ({ skills: [{ name: 'review', aliases: [ref] }] }) })
    const opened: string[] = []
    const { host, dispose } = mount(() => <FlowReading value={{ ctx: shell.ctx, session: 'sess-1', mode: 'compact',
      keepText: true, inspect() {} }}><FlowMap scopeAgent="" pick={() => {}} openSkill={name => opened.push(name)}
        steps={stepsOf(flowModel([event('skill_event', 1000, { name: ref, phase: 'context_delivered_ref' })]).events)} />
    </FlowReading>)
    expect(asked).toEqual(['/api/board/agent?id=sess-1&part=loaded'])
    const mark = all(host, '[data-map-skill]')[0]
    expect(mark.getAttribute('aria-label')).toContain('review')
    pointer(mark, 'pointerenter', 0)
    all(host, '[popover][data-open] [data-open-skill]')[0].click()
    expect(opened).toEqual(['review'])
    expect(host.textContent).not.toContain(ref)
    dispose()
  })

  it('keeps the popover open as keyboard focus moves through its actions', () => {
    const { host, dispose } = render()
    const [mark, nextMark] = all(host, '[data-map-skill]')
    mark.focus()
    flush()
    const card = host.querySelector<HTMLElement>('[popover][data-open]')!
    key(mark, 'Tab')
    expect(document.activeElement).toBe(card.querySelector('[data-open-skill]'))
    for (const action of all(card, 'button')) {
      action.focus()
      flush()
      expect(document.activeElement).toBe(action)
      expect(card.hasAttribute('data-open')).toBe(true)
    }
    nextMark.focus()
    flush()
    expect(card.hasAttribute('data-open')).toBe(false)
    dispose()
  })

  it('shows only durations beside short work labels; counts and failure overlap stay on hover', () => {
    const { host, dispose } = render()
    expect(keyRows(host, '[data-work-key]')).toEqual([
      ['Model', '(2 min 20 s)'], ['Skills', '(2 s)'], ['Cmds', '(20 s)'], ['Failed', '(20 s)'], ['Paused', '(16 m 40 s)']])
    const title = (work: string) => host.querySelector(`[data-work-key] li:has([data-work="${work}"])`)?.getAttribute('title')
    expect(title('model')).toContain('3 requests')
    expect(title('failed')).toContain('Failed (included above): 1')
    expect(title('pause')).toContain('1 pause longer than 30 s')
    expect(all(host, '[data-work-key] li > i').map(mark => mark.dataset.work)).toEqual(['model', 'skill', 'run', 'failed', 'pause'])
    dispose()
  })

  it('keeps the complete tool breakdown on hover without expanding the work key', () => {
    const { host, dispose } = render([
      event('api_call', 10, { step: 1, model: 'm', duration_ms: 1000 }),
      event('tool_use', 10, { step: 1, to: 'powershell', duration_ms: 2000 }),
      event('tool_use', 12, { step: 1, to: 'read_powershell', duration_ms: 60_000 }),
      ...['zeta', 'alpha', 'beta', 'gamma'].map((name, index) => event('tool_use', 13 + index, { step: 1, to: name, duration_ms: 1000 })),
      event('tool_use', 20, { step: 1, to: 'zeta', duration_ms: 1000 }),
    ])
    const items = all(host, '[data-work-key] li')
    const other = items.find(item => item.querySelector('strong')?.textContent === 'Other')!
    expect(other.querySelector('span')?.textContent).toBe('(5 s)')
    expect(other.getAttribute('title')).toContain('5 calls')
    expect(other.getAttribute('title')).toContain('Tools: zeta 2 calls, 2 s; alpha 1 call, 1 s; beta 1 call, 1 s; gamma 1 call, 1 s.')
    const run = items.find(item => item.textContent?.startsWith('Cmds'))!
    expect(run.getAttribute('title')).toContain('Tools: powershell 1 call, 2 s; read_powershell 1 call, 60 s.')
    dispose()
  })

  it('selects the step under a click on the lanes', () => {
    const { host, dispose, picked } = render()
    const plot = host.querySelector<HTMLElement>('[data-map-plot]')!
    plot.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1000, height: 100, right: 1000, bottom: 100, x: 0, y: 0, toJSON: () => ({}) })
    plot.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 990 }))
    expect(picked).toEqual(['step:6'])
    dispose()
  })

  it('draws no skill lane and no list of skills for a flow that used none', () => {
    const { host, dispose } = render(events.filter(item => item.type !== 'skill_event' && item.to !== 'skill'))
    expect(all(host, '[data-lane-name]').map(lane => lane.textContent)).not.toContain('Skills')
    expect(host.querySelector('[data-skills-used]')).toBeNull()
    dispose()
  })
})

describe('DRW-FL-24 · The session map names the day of its times', () => {
  it('writes the day on the first and last ticks of the axis and on every hover of a turn, a skill and a failure', () => {
    const { host, dispose } = render()
    const ticks = Array.from(host.querySelectorAll<HTMLElement>('time[style], time[data-end]'))
    expect(ticks.length).toBeGreaterThan(1)
    const day = fullTime(1000).split(' ').slice(0, 2).join(' ')
    expect(ticks[0].textContent).toContain(day)
    expect(ticks.at(-1)!.textContent!.split(' ').length).toBe(3)
    for (const tick of ticks) expect(tick.getAttribute('title') ?? '').toMatch(/^[A-Z][a-z]{2} \d{1,2} \d{2}:\d{2}:\d{2}$/)
    expect(hover(host, host.querySelector('[data-map-turn]')!).querySelector('time')?.textContent).toBe(fullTime(1000))
    expect(hover(host, host.querySelector('[data-map-fail]')!).querySelector('time')?.textContent).toMatch(/^[A-Z][a-z]{2} \d{1,2} /)
    dispose()
  })
})

describe('DRW-FL-25 · The session map draws cost, tokens in and out, and commits', () => {
  const usage = (input: number, output: number, cacheRead: number, cacheWrite: number) => ({ input, output, cache_read: cacheRead, cache_creation: cacheWrite })
  const priced = [
    event('user_message', 1000, { step: 1, message: 'Commit the fix' }),
    event('api_call', 1010, { step: 2, model: 'm', duration_ms: 10_000, cost_usd: 0.25, tokens: usage(10, 5, 1000, 100) }),
    event('api_call', 1010, { step: 3, model: 'm', duration_ms: 200, cost_usd: 0.5, tokens: usage(20, 7, 2000, 0) }),
    event('tool_use', 1010, { step: 3, to: 'Bash', target: 'git commit -m fix', duration_ms: 3000 }),
    event('api_call', 1100, { step: 4, model: 'm', duration_ms: 5000 }),
    event('user_message', 2100, { step: 5, message: 'Again' }),
    event('api_call', 2150, { step: 6, model: 'm', duration_ms: 50_000, cost_usd: 0.125, tokens: usage(1, 2, 3, 4) }),
  ]
  const commits = [{ sha: 'abcdef1234', ts: 1014, subject: 'Fix it' }, { sha: '0123456789', ts: 10, subject: 'Before' }]

  it('draws the cached and uncached input lanes between cost and output, aligned with their names', () => {
    const { host, dispose } = render(priced, commits)
    expect(all(host, '[data-lane-name]').map(lane => lane.textContent)).toEqual(['Turns', 'Time spent', 'Context', 'Cost', 'Cached in', 'Uncached in', 'Tokens out', 'Commits'])
    // Every lane named on the left is drawn on the plot, in the same order.
    expect(all(host, '[data-map-plot] > [data-lane]').map(lane => lane.dataset.lane)).toEqual(['turns', 'work', 'context', 'cost', 'cached-in', 'uncached-in', 'tokens-out', 'commits'])
    dispose()
  })

  it('draws cost and tokens per stretch of time by default, each lane in its own colour to its largest stretch', () => {
    try { localStorage.removeItem('aictl-pref-flow-usage-view') } catch { /* none */ }
    const { host, dispose } = render(priced, commits)
    const first = (lane: string) => host.querySelector(`[data-usage-lane="${lane}"] [data-usage-bin]`)!
    expect(metrics(hover(host, first('cost')))).toMatchObject({ 'Stretch cost': '$0.75', Requests: '2', Priced: '2' })
    const cached = all(first('cached-in'), '[data-stretch]'), uncached = all(first('uncached-in'), '[data-stretch]')
    expect(cached.map(r => [r.dataset.series, r.getAttribute('height')])).toEqual([['cacheRead', '100']])
    expect(uncached.map(r => r.dataset.series)).toEqual(['cacheWrite', 'input'])
    expect(Number(uncached[0].getAttribute('height'))).toBeCloseTo(100 * 100 / 130)
    expect(Number(uncached[1].getAttribute('height'))).toBeCloseTo(100 * 30 / 130)
    expect(Number(uncached[1].getAttribute('y'))).toBeCloseTo(0)
    const bars = [...cached, ...uncached]
    const inks = bars.map(bar => bar.getAttribute('fill'))
    expect(inks).toEqual(['var(--map-cache-read)', 'var(--map-cache-write)', 'var(--map-uncached)'])
    for (const [lane, title] of [['cached-in', 'Cached in'], ['uncached-in', 'Uncached in']]) {
      const card = hover(host, first(lane))
      expect(card.querySelector('header strong')?.textContent).toBe(title)
      expect(metrics(card)).toEqual({ 'Total in': '3,130', 'Cache hit %': '95.8%', 'Cache read': '3,000', 'Cache write': '100', 'Fresh in': '30', Requests: '2' })
      expect(all(card, 'dd i').map(i => i.style.background)).toEqual(inks)
    }
    const keyInks = all(host, '[data-usage-key] li').filter(li => ['Cached', 'Cache write', 'Fresh in'].includes(li.querySelector('strong')?.textContent ?? ''))
    expect(keyInks.map(li => li.querySelector('i')?.style.background)).toEqual(inks)
    expect(host.querySelectorAll('[data-stretch="cost"]').length).toBe(2)
    expect(host.querySelectorAll('[data-running]').length).toBe(0)
    expect(host.querySelector('[data-usage-lane="cost"] [class*="mapMax"]')?.textContent).toBe('max $0.75')
    dispose()
  })

  it.each([
    ['two priced models', 'other-model', ['m', 'other-model']],
    ['one priced model, two agents', 'm', ['mainCost', 'subagentCost']],
  ] as const)('uses the same factual cost split in the stack, key and card: %s', (_, model, split) => {
    const { host, dispose } = render([...priced.map(e => e.step === 3 && e.type === 'api_call' ? { ...e, model, agent_id: 'child' } : e),
      event('api_call', 1010, { step: 7, model: 'not priced', agent_id: 'child' })])
    const bin = host.querySelector('[data-usage-lane="cost"] [data-usage-bin]')!
    const bars = all(bin, 'rect[data-stretch]')
    expect(bars.map(bar => bar.dataset.series)).toEqual(split)
    expect(Number(bars[1].getAttribute('height'))).toBeCloseTo(2 * Number(bars[0].getAttribute('height')))
    const card = hover(host, bin)
    expect(all(card, 'dl dd:has(i)').map(dd => dd.textContent)).toEqual(model === 'm' ? ['Main · $0.25', 'Subagents · $0.5'] : ['m · $0.25', 'other-model · $0.5'])
    expect(metrics(card)).toMatchObject({ Requests: '3', Priced: '2' })
    const labels = model === 'm' ? ['Main', 'Subagents'] : ['m', 'other-model']
    expect(keyRows(host, '[data-usage-key]')).toEqual(expect.arrayContaining([[labels[0], '($0.375)'], [labels[1], '($0.5)']]))
    expect(host.querySelector('[data-usage-key]')!.textContent).not.toContain('not priced')
    dispose()
  })

  it('switches to running totals and remembers the choice: each column\'s hover the total so far and its own exact value', () => {
    try { localStorage.removeItem('aictl-pref-flow-usage-view') } catch { /* none */ }
    const first = render(priced, commits)
    const switches = all(first.host, 'header:has([data-map-readout]) [data-usage-view-choice] [role="radio"]')
    expect(switches.map(b => b.textContent)).toEqual(['Window', 'Cumulative'])
    expect(switches[0].getAttribute('aria-checked')).toBe('true')
    switches[1].click()
    first.dispose()
    // Opened again, the map keeps the running totals.
    const { host, dispose } = render(priced, commits)
    expect(host.querySelector('[data-usage-view-choice] [aria-checked="true"]')?.textContent).toBe('Cumulative')
    expect(host.querySelectorAll('[data-stretch]').length).toBe(0)
    const bins = (lane: string) => all(host, `[data-usage-lane="${lane}"] [data-usage-bin]`)
    const cost = bins('cost')
    // Every column of requests has a hover, the one with no price too: it adds nothing to the total.
    expect(cost).toHaveLength(3)
    expect(metrics(hover(host, cost[0]))).toMatchObject({ 'Running total': '$0.75', 'Stretch cost': '$0.75', Requests: '2', Priced: '2' })
    expect(metrics(hover(host, cost[1]))).toMatchObject({ 'Running total': '$0.75', 'Stretch cost': '$0', Requests: '1', Priced: '0' })
    // A cost below a dollar keeps three significant digits: $0.125 is not rounded to $0.13.
    expect(metrics(hover(host, cost[2]))).toMatchObject({ 'Running total': '$0.875', 'Stretch cost': '$0.125', Requests: '1', Priced: '1' })
    expect(metrics(hover(host, bins('cached-in')[0]))).toMatchObject({ 'Running total': '3,000', 'Total in': '3,130', 'Cache hit %': '95.8%' })
    expect(metrics(hover(host, bins('uncached-in')[0]))).toMatchObject({ 'Running total': '130', 'Total in': '3,130', 'Cache hit %': '95.8%' })
    expect(metrics(hover(host, bins('out')[0]))).toMatchObject({ 'Running total': '12', Output: '12' })
    const plot = host.querySelector<HTMLElement>('[data-map-plot]')!
    plot.getBoundingClientRect = () => ({ ...new DOMRect(), left: 0, width: 1000 }) as DOMRect
    // Between replies the area holds, but the inspected stretch has no spend or requests of its own.
    const gap = hover(host, host.querySelector('[data-usage-lane="cost"]')!, 500)
    expect(metrics(gap)).toMatchObject({ 'Running total': '$0.75', 'Stretch cost': '$0', Requests: '0' })
    const uncached = all(host, '[data-running="uncached-in"]')
    expect(uncached.map(p => [p.dataset.series, p.getAttribute('fill')])).toEqual([
      ['input', 'var(--map-uncached)'], ['cacheWrite', 'var(--map-cache-write)']])
    expect(uncached[0].getAttribute('d')).toMatch(/L1000,0 L1000,100 Z$/)
    // Cache writes fill 104/135 of this lane at the end, irrespective of the 3,003 cache reads.
    expect(uncached[1].getAttribute('d')).toMatch(/L1000,22\.96 L1000,100 Z$/)
    expect(host.querySelector('[data-running="cached-in"]')!.getAttribute('d')).toMatch(/L1000,0 L1000,100 Z$/)
    expect(host.querySelector('[data-usage-lane="cost"] [class*="mapMax"]')?.textContent).toBe('total $0.875')
    expect(['cost', 'cached-in', 'uncached-in', 'out'].map(lane => host.querySelectorAll(`[data-running="${lane}"]`).length)).toEqual([1, 1, 2, 1])
    expect(host.querySelector('[data-running="cost"]')!.getAttribute('d')).toMatch(/L1000,0 L1000,100 Z$/)
    dispose()
  })

  it('keeps work and usage in two strips, with exact totals, pricing coverage and exclusions on hover', () => {
    const { host, dispose } = render(priced, commits)
    const work = host.querySelector('[data-work-key]')!
    expect(work.nextElementSibling).toBe(host.querySelector('[data-usage-key]'))
    expect(all(work.parentElement!, 'ul > li:first-child').map(li => li.textContent)).toEqual(['Time', 'Usage'])
    expect(keyRows(host, '[data-usage-key]')).toEqual([
      ['Cost', '($0.875)'], ['Cached', '(3.0k · 95.7%)'], ['Cache write', '(104)'], ['Fresh in', '(31)'], ['Out', '(14)'], ['Commits', '(1)']])
    const title = (total: string) => host.querySelector(`[data-usage-total="${total}"]`)?.getAttribute('title')
    expect(title('cost')).toContain('3 of 4 priced')
    expect(title('cost')).toContain('Model: m')
    expect(title('cacheRead')).toContain('3,138 input tokens')
    expect(title('commits')).toContain('1 outside the loaded steps')
    dispose()
  })

  it('abbreviates large token counts and does not repeat the cost when only a subagent incurred it', () => {
    const { host, dispose } = render([event('api_call', 1010, { model: 'm', agent_id: 'child', cost_usd: 10.15,
      tokens: usage(86, 19_234, 6_895_230, 1_678_884) })])
    expect(keyRows(host, '[data-usage-key]')).toEqual([
      ['Cost', '($10.15)'], ['Cached', '(6.90M · 80.4%)'], ['Cache write', '(1.68M)'], ['Fresh in', '(86)'], ['Out', '(19.2k)']])
    expect(all(host, '[data-usage-key] li[title]').map(li => li.title)).toEqual(expect.arrayContaining([
      expect.stringContaining('6,895,230 input tokens served from cache'), expect.stringContaining('1,678,884 input tokens written to cache'),
      expect.stringContaining('19,234 output tokens')]))
    dispose()
  })

  it('omits a zero cached lane while keeping fresh-only input at full scale', () => {
    const { host, dispose } = render([event('api_call', 1010, { tokens: usage(3, 0, 0, 0) })])
    expect(all(host, '[data-usage-lane]').map(el => el.dataset.usageLane)).toEqual(['uncached-in'])
    expect(host.querySelector('[data-series="input"]')?.getAttribute('height')).toBe('100')
    expect(keyRows(host, '[data-usage-key]')).toEqual([['Fresh in', '(3)']])
    dispose()
  })

  it('places each work and usage item on the same numbered column of the shared grid', () => {
    const { host, dispose } = render([...events,
      ...['gpt-6.1-sol', 'gpt-6.2-astra', 'claude-opus-5-5'].map((model, i) => event('api_call', 2151 + i,
        { step: 7 + i, model, cost_usd: 2 + i }))])
    const work = host.querySelector('[data-work-key]')!, usage = host.querySelector('[data-usage-key]')!
    expect(work.parentElement).toBe(usage.parentElement)
    expect(work.parentElement!.style.getPropertyValue('--legend-cols')).toBe(String(Math.max(work.children.length, usage.children.length)))
    expect(Array.from(work.children).slice(1, 4).map(li => li.querySelector('strong')?.textContent)).toEqual(['Model', 'Skills', 'Cmds'])
    expect(Array.from(usage.children).slice(1, 4).map(li => li.querySelector('strong')?.textContent)).toEqual(['Cost', 'claude-opus-5-5', 'gpt-6.2-astra'])
    dispose()
  })

  it('marks a commit at its time and goes to the step of the shell call that made it on a click', () => {
    const { host, dispose, picked } = render(priced, commits)
    const marks = all(host, '[data-map-commit]')
    expect(marks).toHaveLength(1)
    expect(hover(host, marks[0]).textContent).toContain('abcdef1234 · Fix it')
    marks[0].click()
    expect(picked).toEqual(['step:3'])
    dispose()
  })

  it('draws no commit lane and no commits in the key while the commits are not read', () => {
    const { host, dispose } = render(priced)
    expect(all(host, '[data-lane-name]').map(lane => lane.textContent)).not.toContain('Commits')
    expect(host.querySelector('[data-usage-total="commits"]')).toBeNull()
    dispose()
  })

  it('draws no usage lane for a flow whose requests report no price or tokens', () => {
    const { host, dispose } = render(events.map(item => item.type === 'api_call' ? { ...item, tokens: undefined } : item))
    expect(all(host, '[data-usage-lane]')).toEqual([])
    expect(host.querySelector('[data-usage-key]')).toBeNull()
    expect(host.querySelector('[data-usage-view-choice]')).toBeNull()
    dispose()
  })
})

// "The grayed-out area for no activity ... should be transparent and not aggressively override the entire chart; it hides
// overlapping data when using a large time range." The pause was an opaque hatch over the lanes' charts.
describe('DRW-FL-26 · A pause on the map is drawn under the marks, see-through', () => {
  const css = readFileSync(resolve(__dirname, '../../src/drawer/flow.module.css'), 'utf8')
  const rule = (selector: string) => css.match(new RegExp(`(?:^|\\n)\\${selector}\\s*\\{([^}]*)\\}`))?.[1] ?? ''
  const z = (selector: string) => Number(rule(selector).match(/z-index:\s*(-?\d+)/)?.[1] ?? NaN)

  it('stacks the pause over the lane backgrounds and under every chart and mark', () => {
    expect(rule('.mapPlot')).toContain('isolation: isolate')
    expect(z('.mapBreak')).toBe(0)
    expect(z('.mapSvg')).toBeGreaterThan(z('.mapBreak'))
    expect(css).toMatch(/\.mapTurn, \.mapSkill, \.mapSpan, \.mapFail, \.mapCommit \{ z-index: 1; \}/)
    // Its fill lets what is under it show: no opaque colour, only a low-alpha hatch.
    const fill = rule('.mapBreak')
    expect(fill).not.toContain('var(--color-surface)')
    expect(fill).toMatch(/transparent 0/)
    expect(fill).toMatch(/var\(--color-muted\) (\d|1\d|2\d)%, transparent/)
  })

  it('comes after the lanes in the plot, so a later sibling at z-index 0 sits over their backgrounds only', () => {
    const { host, dispose } = render()
    const plot = host.querySelector('[data-map-plot]')!
    const children = Array.from(plot.children)
    const pause = children.findIndex(child => child.hasAttribute('data-map-break'))
    const lastLane = children.map(child => child.hasAttribute('data-lane')).lastIndexOf(true)
    expect(pause).toBeGreaterThan(lastLane)
    dispose()
  })
})
