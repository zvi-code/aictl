// @vitest-environment jsdom
import { flush } from 'solid-js'
import { beforeEach, describe, expect, it } from 'vitest'
import type { DetailAgent, FlowEvent } from '../../src/data/contract.gen'
import { repeatsOf, scalesOf, tracksOf, turnFacts } from '../../src/drawer/chartModel'
import { chartColumns, FlowChart } from '../../src/drawer/FlowChart'
import { createHover, StepInspector, StepList } from '../../src/drawer/FlowParts'
import { flowModel } from '../../src/drawer/flowModel'
import { lanesOf } from '../../src/drawer/diagramModel'
import { rowsOf, stepsOf } from '../../src/drawer/flowSteps'
import { resolveWidths } from '../../src/drawer/flowWidths'
import { changeKey, memoryMarks, type MemoryChange } from '../../src/drawer/memoryMarks'
import { StepMemory } from '../../src/drawer/MemoryViews'
import Turns from '../../src/drawer/tabs/Turns'
import { harness } from './drawer_harness'
import { installDom, layoutHeaders, mount } from './dom'

const event = (type: string, ts: number, extra: Partial<FlowEvent> = {}): FlowEvent =>
  ({ type, ts, source: 'store', rt_tokens: null, cum_tokens: null, ...extra, ...extra.step != null ? { step_n: extra.step } : {} })
const MEMORY = '/home/u/.claude/projects/-work-proj/memory/MEMORY.md'
const change = (extra: Partial<MemoryChange>): MemoryChange => ({
  ts: 111.5, path: MEMORY, mechanism: 'claude_auto_memory', operation: 'edit', tool_name: 'Edit', agent_id: '', actor: 'agent',
  prompt_id: 'p1', turn_index: 1, lines_added: 2, lines_removed: 1, before_hash: 'b1', after_hash: 'a1', before_bytes: 9,
  after_bytes: 20, before_source: 'tool_result', after_source: 'file_at_ingest', tool_call_id: 'tu-1', ...extra,
})
const events = [
  event('user_message', 100, { step: 1, turn_index: 1, message: 'Remember that tests run with make test' }),
  event('api_call', 110, { step: 2, turn_index: 1, model: 'claude-opus-5-5', duration_ms: 2000 }),
  event('tool_use', 111, { step: 2, turn_index: 1, to: 'Edit', target: MEMORY, tool_call_id: 'tu-1', duration_ms: 20 }),
  event('api_call', 120, { step: 3, turn_index: 1, model: 'claude-opus-5-5', duration_ms: 1000 }),
  event('tool_use', 121, { step: 3, turn_index: 1, to: 'Read', target: '/w/a.py', tool_call_id: 'tu-2', duration_ms: 5 }),
  event('api_call', 130, { step: 4, turn_index: 1, model: 'claude-opus-5-5', duration_ms: 1000 }),
]
const steps = stepsOf(flowModel(events).events)
const outside = change({ ts: 125, actor: 'outside_session', tool_call_id: '', path: '/w/AGENTS.md', mechanism: 'agents_md',
  lines_added: 4, lines_removed: 0 })
const placement = memoryMarks(steps, [change({}), outside])

const marked = (host: Element) => Array.from(host.querySelectorAll('[data-step-row]'))
  .map(row => [row.getAttribute('aria-label')!.match(/^Step (\d+)/)?.[1], row.querySelector('[data-memory]')?.textContent ?? ''])

beforeEach(() => { installDom(); layoutHeaders() })

describe('MEM-UI-22 · memory updates marked on the steps of Flow', () => {
  it('marks the step of the call that made a change, and the step running when an outside change happened, in the list', () => {
    const { host, dispose } = mount(() => <StepList rows={rowsOf(steps)} select={() => {}} hover={createHover()} compact
      onStart={() => {}} onRange={() => {}} empty="" initial={() => 0} toggleSpan={() => {}} memory={placement.byStep} />)
    expect(marked(host)).toEqual([['1', ''], ['2', 'MEMORY.md+2 −1'], ['3', 'AGENTS.md+4 −0'], ['4', '']])
    const chip = host.querySelector('[data-memory]')!
    expect(chip.getAttribute('title')).toContain(MEMORY)
    expect(chip.getAttribute('title')).toContain('Claude Code auto memory · edit with Edit')
    expect(chip.getAttribute('title')).toContain('Size 9 B → 20 B')
    expect(chip.hasAttribute('data-by-time')).toBe(false)
    // The outside change has no tool call: its mark says it is placed by its time.
    expect(host.querySelectorAll('[data-memory]')[1].getAttribute('data-by-time')).toBe('true')
    expect(host.querySelectorAll('[data-step-row]')[1].getAttribute('aria-label')).toContain('updated memory: MEMORY.md +2 −1')
    dispose()
  })

  it('marks the same steps in the table and in the diagram', () => {
    for (const diagram of [false, true]) {
      const scales = scalesOf(steps), tracks = tracksOf(steps), columns = chartColumns(scales, tracks.count)
      const { host, dispose } = mount(() => <FlowChart rows={rowsOf(steps)} columns={columns} widths={resolveWidths(columns, { widths: {} })}
        tracks={tracks} scales={scales} repeats={repeatsOf(steps)} scopeAgent="" turns={turnFacts(steps)} memory={placement.byStep}
        select={() => {}} hover={createHover()} onStart={() => {}} onRange={() => {}} initial={() => 0} toggleSpan={() => {}} toggleRun={() => {}}
        close={() => {}} moveColumn={() => {}} hideColumn={() => {}} resize={() => {}} diagram={diagram ? { lanes: lanesOf(steps) } : undefined} />)
      expect(Array.from(host.querySelectorAll('[data-memory]')).map(chip => chip.textContent)).toEqual(['MEMORY.md+2 −1', 'AGENTS.md+4 −0'])
      dispose()
    }
  })

  it('lists the step\'s changes in the inspector: the file opens, the diff shows, and the row opens in Changes', () => {
    const { tab, opened, asked } = harness({ '/api/board/memory/diff': () => ({ first: { hash: 'b1', state: 'kept', bytes: 3, text: 'old' },
      second: { hash: 'a1', state: 'kept', bytes: 3, text: 'new' }, truncated: false,
      diff: [{ n: 1, text: 'old', kind: 'del' }, { n: 1, text: 'new', kind: 'add' }] }) }, { tab: 'flow' })
    const step = steps[1]
    const { host, dispose } = mount(() => <StepInspector step={step} close={() => {}}
      memory={current => <StepMemory tab={tab} marks={placement.byStep.get(current.id)!} />} />)
    const section = host.querySelector('[data-step-memory]')!
    expect(section.querySelector('h4')?.textContent).toBe('Memory updates · 1')
    const buttons = Array.from(section.querySelectorAll('button'))
    buttons.find(button => button.textContent === 'MEMORY.md')!.click()
    expect(opened.at(-1)).toMatchObject({ type: 'file', path: MEMORY })
    buttons.find(button => button.textContent === 'Show diff')!.click()
    flush()
    expect(asked).toContain('/api/board/memory/diff?first=b1&second=a1')
    buttons.find(button => button.textContent === 'Open in Changes')!.click()
    expect(opened.at(-1)).toMatchObject({ type: 'agent', id: 'sess-1', tab: 'changes', memoryKey: changeKey(change({})) })
    dispose()
  })
})

describe('MEM-UI-23 · memory updates marked on the turns', () => {
  it('names the files each turn updated, with their lines, and opens the step that made each in Flow', () => {
    const turns = [{ ts: 300, text: 'second', tools: 1, model: null, input: 1, output: 1, cache_read: 0, cache_write: 0, cost_usd: null,
      subagent_calls: null, reply_ms: null }, { ts: 100, text: 'first', tools: 2, model: null, input: 1, output: 1, cache_read: 0,
      cache_write: 0, cost_usd: null, subagent_calls: null, reply_ms: null }]
    const changes = [change({}), change({ ts: 112, lines_added: 1, lines_removed: 0, tool_call_id: 'tu-9' }), outside]
    const { tab, opened, asked } = harness({ '/api/board/agent': query => query.get('part') === 'memory' ? { memory_changes: changes } : undefined },
      { tab: 'turns', detail: { turns } as Partial<DetailAgent> })
    const { host, dispose } = mount(() => <Turns {...tab} />)
    expect(asked).toContain('/api/board/agent?id=sess-1&part=memory')
    const first = host.querySelector('li[data-turn="1"]')!, second = host.querySelector('li[data-turn="2"]')!
    expect(second.querySelector('[data-turn-memory]')).toBeNull()
    const chips = Array.from(first.querySelectorAll<HTMLButtonElement>('[data-turn-memory] [data-memory]'))
    expect(chips.map(chip => chip.textContent)).toEqual(['MEMORY.md+3 −1×2', 'AGENTS.md+4 −0'])
    expect(chips[0].title).toContain('2 memory updates')
    expect(chips[1].title).toContain('Outside the session'.toLowerCase())
    expect(host.querySelector('[data-memory-key]')?.textContent).toContain('3')
    chips[1].click()
    expect(opened.at(-1)).toMatchObject({ type: 'agent', id: 'sess-1', tab: 'flow', memoryKey: changeKey(outside) })
    dispose()
  })

  // 198caf9d: chips on turns 33–36 said "in turn 99–106", the ingester's own numbering of the change's turn.
  it('names in each chip\'s hover the turn of the row it is on, never the change\'s own turn number', () => {
    const turns = [{ ts: 300, text: 'second', tools: 1, model: null, input: 1, output: 1, cache_read: 0, cache_write: 0, cost_usd: null,
      subagent_calls: null, reply_ms: null }, { ts: 100, text: 'first', tools: 2, model: null, input: 1, output: 1, cache_read: 0,
      cache_write: 0, cost_usd: null, subagent_calls: null, reply_ms: null }]
    const changes = [change({ turn_index: 99 }), change({ ts: 310, turn_index: 106, tool_call_id: 'tu-9' })]
    const { tab } = harness({ '/api/board/agent': query => query.get('part') === 'memory' ? { memory_changes: changes } : undefined },
      { tab: 'turns', detail: { turns } as Partial<DetailAgent> })
    const { host, dispose } = mount(() => <Turns {...tab} />)
    const hovers = Array.from(host.querySelectorAll<HTMLElement>('li[data-turn]')).flatMap(row =>
      Array.from(row.querySelectorAll<HTMLButtonElement>('[data-turn-memory] [data-memory]')).map(chip =>
        [row.dataset.turn, /in turn (\d+)/.exec(chip.title)?.[1]]))
    expect(hovers).toEqual([['2', '2'], ['1', '1']])
    dispose()
  })

  it('names in a Flow step\'s hover the turn of that step as the flow numbers it', () => {
    const far = memoryMarks(steps, [change({ turn_index: 99, tool_call_id: 'tu-1' })])
    const { host, dispose } = mount(() => <StepList rows={rowsOf(steps)} select={() => {}} hover={createHover()} compact
      onStart={() => {}} onRange={() => {}} empty="" initial={() => 0} toggleSpan={() => {}} memory={far.byStep} />)
    expect(host.querySelector('[data-memory]')!.getAttribute('title')).toContain('By main agent in turn 1')
    expect(host.querySelector('[data-memory]')!.getAttribute('title')).not.toContain('turn 99')
    dispose()
  })
})
