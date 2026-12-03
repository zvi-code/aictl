// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { flush } from 'solid-js'
import { beforeEach, describe, expect, it } from 'vitest'
import type { FlowEvent } from '../../src/data/contract.gen'
import Timeline from '../../src/drawer/tabs/Timeline'
import { chipGroups, measureOf } from '../../src/drawer/timelineModel'
import { installDom, layoutHeaders, mount } from './dom'
import { harness } from './drawer_harness'

const base = new Date(2026, 10, 16, 14, 51, 0).getTime() / 1000
const event = (type: string, ts: number, extra: Partial<FlowEvent> = {}): FlowEvent =>
  ({ type, ts, source: 'store', rt_tokens: null, cum_tokens: null, ...extra })
const events = [
  event('user_message', base, { message: 'go' }),
  event('api_call', base + 1, { model: 'gpt-6', tokens: { input: 900, output: 100, cache_read: 9000, cache_creation: 0 } }),
  event('tool_use', base + 2, { name: 'bash', duration_ms: 4200, success: true }),
  event('tool_use', base + 3, { name: 'bash', duration_ms: 120, success: true }),
  event('tool_use', base + 4, { name: 'view', duration_ms: 30, success: true }),
  event('subagent', base + 5, { to: 'Explore' }),
]

beforeEach(() => { installDom(); layoutHeaders() })

describe('DRW-TM-01 · Timeline rows have a measure', () => {
  it('measures a tool call by its duration, a model call by its tokens', () => {
    expect(measureOf(events[2], 'all')).toEqual({ unit: 'ms', value: 4200 })
    expect(measureOf(events[1], 'all')).toEqual({ unit: 'tokens', value: 10000 })
    expect(measureOf(events[1], 'fresh')).toEqual({ unit: 'tokens', value: 1000 })
    expect(measureOf(events[0], 'all')).toBeUndefined()
  })

  it('shows the duration of tool rows, each measure on its own scale, with a legend that carries the numbers', () => {
    const { tab } = harness({ '/api/board/agent/flow': () => ({ turns: events, summary: { duration_s: 5, omitted_events: 0 } }) }, { tab: 'timeline' })
    const { host, dispose } = mount(() => <Timeline {...tab} />)
    const bars = Array.from(host.querySelectorAll('button[aria-describedby]'))
    const bash = bars.find(bar => bar.textContent?.startsWith('bash'))!
    expect(bash.lastElementChild?.textContent).toBe('4.2 s')
    expect(bash.querySelector('[data-unit="ms"]')).not.toBeNull()
    // The slowest tool call fills its track; the model call fills the token track.
    expect((bash.querySelector('[data-unit] > span') as HTMLElement).style.width).toBe('100%')
    const model = bars.find(bar => bar.textContent?.startsWith('gpt-6'))!
    expect([model.lastElementChild?.textContent, (model.querySelector('[data-unit="tokens"] > span') as HTMLElement).style.width]).toEqual(['10 k', '100%'])
    ;(model as HTMLButtonElement).focus(); flush()
    const tip = document.getElementById(model.getAttribute('aria-describedby')!)!
    expect(tip.querySelector('header')?.textContent).toContain('Model request')
    expect(tip.querySelector('dt')?.textContent).toBe('Input')
    const legend = host.querySelector('[data-legend]')!
    expect(legend.querySelector('[data-unit="tokens"]')?.textContent).toBe('Tokens: 1 rows, largest 10 k')
    expect(legend.querySelector('[data-unit="ms"]')?.textContent).toMatch(/: 3 rows, longest 4\.2 s$/)
    expect(host.textContent).not.toContain('Bars use a logarithmic token scale')
    dispose()
  })
})

describe('DRW-TM-02 · Filter chips by kind', () => {
  it('groups the chips as Agents, Models, Tools and Events, each with its count', () => {
    expect(chipGroups(events).map(group => [group.group, group.events, group.entities.map(entity => `${entity.name} ${entity.count}`)])).toEqual([
      ['Agents', 1, ['Explore 1']], ['Models', 1, ['gpt-6 1']], ['Tools', 3, ['bash 2', 'view 1']], ['Events', 1, ['Prompt 1']]])
    const { tab, opened } = harness({ '/api/board/agent/flow': () => ({ turns: events, summary: { duration_s: 5, omitted_events: 0 } }) }, { tab: 'timeline' })
    const { host, dispose } = mount(() => <Timeline {...tab} />)
    const groups = Array.from(host.querySelectorAll('[data-group]'))
    expect(groups.map(group => group.querySelector('strong')?.textContent)).toEqual(['Agents · 1', 'Models · 1', 'Tools · 3', 'Events · 1'])
    expect(Array.from(groups[2].querySelectorAll('button[aria-pressed]')).map(button => button.textContent)).toEqual(['bash 2', 'view 1'])
    // Each tool also opens its detail; a model opens the board filtered to it.
    const open = groups[2].querySelector<HTMLButtonElement>('[data-open-tool]')!
    expect(open.getAttribute('aria-label')).toBe('Open tool bash')
    open.click()
    expect(opened.at(-1)).toEqual({ type: 'tool', name: 'bash' })
    expect(groups[1].querySelector('a[data-name-link="model"]')?.getAttribute('href')).toContain('model=gpt-6')
    dispose()
  })

  // A Copilot CLI session: a subagent's start names its role in `to`, its end in `from`, and the reply text carries no
  // model. The Agents group listed "subagent_end 10" as if it were an agent, and the replies as "Model".
  it('names a subagent by its role at its start and its end, and every other kind of event in words', () => {
    const copilot = [
      event('subagent', base, { from: 'copilot-cli', to: 'docs-writer' }),
      event('task_prompt', base + 1, { from: 'parent', to: 'a1' }),
      event('session_command', base + 2, { name: 'model_change' }),
      event('api_response', base + 3, { from: 'api', to: 'copilot-cli' }),
      event('subagent_end', base + 4, { from: 'docs-writer', to: 'copilot-cli', outcome: 'completed' }),
      event('tool_use', base + 5, { to: 'docs-writer' }),
      event('session_end', base + 6),
    ]
    expect(chipGroups(copilot).map(group => [group.group, group.entities.map(entity => `${entity.name} ${entity.count}`)])).toEqual([
      ['Agents', ['docs-writer 2']], ['Models', ['Reply text 1']], ['Tools', ['docs-writer 1']],
      ['Events', ['Model change 1', 'Session end 1', 'Subagent prompt 1']]])
    const { tab } = harness({ '/api/board/agent/flow': () => ({ turns: copilot, summary: { duration_s: 6, omitted_events: 0 } }) }, { tab: 'timeline' })
    const { host, dispose } = mount(() => <Timeline {...tab} />)
    const rows = Array.from(host.querySelectorAll('button[aria-describedby] > span:first-child')).map(row => row.textContent!.replace(/ at .*/, ''))
    expect(rows).toEqual(expect.arrayContaining(['docs-writer started', 'docs-writer completed']))
    // Hiding the agent leaves the tool of the same name in place.
    const agents = host.querySelector('[data-group="Agents"]')!
    agents.querySelector('button')!.click()
    flush()
    const left = Array.from(host.querySelectorAll('button[aria-describedby] > span:first-child')).map(row => row.textContent!)
    expect(left.some(row => row.startsWith('docs-writer started'))).toBe(false)
    expect(left.some(row => /^docs-writer at /.test(row))).toBe(true)
    dispose()
  })
})

describe('DRW-TM-03 · The bars have width', () => {
  // `.timeBar` composed `.button` (inline-flex) inside the tooltip's inline-flex wrapper: the row took the width of its
  // text and the empty track collapsed to zero. jsdom has no layout, so the rule itself is checked.
  const css = readFileSync(resolve(__dirname, '../../src/drawer/drawer.module.css'), 'utf8')
  const rule = (name: string) => new RegExp(`^\\.${name} \\{([^}]*)\\}`, 'm').exec(css)?.[1] ?? ''

  it('lays the row out as a grid of its own, stretched to the row, with a track that keeps a width', () => {
    expect(rule('timeBar')).not.toMatch(/composes:[^;]*\bbutton\b/)
    expect(rule('timeBar')).toMatch(/display: grid/)
    expect(rule('timeRow')).toMatch(/display: grid/)
    expect(rule('timeTrack')).toMatch(/display: block/)
    expect(rule('timeTrack')).toMatch(/min-inline-size: 4ch/)
  })

  it('puts each bar in a row wrapper', () => {
    const { tab } = harness({ '/api/board/agent/flow': () => ({ turns: events, summary: { duration_s: 5, omitted_events: 0 } }) }, { tab: 'timeline' })
    const { host, dispose } = mount(() => <Timeline {...tab} />)
    const bar = host.querySelector('button[aria-describedby]')!
    // The tooltip's wrapper span is the row wrapper's child, so the grid stretches it to the full row.
    expect(bar.parentElement?.parentElement?.className).toMatch(/timeRow/)
    expect(bar.className).toMatch(/timeBar/)
    dispose()
  })
})

describe('DRW-TM-04 · A long session pages like Flow', () => {
  it('reads the newest window and offers the older events, with the session span of the header', () => {
    const summary = { duration_s: 60, omitted_events: 0, offset: 0, first_offset: 0, matched_events: events.length,
      older_events: true, complete: false, flow_epoch: 'e1' }
    const { tab, asked } = harness({ '/api/board/agent/flow': () => ({ turns: events, summary }) },
      { tab: 'timeline', agent: { started_at: base - 23 * 3600, last_activity_at: base + 19 * 60 } })
    const { host, dispose } = mount(() => <Timeline {...tab} />)
    // It kept the newest 500 and said "Omitted earlier events 4,228"; now the older events are read on demand.
    expect(asked[0]).toContain('limit=500')
    expect(host.textContent).not.toContain('Omitted earlier events')
    expect([...host.querySelectorAll('button')].map(button => button.textContent)).toEqual(expect.arrayContaining(['Load older', 'Load all']))
    expect(host.textContent).toContain('Session span23 h 19 min')
    dispose()
  })
})
