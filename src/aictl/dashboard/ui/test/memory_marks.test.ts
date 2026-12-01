import { describe, expect, it } from 'vitest'
import type { FlowEvent } from '../src/data/contract.gen'
import { flowModel } from '../src/drawer/flowModel'
import { stepsOf } from '../src/drawer/flowSteps'
import { changeKey, changeTitle, memoryFiles, memoryMarks, nextChange, turnMemory, type MemoryChange } from '../src/drawer/memoryMarks'

const event = (type: string, ts: number, extra: Partial<FlowEvent> = {}): FlowEvent =>
  ({ type, ts, source: 'store', rt_tokens: null, cum_tokens: null, ...extra })
const MEMORY = '/home/u/.claude/projects/-work-proj/memory/MEMORY.md'
const change = (extra: Partial<MemoryChange>): MemoryChange => ({
  ts: 1000, path: MEMORY, mechanism: 'claude_auto_memory', operation: 'edit', tool_name: 'Edit', agent_id: '', actor: 'agent',
  prompt_id: 'p1', turn_index: 1, lines_added: 2, lines_removed: 1, before_hash: 'b1', after_hash: 'a1', before_bytes: 9,
  after_bytes: 20, before_source: 'tool_result', after_source: 'file_at_ingest', tool_call_id: '', ...extra,
})

// Two turns: turn 1 edits MEMORY.md (call tu-1), turn 2 reads a file and edits CLAUDE.md (call tu-3).
const events = [
  event('user_message', 100, { turn_index: 1, message: 'Remember this' }),
  event('api_call', 110, { turn_index: 1, model: 'm' }),
  event('tool_use', 111, { turn_index: 1, to: 'Edit', target: MEMORY, tool_call_id: 'tu-1' }),
  event('api_call', 120, { turn_index: 1, model: 'm' }),
  event('user_message', 200, { turn_index: 2, message: 'Now the rules' }),
  event('api_call', 210, { turn_index: 2, model: 'm' }),
  event('tool_use', 211, { turn_index: 2, to: 'Read', target: '/w/a.py', tool_call_id: 'tu-2' }),
  event('api_call', 220, { turn_index: 2, model: 'm' }),
  event('tool_use', 221, { turn_index: 2, to: 'Edit', target: '/w/CLAUDE.md', tool_call_id: 'tu-3' }),
  event('api_call', 230, { turn_index: 2, model: 'm' }),
]
const steps = stepsOf(flowModel(events).events)
const stepAt = (ts: number) => steps.find(step => step.ts === ts)!.id

describe('MEM-UI-20 · memory updates on the steps of a flow', () => {
  it('marks the step of the tool call that made each change, by the call id', () => {
    const first = change({ ts: 111.2, tool_call_id: 'tu-1' })
    const second = change({ ts: 221.3, path: '/w/CLAUDE.md', mechanism: 'claude_md', tool_call_id: 'tu-3', turn_index: 2 })
    const placement = memoryMarks(steps, [second, first])
    expect([...placement.byStep.keys()]).toEqual([stepAt(220), stepAt(110)])
    expect(placement.byStep.get(stepAt(110))).toEqual([{ change: first, byTime: false, turn: 1 }])
    expect(placement.byStep.get(stepAt(220))!.map(mark => mark.change.path)).toEqual(['/w/CLAUDE.md'])
    expect(placement.stepOf.get(changeKey(first))).toBe(stepAt(110))
    expect([placement.placed, placement.unplaced]).toEqual([2, 0])
  })

  it('counts a change whose tool call is not loaded as not placed, never on another step', () => {
    const placement = memoryMarks(steps, [change({ ts: 50, tool_call_id: 'tu-older' })])
    expect(placement.byStep.size).toBe(0)
    expect([placement.placed, placement.unplaced]).toEqual([0, 1])
  })

  it('places a change with no tool call at its time, inside its turn', () => {
    // An outside write during turn 1, after its last request: on the step running at that time.
    const outside = change({ ts: 150, actor: 'outside_session', turn_index: 1 })
    // Recorded in turn 2 but stamped a moment before its prompt: kept in turn 2, on its first step.
    const early = change({ ts: 199.5, actor: 'outside_session', turn_index: 2 })
    // No turn known: by time alone.
    const late = change({ ts: 400, actor: 'outside_session', turn_index: null })
    const placement = memoryMarks(steps, [outside, early, late])
    expect(placement.byStep.get(stepAt(120))).toEqual([{ change: outside, byTime: true, turn: 1 }])
    expect(placement.byStep.get(stepAt(200))).toEqual([{ change: early, byTime: true, turn: 2 }])
    expect(placement.byStep.get(stepAt(230))).toEqual([{ change: late, byTime: true, turn: 2 }])
    expect(placement.unplaced).toBe(0)
  })

  it('keeps a change older than every loaded step unplaced until the flow is read to its start', () => {
    const old = change({ ts: 10, actor: 'outside_session', turn_index: null })
    expect(memoryMarks(steps, [old]).unplaced).toBe(1)
    expect(memoryMarks(steps, [old], { complete: true }).byStep.get(stepAt(100))).toEqual([{ change: old, byTime: true, turn: 1 }])
  })

  it('places the changes of a flow of thousands of steps, each on its own step', () => {
    const many: FlowEvent[] = []
    const changes: MemoryChange[] = []
    for (let k = 0; k < 4000; k++) {
      many.push(event('api_call', k * 10, { model: 'm' }), event('tool_use', k * 10 + 1, { to: 'Edit', tool_call_id: `tu-${k}` }))
      if (k % 100 === 7) changes.push(change({ ts: k * 10 + 2, tool_call_id: `tu-${k}` }))
    }
    changes.push(change({ ts: 12_345, actor: 'outside_session', turn_index: null }))
    const long = stepsOf(flowModel(many).events)
    const placement = memoryMarks(long, changes)
    expect(placement.placed).toBe(changes.length)
    expect(placement.byStep.get(long[7].id)!.map(mark => mark.change.tool_call_id)).toEqual(['tu-7'])
    expect(placement.byStep.get(long[1234].id)!.map(mark => mark.byTime)).toEqual([true])
  })

  it('sums each file of a step and says what a change is on hover', () => {
    const files = memoryFiles([change({}), change({ lines_added: 3, lines_removed: null }), change({ path: '/w/AGENTS.md', lines_added: null, lines_removed: null })])
    expect(files).toEqual([
      { path: MEMORY, name: 'MEMORY.md', added: 5, removed: 1, count: 2 },
      { path: '/w/AGENTS.md', name: 'AGENTS.md', count: 1 },
    ])
    // The turn is the one the view shows the change in, never the change's own turn_index (99 here).
    expect(changeTitle(change({ before_source: 'absent', before_bytes: null, after_bytes: 2048, turn_index: 99 }), true, 33).split('\n')).toEqual([
      MEMORY, 'Claude Code auto memory · edit with Edit', 'By main agent in turn 33', 'Size no file → 2.05 KB · lines +2 −1',
      'No tool call of this flow made it: shown on the step running at its time, in its turn.',
    ])
    expect(changeTitle(change({ turn_index: 99 })).split('\n')[2]).toBe('By main agent')
  })

  // 198caf9d: the ingester numbered a change's turn 99–106 (the tool's turn position) where the drawer counts turn 33.
  it('marks each change with the turn of its step as the flow numbers it, and never moves it to a far turn of the source\'s numbering', () => {
    const far = change({ ts: 150, actor: 'outside_session', turn_index: 2 + 97 })
    const placement = memoryMarks(steps, [far, change({ ts: 221.3, tool_call_id: 'tu-3', turn_index: 106 })])
    expect(placement.byStep.get(stepAt(120))).toEqual([{ change: far, byTime: true, turn: 1 }])
    expect(placement.byStep.get(stepAt(220))!.map(mark => mark.turn)).toEqual([2])
  })

  it('goes from one memory update to the next and back, around at either end', () => {
    const list = [change({ ts: 30 }), change({ ts: 10 }), change({ ts: 20 })]
    expect(nextChange(list, undefined, 1)?.ts).toBe(10)
    expect(nextChange(list, 10, 1)?.ts).toBe(20)
    expect(nextChange(list, 30, 1)?.ts).toBe(10)
    expect(nextChange(list, 20, -1)?.ts).toBe(10)
    expect(nextChange(list, 10, -1)?.ts).toBe(30)
    expect(nextChange([], 10, 1)).toBeUndefined()
  })
})

describe('MEM-UI-21 · memory updates of each turn', () => {
  it('puts each change in the last turn whose prompt came before it, and counts the ones before the listed turns', () => {
    const turns = [{ ts: 300 }, { ts: 200 }, { ts: 100 }]
    const a = change({ ts: 150 }), b = change({ ts: 250 }), c = change({ ts: 210 }), d = change({ ts: 50 })
    const { byTurn, outside } = turnMemory(turns, [a, b, c, d])
    expect(byTurn.get(100)).toEqual([a])
    expect(byTurn.get(200)).toEqual([c, b])
    expect(byTurn.has(300)).toBe(false)
    expect(outside).toBe(1)
  })
})
