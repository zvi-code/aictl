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

beforeEach(() => { installDom() })

describe('DRW-FL-19 · The session map', () => {
  it('draws a lane for the turns, the skills, the time spent, the context and the failures, and names each', () => {
    const { host, dispose } = render()
    expect(all(host, '[data-lane-name]').map(lane => lane.textContent)).toEqual(['Turns', 'Skills', 'Time spent', 'Context', 'Tokens in', 'Tokens out', 'Failed'])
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
    expect(host.querySelector('[data-map-readout]')?.textContent).toContain('paused in 1 pause over 30 s')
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

  it('gives the key the time of each kind of work, named as the lanes of the diagram are', () => {
    const { host, dispose } = render()
    const key = all(host, '[data-work-key] li').map(item => item.textContent?.replace(/\s+/g, ' ').trim())
    // The key says what its colours are for, and the model is one figure in one colour.
    expect(key).toEqual(['Time spent, by colour:', 'Model 2 min 20 s· 3', 'Skills 2 s· 2', 'Commands 20 s· 1', 'paused 16 m 40 s'])
    dispose()
  })

  it('names the tools that remain in Other in the key, and every tool of a kind on hover', () => {
    const { host, dispose } = render([
      event('api_call', 10, { step: 1, model: 'm', duration_ms: 1000 }),
      event('tool_use', 10, { step: 1, to: 'powershell', duration_ms: 2000 }),
      event('tool_use', 12, { step: 1, to: 'read_powershell', duration_ms: 60_000 }),
      ...['zeta', 'alpha', 'beta', 'gamma'].map((name, index) => event('tool_use', 13 + index, { step: 1, to: name, duration_ms: 1000 })),
      event('tool_use', 20, { step: 1, to: 'zeta', duration_ms: 1000 }),
    ])
    const items = all(host, '[data-work-key] li')
    const other = items.find(item => item.textContent?.startsWith('Other tools'))!
    expect(other.textContent?.replace(/\s+/g, ' ').trim()).toBe('Other tools: zeta, alpha, beta +1 more 5 s· 5')
    expect(other.getAttribute('title')).toContain('Tools: zeta 2 calls, 2 s; alpha 1 call, 1 s; beta 1 call, 1 s; gamma 1 call, 1 s.')
    const run = items.find(item => item.textContent?.startsWith('Commands'))!
    expect(run.getAttribute('title')).toContain('Tools: powershell 1 call, 2 s; read_powershell 1 call, 1 min.')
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
    expect(host.querySelector('[data-map-turn]')?.getAttribute('title')).toContain(fullTime(1000))
    expect(host.querySelector('[data-map-fail]')?.getAttribute('title') ?? '').toMatch(/at [A-Z][a-z]{2} \d{1,2} /)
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

  it('adds a lane each for cost, tokens in, tokens out and commits on the same axis, in order', () => {
    const { host, dispose } = render(priced, commits)
    expect(all(host, '[data-lane-name]').map(lane => lane.textContent)).toEqual(['Turns', 'Time spent', 'Context', 'Cost', 'Tokens in', 'Tokens out', 'Commits'])
    // Every lane named on the left is drawn on the plot, in the same order.
    expect(all(host, '[data-map-plot] > [data-lane]').map(lane => lane.dataset.lane)).toEqual(['turns', 'work', 'context', 'cost', 'tokens-in', 'tokens-out', 'commits'])
    dispose()
  })

  it('draws cost and tokens per stretch of time by default, each lane in its own colour to its largest stretch', () => {
    try { localStorage.removeItem('aictl-pref-flow-usage-view') } catch { /* none */ }
    const { host, dispose } = render(priced, commits)
    const cost = all(host, '[data-usage-lane="cost"] [data-usage-bin] title').map(title => title.textContent ?? '')
    expect(cost[0]).toMatch(/^Cost \$0\.75: the price of 2 priced requests/)
    expect(host.querySelectorAll('[data-stretch="cost"]').length).toBe(2)
    expect(host.querySelectorAll('[data-running]').length).toBe(0)
    expect(host.querySelector('[data-usage-lane="cost"] [class*="mapMax"]')?.textContent).toBe('max $0.75')
    dispose()
  })

  it('switches to running totals and remembers the choice: each column\'s hover the total so far and its own exact value', () => {
    try { localStorage.removeItem('aictl-pref-flow-usage-view') } catch { /* none */ }
    const first = render(priced, commits)
    Array.from(first.host.querySelectorAll<HTMLButtonElement>('[data-usage-view-choice] button')).find(button => button.textContent === 'Running total')!.click()
    first.dispose()
    // Opened again, the map keeps the running totals.
    const { host, dispose } = render(priced, commits)
    expect(host.querySelectorAll('[data-stretch]').length).toBe(0)
    const titles = (lane: string) => all(host, `[data-usage-lane="${lane}"] [data-usage-bin] title`).map(title => title.textContent ?? '')
    const cost = titles('cost')
    // Every column of requests has a hover, the one with no price too: it adds nothing to the total.
    expect(cost).toHaveLength(3)
    expect(cost[0]).toMatch(/^Cost so far \$0\.75, by .+\nThis column: Cost \$0\.75: the price of 2 priced requests/)
    expect(cost[0]).toContain('2 requests, replies from')
    // A cost below a dollar keeps three significant digits: $0.125 is not rounded to $0.13.
    expect(cost.some(title => title.includes('This column: Cost $0.125: the price of 1 priced request\n1 request, its reply at'))).toBe(true)
    expect(cost.at(-1)).toContain('Cost so far $0.875')
    const tokensIn = titles('in')
    expect(tokensIn[0]).toContain('This column: Tokens in 3,130 = input 30 + cache read 3,000 + cache write 100')
    expect(titles('out')[0]).toContain('Tokens out 12: output tokens the model wrote, tool calls included')
    // Each lane is drawn to the scale of its own total, written at its end, as one rising area in its own colour.
    expect(host.querySelector('[data-usage-lane="cost"] [class*="mapMax"]')?.textContent).toBe('total $0.875')
    expect(['cost', 'in', 'out'].map(lane => host.querySelectorAll(`[data-running="${lane}"]`).length)).toEqual([1, 1, 1])
    expect(host.querySelector('[data-running="cost"]')!.getAttribute('d')).toMatch(/L1000,0 L1000,100 Z$/)
    dispose()
  })

  it('names each lane in the key with its total over the loaded steps', () => {
    const { host, dispose } = render(priced, commits)
    const key = all(host, '[data-usage-key] li').map(item => item.textContent?.replace(/\s+/g, ' ').trim())
    expect(key).toEqual(['Per stretchRunning total', 'Totals of the loaded steps:', 'cost $0.88· 3 of 4 priced', 'tokens in 3.1 k', 'tokens out 14', 'commits 1· 1 outside the loaded steps'])
    expect(host.querySelector('[data-usage-total="in"]')?.getAttribute('title')).toBe(
      'Tokens in 3,138 = input 31 + cache read 3,003 + cache write 104, summed over the 4 model requests in the loaded steps, every agent\'s.')
    expect(host.querySelector('[data-usage-total="cost"]')?.getAttribute('title')).toContain('1 request has no price and is not counted.')
    dispose()
  })

  it('marks a commit at its time and goes to the step of the shell call that made it on a click', () => {
    const { host, dispose, picked } = render(priced, commits)
    const marks = all(host, '[data-map-commit]')
    expect(marks).toHaveLength(1)
    expect(marks[0].getAttribute('title')).toContain('abcdef1 · ')
    expect(marks[0].getAttribute('title')).toContain('· Fix it')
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
