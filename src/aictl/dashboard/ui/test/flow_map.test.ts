import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import type { FlowEvent } from '../src/data/contract.gen'
import { WORK_ORDER } from '../src/drawer/chartModel'
import { runningPath, tickRoom } from '../src/drawer/FlowMap'
import { LANE_ORDER } from '../src/drawer/diagramModel'
import { flowModel } from '../src/drawer/flowModel'
import { GAP_S, stepsOf } from '../src/drawer/flowSteps'
import {
  axisOf, binsOf, commitMarks, commitsOf, contextPath, contextPoints, failureMarks, labelMarks, placeSteps, skillMarks, skillsUsed, stepAt, ticksOf,
  tokensIn, turnsOf, usageBins, usageCount, workTotals,
} from '../src/drawer/mapModel'

const event = (type: string, ts: number, extra: Partial<FlowEvent> = {}): FlowEvent =>
  ({ type, ts, source: 'store', rt_tokens: null, cum_tokens: null, ...extra })
const steps = (events: FlowEvent[]) => stepsOf(flowModel(events).events)
const tokens = (context: number) => ({ input: 0, output: 1, cache_read: context, cache_creation: 0 })
const skill = (ts: number, step: number, name: string) => event('tool_use', ts, { step, to: 'skill', params: JSON.stringify({ skill: name }), duration_ms: 1000 })

/** Two turns 1000 s apart: 100 s of work, a long pause, 100 s of work. */
const session = () => steps([
  event('user_message', 1000, { step: 1, message: 'Review the design' }),
  event('api_call', 1040, { step: 2, model: 'm', duration_ms: 40_000, ttft_ms: 30_000, tokens: tokens(100) }),
  skill(1040, 2, 'doc-types'),
  event('api_call', 1100, { step: 3, model: 'm', duration_ms: 50_000, tokens: tokens(300) }),
  event('tool_use', 1080, { step: 3, to: 'Bash', target: 'make', duration_ms: 20_000, success: false }),
  event('user_message', 2100, { step: 4, message: 'Now fix it' }),
  event('api_call', 2150, { step: 5, model: 'm', duration_ms: 50_000, tokens: tokens(200) }),
  skill(2150, 5, 'plain-writing'), skill(2150, 5, 'doc-types'),
  event('tool_use', 2150, { step: 5, to: 'Read', target: 'a.ts', duration_ms: 50_000 }),
])

describe('DRW-FL-18 · The session map: one time axis for the loaded steps', () => {
  it('draws time with steps to scale and a pause as a narrow break', () => {
    const axis = axisOf(session())
    expect(axis.pieces.map(piece => [piece.from, piece.to])).toEqual([[1000, 1100], [2100, 2200]])
    expect(axis.breaks).toHaveLength(1)
    expect(axis.breaks[0].seconds).toBe(1000)
    expect(axis.active).toBe(200)
    expect(axis.paused).toBe(1000)
    // The pause takes about a hundredth of the width, not five sixths of it.
    expect(axis.breaks[0].w).toBeLessThan(0.02)
    expect(axis.x(1000)).toBe(0)
    expect(axis.x(2200)).toBeCloseTo(1)
    expect(axis.x(1050)).toBeCloseTo(axis.pieces[0].w / 2)
    // A time inside the pause is at the start of the next piece.
    expect(axis.x(1600)).toBeCloseTo(axis.pieces[1].x)
    expect(axis.x(1100 + GAP_S)).toBeCloseTo(axis.pieces[1].x)
  })

  it('says who had the clock in each column, one colour per actor: the model, a kind of tool, a failure', () => {
    const list = session()
    const bins = binsOf(list, axisOf(list), 20)
    const at = (index: number) => Object.fromEntries((bins.find(bin => Math.round(bin.x * 20) === index)?.parts ?? []).map(part => [part.work, +part.share.toFixed(2)]))
    // 1000-1040: the model had the clock from its request to the end of its reply, the wait for the first token
    // included: one actor is one colour, not two shades to tell apart.
    expect(at(1)).toEqual({ model: 1 })
    expect(at(3).model).toBeGreaterThan(0.8)
    expect(bins.flatMap(bin => bin.parts.map(part => part.work))).not.toContain('first')
    // 1081-1091: a reply and a failed command at once share the column.
    expect(at(8)).toEqual({ model: 0.5, failed: 0.5 })
    // Both concurrent calls spent the full bin duration here, despite sharing its drawn height.
    const parallel = bins.find(b => b.x === 8 / 20)!
    for (const p of parallel.parts) expect(p.seconds).toBeCloseTo(200 / (1 - 0.012) / 20)
    // Almost nothing ran from 1041 to 1050: the column is nearly empty, not filled.
    expect(Object.values(at(4)).reduce((total, share) => total + share, 0)).toBeLessThan(0.2)
    // No share is above the whole column.
    expect(bins.every(bin => bin.parts.reduce((total, part) => total + part.share, 0) <= 1 + 1e-9)).toBe(true)
  })

  it('sums the time of each kind of work, the model as one figure', () => {
    expect(workTotals(session()).map(total => [total.work, Math.round(total.seconds), total.count, total.failed])).toEqual([
      ['model', 140, 3, 0], ['skill', 3, 3, 0], ['run', 20, 1, 1], ['read', 50, 1, 0]])
  })

  it('names the tools of each kind of work, so the time in a kind is never anonymous', () => {
    const list = steps([
      event('api_call', 10, { step: 1, model: 'm', duration_ms: 1000 }),
      event('tool_use', 10, { step: 1, to: 'powershell', duration_ms: 2000 }),
      // Waiting for a background command's output is the command's time, not "other".
      event('tool_use', 12, { step: 1, to: 'read_powershell', duration_ms: 600_000 }),
      event('tool_use', 12, { step: 1, to: 'read_powershell', duration_ms: 60_000 }),
      event('tool_use', 13, { step: 1, to: 'mystery', duration_ms: 3000 }),
    ])
    const totals = workTotals(list)
    expect(totals.map(total => total.work)).toEqual(['model', 'run', 'other'])
    expect(totals.find(total => total.work === 'run')!.tools).toEqual([
      { name: 'read_powershell', count: 2, seconds: 660 }, { name: 'powershell', count: 1, seconds: 2 }])
    expect(totals.find(total => total.work === 'other')!.tools).toEqual([{ name: 'mystery', count: 1, seconds: 3 }])
    expect(totals.find(total => total.work === 'model')!.tools).toEqual([])
  })

  it('marks every skill use where it happened and names as many as fit', () => {
    const list = session()
    const axis = axisOf(list)
    const marks = skillMarks(list, axis)
    expect(marks.map(mark => [mark.names, mark.count, mark.step])).toEqual([[['doc-types'], 1, 'step:2'], [['plain-writing', 'doc-types'], 2, 'step:5']])
    expect(labelMarks(marks, 200).map(mark => mark.label)).toEqual(['doc-types', 'plain-writing, doc-types'])
    // With little room the second mark says the first name and how many more; with none, the count.
    expect(labelMarks(marks, 80).map(mark => mark.label)).toEqual(['doc-types', 'plain-writing +1'])
    expect(labelMarks(marks, 10).map(mark => mark.label)).toEqual(['', '2'])
    // A mark at the end of the axis has no room after it: its name goes before it.
    const end = labelMarks([{ step: 'a', x: 0.1, names: ['doc-types'], count: 1, ts: 1 }, { step: 'b', x: 0.99, names: ['plain-writing'], count: 1, ts: 2 }], 100)
    expect(end.map(mark => [mark.label, mark.side])).toEqual([['doc-types', 'end'], ['plain-writing', 'start']])
    expect(skillsUsed(list).map(item => [item.name, item.uses.map(use => use.step)])).toEqual([
      ['doc-types', ['step:2', 'step:5']], ['plain-writing', ['step:5']]])
  })

  it('places the turns, the failures and the context of each request', () => {
    const list = session()
    const axis = axisOf(list)
    expect(turnsOf(list, axis).map(turn => [turn.turn, turn.text, turn.step])).toEqual([[1, 'Review the design', 'step:1'], [2, 'Now fix it', 'step:4']])
    expect(turnsOf(list, axis)[0].w).toBeCloseTo(axis.pieces[1].x)
    expect(failureMarks(list, axis).map(mark => mark.step)).toEqual(['step:3'])
    const points = contextPoints(list, axis)
    expect(points.map(point => point.value)).toEqual([100, 300, 200])
    // Each value holds until the next request: steps, not slopes.
    const path = contextPath(points, 300, 100, 10)
    expect(path.startsWith('M')).toBe(true)
    expect(path.endsWith('Z')).toBe(true)
    expect(path).toContain(' L100,3.33 L100,10 Z')
    expect(contextPath([], 0)).toBe('')
  })

  it('finds the step under the pointer and writes the times of the pieces under the axis', () => {
    const list = session()
    const axis = axisOf(list)
    const placed = placeSteps(list, axis)
    expect(stepAt(placed, axis.x(1020))?.id).toBe('step:2')
    expect(stepAt(placed, axis.x(2180))?.id).toBe('step:5')
    expect(stepAt(placed, 0)?.id).toBe('step:1')
    expect(ticksOf(axis).map(tick => [tick.ts, !!tick.end])).toEqual([[1000, false], [2100, false], [2200, true]])
  })

  // "Nov 1…15:41:22": the end label, drawn before the end, ran into the last tick's label, drawn after its tick.
  it('keeps the room of both labels between the last tick and the end, and of one label between ticks', () => {
    const axis = axisOf(session())
    const { room, end } = tickRoom(14, 300)
    expect(room).toBeCloseTo(16 * 6.4 / 300)
    expect(end).toBeCloseTo(2 * 16 * 6.4 / 300)
    const ticks = ticksOf(axis, room, end)
    for (let index = 1; index < ticks.length - 1; index++) expect(ticks[index].x - ticks[index - 1].x).toBeGreaterThanOrEqual(room)
    if (ticks.length > 1) expect(1 - ticks.at(-2)!.x).toBeGreaterThanOrEqual(end)
    expect(tickRoom(8, 2000)).toEqual({ room: 0.14, end: 0.14 })
  })

  // A long session's Failed lane drew counts that ran together: marks closer than a mark and its count are one mark.
  it('joins failure marks closer than the width of a mark with its count', () => {
    const failed = (n: number) => event('tool_use', 1000 + n, { step: n + 1, to: 'Bash', is_error: true })
    const list = steps(Array.from({ length: 40 }, (_, n) => failed(n)))
    const axis = axisOf(list)
    const fine = failureMarks(list, axis), coarse = failureMarks(list, axis, 36 / 300)
    expect(coarse.length).toBeLessThan(fine.length)
    expect(coarse.reduce((total, mark) => total + mark.count, 0)).toBe(40)
    for (let index = 1; index < coarse.length; index++) expect(coarse[index].x - coarse[index - 1].x).toBeGreaterThan(36 / 300)
  })

  it('counts requests and calls by kind of work for the key, also when no duration is reported', () => {
    const flow = steps([event('api_call', 1, { step: 1 }), event('tool_use', 1, { step: 1, to: 'Bash', target: 'ls' }), event('tool_use', 1, { step: 1, to: 'Read' }),
      event('api_call', 2, { step: 2 }), event('tool_use', 2, { step: 2, to: 'Bash', target: 'pwd' })])
    expect(workTotals(flow).map(total => [total.work, total.count, total.seconds])).toEqual([['model', 2, 0], ['run', 2, 0], ['read', 1, 0]])
  })

  it('has one colour for every kind of work the map and the diagram can draw, and no second shade of one', () => {
    const css = readFileSync(new URL('../src/drawer/flow.module.css', import.meta.url), 'utf8')
    for (const work of [...WORK_ORDER, ...LANE_ORDER, 'failed', 'pause']) expect(css, work).toContain(`[data-work="${work}"]`)
    expect(css).not.toContain('[data-work="first"]')
  })
})

describe('DRW-FL-25 · The session map: cost, tokens in and out, and commits on the same axis', () => {
  const usage = (input: number, output: number, cacheRead: number, cacheWrite: number) => ({ input, output, cache_read: cacheRead, cache_creation: cacheWrite })
  /** Two turns 1000 s apart; the requests have a price and token counts, but one has no price and one no counts. */
  const priced = () => steps([
    event('user_message', 1000, { step: 1, message: 'Commit the fix' }),
    event('api_call', 1010, { step: 2, model: 'm', duration_ms: 10_000, cost_usd: 0.25, tokens: usage(10, 5, 1000, 100) }),
    event('api_call', 1011, { step: 3, model: 'm', duration_ms: 1000, cost_usd: 0.5, tokens: usage(20, 7, 2000, 0) }),
    event('tool_use', 1011, { step: 3, to: 'Bash', target: 'git commit -m fix', duration_ms: 3000 }),
    event('api_call', 1100, { step: 4, model: 'm', duration_ms: 5000 }),
    event('user_message', 2100, { step: 5, message: 'Again' }),
    event('api_call', 2150, { step: 6, model: 'm', duration_ms: 50_000, tokens: usage(1, 2, 3, 4) }),
  ])

  it('sums each request into the column of its reply: cost over the priced ones, tokens in as input + cache read + cache write', () => {
    const list = priced()
    const axis = axisOf(list)
    const bins = usageBins(list, axis, 50)
    // Every request is in exactly one column, and the columns hold the totals of the loaded steps.
    expect(bins.reduce((total, bin) => total + bin.requests, 0)).toBe(4)
    expect(bins.reduce((total, bin) => total + bin.cost, 0)).toBeCloseTo(0.75)
    expect(bins.reduce((total, bin) => total + bin.priced, 0)).toBe(2)
    expect(bins.reduce((total, bin) => total + tokensIn(bin), 0)).toBe(10 + 1000 + 100 + 20 + 2000 + 1 + 3 + 4)
    expect(bins.reduce((total, bin) => total + bin.output, 0)).toBe(5 + 7 + 2)
    // The requests at 1010 and 1011 share a column: two requests, both priced, replies from 1010 to 1011.
    const first = bins.find(bin => bin.requests === 2)!
    expect([first.from, first.to, first.priced, first.cost, first.input, first.cacheRead, first.cacheWrite, first.output]).toEqual([1010, 1011, 2, 0.75, 30, 3000, 100, 12])
    // A request with no price and no token counts is counted as a request, and adds nothing else.
    const bare = bins.find(bin => bin.from === 1100)!
    expect([bare.requests, bare.priced, bare.counted, bare.cost, tokensIn(bare)]).toEqual([1, 0, 0, 0, 0])
    // Each column is placed where its replies are on the axis.
    for (const bin of bins) expect(Math.min(49, Math.floor(axis.x(bin.from) * 50))).toBe(Math.round(bin.x * 50))
  })

  it('bins a session of days into a bounded number of columns, and a single turn into a column per request', () => {
    // 2000 requests a minute apart over about 33 hours, with a pause of a night in the middle.
    const many = steps(Array.from({ length: 2000 }, (_, n) => event('api_call', 1000 + n * 60 + (n >= 1000 ? 40_000 : 0),
      { step: n + 1, model: 'm', duration_ms: 1000, cost_usd: 0.01, tokens: usage(1, 1, 1, 1) })))
    const count = usageCount(760)
    const bins = usageBins(many, axisOf(many), count)
    expect(bins.length).toBeLessThanOrEqual(count)
    expect(bins.reduce((total, bin) => total + bin.requests, 0)).toBe(2000)
    expect(bins.reduce((total, bin) => total + bin.cost, 0)).toBeCloseTo(20)
    // One turn of three requests a few seconds apart: each request is a column of its own.
    const turn = steps([0, 20, 40].map((at, n) => event('api_call', 1000 + at, { step: n + 1, model: 'm', duration_ms: 1000, cost_usd: 0.1 })))
    expect(usageBins(turn, axisOf(turn), count).map(bin => bin.requests)).toEqual([1, 1, 1])
    expect(usageCount(100)).toBe(48)
    expect(count).toBeGreaterThan(760 / 5)
    expect(usageCount(1400)).toBeGreaterThan(count)
    expect(usageCount(5000)).toBe(360)
  })

  it('attributes only reported prices to the request model and scoped agent in each bin', () => {
    const list = steps([
      event('api_call', 1010, { agent_id: 'scope', model: 'alpha', cost_usd: 0.125 }),
      event('api_call', 1010, { agent_id: 'child', model: 'beta', cost_usd: 0.25 }),
      event('api_call', 1010, { agent_id: 'scope', model: 'beta', cost_usd: 0.5 }),
      event('api_call', 1010, { agent_id: 'child', model: 'unpriced' }),
      event('api_call', 1011, { agent_id: 'child', cost_usd: 0.01 }),
      event('api_call', 1011, { agent_id: 'scope', model: 'free', cost_usd: 0 }),
    ])
    const [a, b] = usageBins(list, axisOf(list), 50, 'scope')
    expect(a).toMatchObject({ requests: 4, priced: 3, cost: 0.875, mainCost: 0.625, subagentCost: 0.25 })
    expect(a.byModel).toEqual({ alpha: 0.125, beta: 0.75 })
    expect(b).toMatchObject({ requests: 2, priced: 2, cost: 0.01, mainCost: 0, subagentCost: 0.01, byModel: { 'No model id': 0.01, free: 0 } })
  })

  it('places each commit at its time, on the shell call that made it, and leaves out those outside the loaded steps', () => {
    const list = priced()
    const axis = axisOf(list)
    const commits = commitsOf([
      { sha: 'abcdef1234', ts: 1014, subject: 'Fix it' },
      { sha: 'beforeall0', ts: 10, subject: 'Older' },
      { sha: '', ts: 1014 }, { sha: 'nots', ts: 'x' },
      { sha: 'fedcba9876', ts: 2140 },
    ])
    expect(commits.map(commit => commit.sha)).toEqual(['beforeall0', 'abcdef1234', 'fedcba9876'])
    const { marks, outside } = commitMarks(commits, list, axis)
    expect(outside).toBe(1)
    expect(marks.map(mark => [mark.commits.map(commit => commit.sha), mark.step])).toEqual([[['abcdef1234'], 'step:3'], [['fedcba9876'], 'step:6']])
    expect(marks[0].x).toBeCloseTo(axis.x(1014))
    // Commits closer than a mark's width are one mark with both.
    const joined = commitMarks(commitsOf([{ sha: 'a1', ts: 1013 }, { sha: 'b2', ts: 1014 }]), list, axis, 0.05).marks
    expect(joined.map(mark => mark.commits.length)).toEqual([2])
    expect(commitMarks(commits, [], axisOf([])).marks).toEqual([])
  })
})

describe('the running total of a usage lane', () => {
  it('steps up at each column and holds to the end of the axis, its top the total', () => {
    const bins = [{ x: 0.1, w: 0.1 }, { x: 0.5, w: 0.1 }] as unknown as Parameters<typeof runningPath>[0]
    expect(runningPath(bins, [1, 4], 4)).toBe('M100,100 L100,100 L200,75 L500,75 L600,0 L1000,0 L1000,100 Z')
    expect(runningPath([], [], 0)).toBe('')
  })
})
