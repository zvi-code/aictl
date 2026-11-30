import { describe, expect, it } from 'vitest'
import type { FlowEvent } from '../src/data/contract.gen'
import { arrowSide, callsText, diagramOf, edgeSpan, laneColumns, lanesOf, laneText, LANE_ORDER, roomFrom } from '../src/drawer/diagramModel'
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
  it('names every lane and says in its head what a box in it is', () => {
    for (const lane of LANE_ORDER) {
      expect(laneText[lane].name, lane).toBeTruthy()
      expect(laneText[lane].what, lane).toBeTruthy()
    }
    // Who asks, who decides, then what it used.
    expect(LANE_ORDER.slice(0, 3)).toEqual(['person', 'model', 'skill'])
  })

  it('draws a prompt as an arrow from the person to the model', () => {
    const [prompt] = session()
    expect(boxes(prompt)).toEqual([['person', 'actor', 'Review the design', null, false], ['model', 'target', '', null, false]])
    expect(arrows(prompt)).toEqual(['person>model'])
  })

  it('draws a skill once, in the Skills lane, by its name, from the round that called it', () => {
    const list = session()
    // The record the Skill tool wrote is part of the round that called it: four steps, not five.
    expect(list).toHaveLength(4)
    expect(boxes(list[1])).toEqual([['model', 'actor', 'm', 6000, false], ['skill', 'target', 'doc-types', 260, false]])
    expect(arrows(list[1])).toEqual(['model>skill'])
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

  it('draws a reply with no call as an arrow from the model back to the person', () => {
    const reply = session()[3]
    expect(boxes(reply)).toEqual([['model', 'actor', '', 4000, false], ['person', 'target', 'Reply', null, false]])
    expect(arrows(reply)).toEqual(['model>person'])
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

  it('gives a lane to each actor the steps use, in lane order, the busy lanes and the Skills lane the most room', () => {
    const lanes = lanesOf(session())
    expect(lanes.ids).toEqual(['person', 'model', 'skill', 'run', 'read'])
    const weight = (lane: string) => lanes.weights[lanes.ids.indexOf(lane as never)]
    // A lane used once has room for its box; no lane is more than about twice as wide.
    expect(Math.min(...lanes.weights)).toBeGreaterThanOrEqual(1)
    expect(Math.max(...lanes.weights)).toBeLessThanOrEqual(2.2)
    expect(weight('model')).toBeGreaterThan(weight('run'))
    expect(weight('skill')).toBe(Math.max(...lanes.weights))
    expect(laneColumns(lanes).split(' minmax').length).toBe(lanes.ids.length)
    // A session with no call at all still has the model's lane.
    expect(lanesOf([]).ids).toEqual(['model'])
  })

  it('runs the arrow from the first to the last lane it touches and puts the head on the side it comes from', () => {
    const list = session(), lanes = lanesOf(list)
    const round = diagramOf(list[2]), reply = diagramOf(list[3])
    expect(edgeSpan(round.edges, lanes)).toEqual({ first: 1, last: 4 })
    expect(edgeSpan(reply.edges, lanes)).toEqual({ first: 0, last: 1 })
    expect(edgeSpan([], lanes)).toBeUndefined()
    const side = (drawn: typeof round, lane: string) => arrowSide(drawn.nodes.find(node => node.lane === lane)!, drawn.edges, lanes.ids)
    expect(side(round, 'read')).toBe('start')
    expect(side(round, 'model')).toBeUndefined()
    // The reply goes back toward the start of the row: its head is on the end side of the person's box.
    expect(side(reply, 'person')).toBe('end')
  })

  it('lets the last box of a row run over the lanes after it, and no further', () => {
    const lanes = lanesOf(session())
    expect(roomFrom(lanes, lanes.ids.length - 1)).toBe(1)
    const run = lanes.ids.indexOf('run')
    expect(roomFrom(lanes, run)).toBeCloseTo((lanes.weights[run] + lanes.weights[run + 1]) / lanes.weights[run], 2)
    expect(roomFrom(lanes, 0)).toBeCloseTo(lanes.weights.reduce((total, value) => total + value, 0) / lanes.weights[0], 1)
  })
})
