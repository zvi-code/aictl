import { describe, expect, it } from 'vitest'
import type { FlowEvent } from '../src/data/contract.gen'
import {
  arrowSide, callsText, diagramOf, MODEL_LEAST, keepModelNames, edgeSpan, emptyLanePrefs, hiddenNodes, hideLane, laneColumns, lanesOf, laneText, laneToolsText, LANE_ORDER,
  LANE_PREFS_KEY, LANE_WEIGHT, MODEL_WEIGHT, modelShort, readLanePrefs, resizeLane, roomFrom, shownLanes, writeLanePrefs,
  edgeStrokeWidth, payloadTier, visibleEdges,
} from '../src/drawer/diagramModel'
import { flowModel } from '../src/drawer/flowModel'
import { stepsOf } from '../src/drawer/flowSteps'

const event = (type: string, ts: number, extra: Partial<FlowEvent> = {}): FlowEvent =>
  ({ type, ts, source: 'store', rt_tokens: null, cum_tokens: null, ...extra })
const steps = (events: FlowEvent[]) => stepsOf(flowModel(events).events)
const bash = (ts: number, command: string, extra: Partial<FlowEvent> = {}) =>
  event('tool_use', ts, { to: 'Bash', params: JSON.stringify({ command }), target: command, duration_ms: 100, ...extra })
const view = (ts: number, target: string, extra: Partial<FlowEvent> = {}) => event('tool_use', ts, { to: 'view', target, duration_ms: 20, ...extra })

/** A prompt, a round that calls a skill, a round with a failed command and five reads, then the reply. */
const session = () => steps([
  event('user_message', 100, { step: 1, message: 'Review the design' }),
  event('api_call', 110, { step: 2, model: 'm', duration_ms: 6000 }),
  event('tool_use', 110, { step: 2, to: 'skill', params: JSON.stringify({ skill: 'doc-types' }), duration_ms: 260 }),
  event('skill_event', 110.3, { step: 3, name: 'doc-types', phase: 'invoked', source: 'skill.invoked' }),
  event('api_call', 120, { step: 4, model: 'm', duration_ms: 5000 }),
  bash(120.1, 'git -C /repo status', { step: 4, duration_ms: 300, success: false }),
  ...['/repo/a.md', '/repo/b.md', '/repo/c.md', '/repo/d.md', '/repo/a.md'].map(target => view(120.2, target, { step: 4 })),
  event('api_call', 130, { step: 5, model: 'm', duration_ms: 4000, finish_reason: 'end_turn' }),
])
const boxes = (step: ReturnType<typeof steps>[number], scope = '') =>
  diagramOf(step, scope).nodes.map(node => [node.lane, node.role, node.text, node.ms == null ? null : Math.round(node.ms), node.failed])
const arrows = (step: ReturnType<typeof steps>[number], scope = '') => diagramOf(step, scope).edges.map(edge => `${edge.from}>${edge.to}`)

describe('DRW-FL-20 · The Flow diagram: who acted, what it called, in lanes', () => {
  it('names every lane and says in its head what a box in it is; the person has no lane', () => {
    for (const lane of LANE_ORDER) {
      expect(laneText[lane].name, lane).toBeTruthy()
      expect(laneText[lane].what, lane).toBeTruthy()
    }
    // Who decides, then what it used. A prompt heads its turn's row and a reply is a mark: a lane of the person
    // would only repeat them.
    expect(LANE_ORDER.slice(0, 2)).toEqual(['model', 'skill'])
    expect(LANE_ORDER).not.toContain('person')
  })

  it('draws a prompt of the agent in view as a note on the model, never a lane of its own', () => {
    const [prompt] = session()
    expect(boxes(prompt)).toEqual([['model', 'note', 'Review the design', null, false]])
    expect(arrows(prompt)).toEqual([])
  })

  it('draws a skill once, in the Skills lane, by its name, from the round that called it', () => {
    const list = session()
    // The record the Skill tool wrote is part of the round that called it: four steps, not five.
    expect(list).toHaveLength(4)
    expect(boxes(list[1])).toEqual([['model', 'actor', '', 6000, false], ['skill', 'target', 'doc-types', 260, false]])
    expect(arrows(list[1])).toEqual(['model>skill'])
  })

  it('scales reported bytes logarithmically, capping both ends without equating unknown with small', () => {
    expect([undefined, NaN, Infinity, -1, 0, 100].map(edgeStrokeWidth)).toEqual(Array(6).fill(1.25))
    expect([500, 4_096, 40_960, 256_000, 1_000_000].map(edgeStrokeWidth)).toEqual([2.02, 3.02, 4.12, 5, 5])
    expect([undefined, 0, 2_047, 2_048, 16_383, 16_384].map(payloadTier)).toEqual(['unknown', 'small', 'small', 'medium', 'medium', 'heavy'])
  })

  it('sums only reported bytes per lane and per direction; zero and failure belong to the lane that reported them', () => {
    const [round] = steps([
      event('api_call', 1, { step: 1 }), bash(1, 'ls', { step: 1, input_bytes: 0, output_bytes: null }),
      view(1, 'a', { step: 1, input_bytes: 100, output_bytes: 1000 }), view(1, 'b', { step: 1, input_bytes: 20, success: false }),
      view(1, 'c', { step: 1, input_bytes: null, output_bytes: 16_000 }),
      event('tool_use', 1, { step: 1, to: 'skill', params: '{"skill":"review"}', output_bytes: 40 }),
    ])
    const { edges } = diagramOf(round)
    expect(edges).toEqual([
      { from: 'model', to: 'skill', hasReturn: true, failed: false, returnedBytes: 40 },
      { from: 'model', to: 'run', hasReturn: true, failed: false, sentBytes: 0 },
      { from: 'model', to: 'read', hasReturn: true, failed: true, sentBytes: 120, returnedBytes: 17_000 },
    ])
    const shown = shownLanes(lanesOf([round]), hideLane(emptyLanePrefs(), 'skill'))
    expect(visibleEdges(edges, shown)).toMatchObject([
      { first: 0, last: 2, dir: 'ltr', sentWidth: edgeStrokeWidth(120), returnWidth: edgeStrokeWidth(17_000), returnTier: 'heavy', failed: true },
      { first: 0, last: 1, dir: 'ltr', sentWidth: 1.25, returnWidth: 1.25, returnTier: 'unknown', failed: false },
    ])
  })

  it('draws a return for standalone tools and skills, not for subagent prompts, starts, tasks or completions', () => {
    const list = steps([
      event('user_message', 1, { agent_id: 'a' }), event('task_prompt', 2, { agent_id: 'a' }),
      event('subagent', 3, { agent_id: 'a' }), view(4, 'a', { agent_id: 'a', output_bytes: 0 }),
      event('skill_event', 5, { name: 'review', agent_id: 'a' }), event('subagent_end', 6, { agent_id: 'a' }),
    ])
    const lanes = lanesOf(list)
    const [prompt, task, start, tool, skill, end] = list.map(step => visibleEdges(diagramOf(step).edges, lanes)[0])
    expect([prompt, task, start, end].map(edge => [edge.dir, edge.hasReturn])).toEqual([['ltr', false], ['ltr', false], ['ltr', false], ['rtl', false]])
    expect(tool).toMatchObject({ dir: 'rtl', hasReturn: true, returnTier: 'small', returnedBytes: 0 })
    expect(skill).toMatchObject({ dir: 'rtl', hasReturn: true, returnTier: 'unknown' })
    expect(skill.sentBytes).toBeUndefined()
    expect(skill.returnedBytes).toBeUndefined()
    // A window can contain only the subagent's tool call, with neither a request duration nor a spawn record.
    const lone = steps([view(1, 'a', { agent_id: 'a', output_bytes: 4096 })])
    expect(visibleEdges(diagramOf(lone[0]).edges, lanesOf(lone))).toMatchObject([{ dir: 'rtl', hasReturn: true }])
  })

  it('draws a round as the model box with its time and one box per lane it called, a failure marked', () => {
    const round = session()[2]
    expect(boxes(round)).toEqual([
      ['model', 'actor', '', 5000, false],
      ['run', 'target', 'git status', 300, true],
      ['read', 'target', '5 calls · view: a.md, b.md +2', 20, false],
    ])
    expect(arrows(round)).toEqual(['model>run', 'model>read'])
  })

  it('marks a reply at the end of the model box, with no arrow and no box of the person', () => {
    const reply = session()[3]
    expect(boxes(reply)).toEqual([['model', 'actor', '', 4000, false]])
    expect(arrows(reply)).toEqual([])
    // The model ended its turn and the store has no text of the reply: the mark is there, with no text.
    expect(diagramOf(reply).nodes[0].reply).toBe('')
    const said = steps([event('api_call', 1, { step: 1, model: 'm', duration_ms: 900 }),
      event('api_response', 1, { step: 1, response_preview: 'Done.\nAll tests pass.' })])[0]
    expect(diagramOf(said).nodes[0]).toMatchObject({ lane: 'model', role: 'actor', reply: 'Done.' })
    // A round that calls tools has no reply mark.
    expect(diagramOf(session()[2]).nodes[0].reply).toBeUndefined()
  })

  it("draws the agent's task summary as a note with its text on the reply mark", () => {
    const [summary] = steps([event('task_summary', 5, { preview: 'Fixed the parser.\nTwo tests added.' })])
    expect(boxes(summary)).toEqual([['model', 'note', 'task summary', null, false]])
    expect(diagramOf(summary).nodes[0].reply).toBe('Fixed the parser.')
  })

  it('writes the context of each request on its model box, with its parts', () => {
    const [round] = steps([event('api_call', 1, { step: 1, model: 'm', duration_ms: 11_900, tokens: { input: 2, output: 10, cache_read: 180_000, cache_creation: 2_343 } })])
    expect(diagramOf(round).nodes[0]).toMatchObject({ ms: 11_900, context: { total: 182_345, input: 2, cacheRead: 180_000, cacheWrite: 2_343 } })
    // A request that reports no tokens has no context: absent, never zero.
    expect(diagramOf(session()[1]).nodes[0].context).toBeUndefined()
  })

  it('names the model on the arrow of its first request and where it changes, and nowhere else', () => {
    const list = steps([
      event('api_call', 1, { step: 1, model: 'claude-opus-4.5', duration_ms: 1000 }), view(1, '/a', { step: 1 }),
      event('api_call', 2, { step: 2, model: 'claude-opus-4.5', duration_ms: 1000 }), view(2, '/b', { step: 2 }),
      event('api_call', 3, { step: 3, model: 'gpt-5.1', duration_ms: 1000 }), bash(3, 'ls', { step: 3 }), view(3, '/c', { step: 3 }),
      // A reply with a new model and no call: the name is in the box, which has no arrow to carry it.
      event('api_call', 4, { step: 4, model: 'claude-sonnet-4.5', duration_ms: 1000, finish_reason: 'stop' }),
    ])
    const named = list.map(step => diagramOf(step))
    expect(named.map(drawn => drawn.edges.map(edge => edge.model ?? ''))).toEqual([['claude-opus-4.5'], [''], ['gpt-5.1', ''], []])
    expect(named.map(drawn => drawn.nodes[0].model)).toEqual([undefined, undefined, undefined, 'claude-sonnet-4.5'])
    expect(modelShort('claude-opus-4.5')).toBe('opus-4.5')
    expect(modelShort('gpt-5.1-codex')).toBe('gpt-5.1-codex')
  })

  it("marks a subagent's model on the arrow that starts it, and a call made under another model on its arrow", () => {
    const list = steps([
      event('api_call', 1, { step: 1, model: 'opus', duration_ms: 1000 }),
      event('subagent', 2, { step: 2, agent_id: 'a1', model: 'haiku', prompt: 'Find the tests' }),
      event('api_call', 3, { step: 3, agent_id: 'a1', model: 'haiku', duration_ms: 2000 }), view(3, '/a', { step: 3, agent_id: 'a1' }),
      event('api_call', 4, { step: 4, model: 'opus', duration_ms: 1000 }), view(4, '/b', { step: 4, model: 'sonnet' }),
    ])
    const start = list.find(step => step.kind === 'agent')!
    expect(diagramOf(start).edges).toEqual([{ from: 'model', to: 'agent', model: 'haiku', hasReturn: false }])
    // The subagent's own first request names its model on its own arrow.
    expect(diagramOf(list.find(step => step.agent === 'a1' && step.tools.length)!).edges).toEqual([{ from: 'agent', to: 'read', model: 'haiku', hasReturn: true, failed: false }])
    expect(diagramOf(list.at(-1)!).edges).toEqual([{ from: 'model', to: 'read', model: 'sonnet', hasReturn: true, failed: false }])
  })

  it('says how many calls a box stands for in words, never as a bare multiplier', () => {
    expect(callsText([view(1, '/repo/a.md')])).toBe('view a.md')
    expect(callsText([view(1, '/repo/a.md'), event('tool_use', 1, { to: 'rg', target: 'x' }), view(1, '/repo/b.md')])).toBe('3 calls · view (2), rg')
    expect(callsText([bash(1, 'git status'), bash(2, 'git diff')])).toBe('2 calls · git')
    for (const text of [callsText([view(1, 'a'), view(1, 'b')]), callsText([bash(1, 'ls'), bash(1, 'pwd')])]) expect(text).not.toMatch(/×/)
  })

  it('acts from the Subagents lane for a step of a subagent, and from the Model lane when the view is that subagent', () => {
    const list = steps([
      event('api_call', 1, { step: 1, model: 'm', duration_ms: 1000 }),
      event('subagent', 2, { step: 2, agent_id: 'a1' }),
      event('api_call', 3, { step: 3, agent_id: 'a1', model: 'm', duration_ms: 2000 }),
      view(3, '/repo/a.md', { step: 3, agent_id: 'a1' }),
    ])
    const round = list.find(step => step.agent === 'a1' && step.tools.length)!
    expect(diagramOf(round).nodes[0]).toMatchObject({ lane: 'agent', role: 'actor', ms: 2000 })
    expect(arrows(round)).toEqual(['agent>read'])
    expect(diagramOf(round, 'a1').nodes[0]).toMatchObject({ lane: 'model', role: 'actor' })
    expect(arrows(round, 'a1')).toEqual(['model>read'])
  })

  it("puts a wait on a command in the lane of commands, and the agent's own notes and questions in lanes of their own", () => {
    const [round] = steps([
      event('api_call', 1, { step: 1, model: 'm', duration_ms: 1000 }),
      event('tool_use', 1, { step: 1, to: 'read_powershell', duration_ms: 600_000 }),
      event('tool_use', 1, { step: 1, to: 'report_intent', duration_ms: 1 }),
      event('tool_use', 1, { step: 1, to: 'ask_user', duration_ms: 90_000 }),
      event('tool_use', 1, { step: 1, to: 'brand_new_tool', duration_ms: 5 }),
    ])
    expect(arrows(round)).toEqual(['model>run', 'model>context', 'model>ask', 'model>other'])
    const lanes = lanesOf([round])
    expect(lanes.ids).toEqual(['model', 'run', 'context', 'ask', 'other'])
    // Each lane knows its tools by name, so its head says which tools it holds.
    expect(lanes.tools?.run).toEqual([{ name: 'read_powershell', calls: 1 }])
    expect(lanes.tools?.other).toEqual([{ name: 'brand_new_tool', calls: 1 }])
    expect(laneToolsText([{ name: 'bash', calls: 4582 }, { name: 'read_bash', calls: 12 }], String)).toBe('bash (4582), read_bash (12)')
    expect(laneToolsText([{ name: 'a', calls: 3 }, { name: 'b', calls: 2 }, { name: 'c', calls: 1 }], String, 2)).toBe('a (3), b (2) +1 more')
  })

  it('gives a lane to each actor the steps use, in lane order, the model a narrow lane, the busy lanes and the Skills lane the most room', () => {
    const lanes = lanesOf(session())
    expect(lanes.ids).toEqual(['model', 'skill', 'run', 'read'])
    const weight = (lane: string) => lanes.weights[lanes.ids.indexOf(lane as never)]
    // A lane used once has room for its box; no lane is more than about twice as wide.
    expect(Math.min(...lanes.weights)).toBeGreaterThanOrEqual(1)
    expect(Math.max(...lanes.weights)).toBeLessThanOrEqual(2.2)
    // The model's box is its time and context: its lane keeps one narrow width however many requests there are.
    expect(weight('model')).toBe(MODEL_WEIGHT)
    expect(lanesOf([...session(), ...session(), ...session()]).weights[0]).toBe(MODEL_WEIGHT)
    expect(weight('model')).toBeLessThan(weight('skill'))
    expect(weight('skill')).toBe(Math.max(...lanes.weights))
    expect(laneColumns(lanes).split(' minmax').length).toBe(lanes.ids.length)
    // In a narrow row the lanes of requests (the model's, the subagents') keep room for a box of time and context;
    // the other lanes may narrow to nothing.
    const columns = laneColumns(lanes).split(' minmax')
    lanes.ids.forEach((lane, index) => expect(columns[index].startsWith(`${index ? '' : 'minmax'}(${['model', 'agent'].includes(lane) ? MODEL_LEAST : 0},`)).toBe(true))
    // A session with no call at all still has the model's lane.
    expect(lanesOf([]).ids).toEqual(['model'])
  })

  it('runs the arrow from the first to the last lane it touches and puts the head on the side it comes from', () => {
    const list = session(), lanes = lanesOf(list)
    const round = diagramOf(list[2]), skill = diagramOf(list[1])
    expect(edgeSpan(round.edges, lanes)).toEqual({ first: 0, last: 3 })
    expect(edgeSpan(skill.edges, lanes)).toEqual({ first: 0, last: 1 })
    expect(edgeSpan([], lanes)).toBeUndefined()
    const side = (drawn: typeof round, lane: string) => arrowSide(drawn.nodes.find(node => node.lane === lane)!, drawn.edges, lanes.ids)
    expect(side(round, 'read')).toBe('start')
    expect(side(round, 'model')).toBeUndefined()
    // A subagent's result goes back toward the start of the row: its head is on the end side of the model's box.
    const back = { nodes: [{ lane: 'model' as const, role: 'target' as const, text: 'result', calls: 0, failed: false }], edges: [{ from: 'agent' as const, to: 'model' as const }] }
    expect(arrowSide(back.nodes[0], back.edges, ['model', 'agent'])).toBe('end')
  })

  it('lets the last box of a row run over the lanes after it, and no further', () => {
    const lanes = lanesOf(session())
    expect(roomFrom(lanes, lanes.ids.length - 1)).toBe(1)
    const run = lanes.ids.indexOf('run')
    expect(roomFrom(lanes, run)).toBeCloseTo((lanes.weights[run] + lanes.weights[run + 1]) / lanes.weights[run], 2)
    expect(roomFrom(lanes, 0)).toBeCloseTo(lanes.weights.reduce((total, value) => total + value, 0) / lanes.weights[0], 1)
  })
})

describe('DRW-FL-22 · The reader resizes and hides lanes, kept per browser', () => {
  class Memory {
    data = new Map<string, string>()
    getItem(key: string) { return this.data.get(key) ?? null }
    setItem(key: string, value: string) { this.data.set(key, value) }
    removeItem(key: string) { this.data.delete(key) }
  }

  it('leaves a hidden lane out of the columns, so no empty column stays, and knows the calls it holds', () => {
    const list = session(), lanes = lanesOf(list)
    const shown = shownLanes(lanes, hideLane(emptyLanePrefs(), 'read'))
    expect(shown.ids).toEqual(['model', 'skill', 'run'])
    expect(shown.weights).toHaveLength(3)
    expect(laneColumns(shown).split(' minmax')).toHaveLength(3)
    expect(shown.hidden).toEqual(['read'])
    // The row still knows the calls of the hidden lane, to name them.
    const round = diagramOf(list[2])
    expect(hiddenNodes(round, shown).map(node => node.lane)).toEqual(['read'])
    expect(hiddenNodes(round, lanes)).toEqual([])
    // An arrow to a hidden lane ends at the last lane shown.
    expect(edgeSpan(round.edges, shown)).toEqual({ first: 0, last: 2 })
    // Showing it again brings back the lane at its place.
    expect(shownLanes(lanes, hideLane(hideLane(emptyLanePrefs(), 'read'), 'read', false)).ids).toEqual(lanes.ids)
  })

  it('never hides the last lane, and draws no arrow head from a hidden lane', () => {
    const lanes = lanesOf(session())
    const all = lanes.ids.reduce((prefs, lane) => hideLane(prefs, lane), emptyLanePrefs())
    expect(shownLanes(lanes, all).ids).toEqual(['model'])
    const round = diagramOf(session()[2])
    const read = round.nodes.find(node => node.lane === 'read')!
    expect(arrowSide(read, round.edges, ['read', 'run'])).toBeUndefined()
  })

  it('resizes a lane within its bounds and keeps the choice, reading back only what it knows', () => {
    const lanes = lanesOf(session())
    const wide = resizeLane(emptyLanePrefs(), 'run', 3.456)
    expect(shownLanes(lanes, wide).weights[lanes.ids.indexOf('run')]).toBe(3.46)
    expect(resizeLane(emptyLanePrefs(), 'run', 100).widths.run).toBe(LANE_WEIGHT.max)
    expect(resizeLane(emptyLanePrefs(), 'run', -4).widths.run).toBe(LANE_WEIGHT.min)
    const storage = new Memory()
    writeLanePrefs(storage, hideLane(wide, 'skill'))
    expect(JSON.parse(storage.getItem(LANE_PREFS_KEY)!)).toEqual({ widths: { run: 3.46 }, hidden: ['skill'] })
    expect(readLanePrefs(storage)).toEqual({ widths: { run: 3.46 }, hidden: ['skill'] })
    // Back to the defaults: nothing is kept.
    writeLanePrefs(storage, emptyLanePrefs())
    expect(storage.getItem(LANE_PREFS_KEY)).toBeNull()
    // A stored value from another version, or none, or storage that throws: the default lanes, no error.
    storage.setItem(LANE_PREFS_KEY, JSON.stringify({ widths: { person: 2, run: 'x', read: 2 }, hidden: ['person', 'mcp', 7] }))
    expect(readLanePrefs(storage)).toEqual({ widths: { read: 2 }, hidden: ['mcp'] })
    storage.setItem(LANE_PREFS_KEY, '{not json')
    expect(readLanePrefs(storage)).toEqual(emptyLanePrefs())
    const broken = { getItem: () => { throw new Error('denied') }, setItem: () => { throw new Error('denied') }, removeItem: () => { throw new Error('denied') } }
    expect(readLanePrefs(broken)).toEqual(emptyLanePrefs())
    expect(() => writeLanePrefs(broken, wide)).not.toThrow()
    expect(readLanePrefs(undefined)).toEqual(emptyLanePrefs())
  })
})

describe('DRW-FL-22 · What the reader still sees when a lane is hidden or a count failed', () => {
  it('moves a model name off an arrow into a hidden lane, to the next drawn arrow or the box that acted', () => {
    const drawn = { nodes: [{ lane: 'model' as const, role: 'actor' as const, text: '', calls: 1, failed: false },
      { lane: 'run' as const, role: 'target' as const, text: 'git', calls: 1, failed: false },
      { lane: 'read' as const, role: 'target' as const, text: 'view a.md', calls: 1, failed: false }],
    edges: [{ from: 'model' as const, to: 'run' as const, model: 'claude-sonnet-5-5' }, { from: 'model' as const, to: 'read' as const }] }
    // Commands hidden: the name goes to the arrow into Read.
    expect(keepModelNames(drawn, ['model', 'read']).edges).toEqual([{ from: 'model', to: 'run' }, { from: 'model', to: 'read', model: 'claude-sonnet-5-5' }])
    // Both called lanes hidden: the name goes to the model's own box.
    const alone = keepModelNames(drawn, ['model'])
    expect(alone.nodes[0].model).toBe('claude-sonnet-5-5')
    expect(alone.edges.every(edge => !edge.model)).toBe(true)
    // Nothing hidden: the drawing is the same object.
    expect(keepModelNames(drawn, ['model', 'run', 'read'])).toBe(drawn)
  })

  it('groups turns but gives them no number when the server could not count the turns before the loaded ones', () => {
    const events = [event('user_message', 1, { step: 1, message: 'a' }), event('api_call', 2, { step: 2, model: 'm' }),
      event('user_message', 3, { step: 3, message: 'b' })]
    const unknown = flowModel(events, { total_turns: 2, omitted_events: 5, session_turns: null }).events
    expect(unknown.filter(e => e.type === 'user_message').map(e => [e._turnIndex, e._turnUnknown])).toEqual([[1, true], [2, true]])
    // With a session count, or with numbers from the server, nothing is marked unknown.
    expect(flowModel(events, { total_turns: 2, omitted_events: 5, session_turns: 9 }).events.some(e => e._turnUnknown)).toBe(false)
    const numbered = events.map((e, i) => ({ ...e, turn_index: i < 2 ? 8 : 9 }))
    expect(flowModel(numbered, { total_turns: 2, omitted_events: 5, session_turns: null }).events.some(e => e._turnUnknown)).toBe(false)
  })
})

