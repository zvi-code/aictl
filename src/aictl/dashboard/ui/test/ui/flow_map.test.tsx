// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest'
import type { FlowEvent } from '../../src/data/contract.gen'
import { FlowMap } from '../../src/drawer/FlowMap'
import { flowModel, fullTime } from '../../src/drawer/flowModel'
import { stepsOf } from '../../src/drawer/flowSteps'
import { installDom, mount } from './dom'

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

function render(list: FlowEvent[] = events) {
  const picked: string[] = [], opened: string[] = []
  const view = mount(() => <FlowMap steps={stepsOf(flowModel(list).events)} scopeAgent="" pick={id => picked.push(id)} openSkill={name => opened.push(name)} />)
  return { ...view, picked, opened }
}
const all = (host: Element, selector: string) => Array.from(host.querySelectorAll<HTMLElement>(selector))

beforeEach(() => { installDom() })

describe('DRW-FL-19 · The session map', () => {
  it('draws a lane for the turns, the skills, the time spent, the context and the failures, and names each', () => {
    const { host, dispose } = render()
    expect(all(host, '[data-lane-name]').map(lane => lane.textContent)).toEqual(['Turns', 'Skills', 'Time spent', 'Context', 'Failed'])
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
    const used = host.querySelector('[data-skills-used]')!
    expect(used.querySelector('strong')?.textContent).toBe('2 skill uses')
    const names = all(used, '[data-open-skill]')
    expect(names.map(name => name.textContent)).toEqual(['doc-types', 'plain-writing'])
    names[0].click()
    expect(opened).toEqual(['doc-types'])
    all(used, '[data-skill-use]')[0].click()
    expect(picked).toEqual(['step:6', 'step:2'])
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
