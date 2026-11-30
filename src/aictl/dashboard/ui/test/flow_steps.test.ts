import { describe, expect, it } from 'vitest'
import type { FlowEvent } from '../src/data/contract.gen'
import { flowModel } from '../src/drawer/flowModel'
import {
  callCount, callMetrics, callTitle, countedSteps, GAP_S, matchesReference, rowsOf, skillEvidence, skillTitle, SKILL_FOLD_S, stepsOf, stepTitle, toolMetrics, totalsOf, waitLabel,
} from '../src/drawer/flowSteps'

const event = (type: string, ts: number, extra: Partial<FlowEvent> = {}): FlowEvent =>
  ({ type, ts, source: 'store', rt_tokens: null, cum_tokens: null, ...extra })
const tokens = (input: number, output: number, cache_read = 0, cache_creation = 0) => ({ input, output, cache_read, cache_creation })
const placed = (events: FlowEvent[]) => flowModel(events).events

describe('DRW-FL-03 · Flow steps', () => {
  it('makes one step of a model round and the parallel tool calls it issued', () => {
    const steps = stepsOf(placed([
      event('user_message', 1, { message: 'Fix it' }),
      event('api_call', 2, { model: 'claude-opus-5-5', tokens: tokens(2, 380, 60000, 500), duration_ms: 2400 }),
      event('tool_use', 2, { to: 'Bash', target: 'ls', duration_ms: 50, output_bytes: 4000 }),
      event('tool_use', 2.5, { to: 'Read', target: 'a.py', duration_ms: 10, output_bytes: 800 }),
      event('tool_use', 2.6, { to: 'Bash', target: 'grep x', duration_ms: 30, success: false, exit_code: 1 }),
      event('api_call', 5, { model: 'claude-opus-5-5', tokens: tokens(2, 90) }),
    ]))
    expect(steps.map(step => [step.kind, step.tools.length])).toEqual([['prompt', 0], ['round', 3], ['round', 0]])
    expect(steps[1].model).toBe('claude-opus-5-5')
    expect(steps[1].failed).toBe(true)
    expect(steps[1].end).toBeCloseTo(2.63)
  })

  it('keeps the rounds of two agents apart and follows the server step numbers across windows', () => {
    const local = stepsOf(placed([
      event('api_call', 1, { model: 'm' }), event('api_call', 1.5, { model: 'sub', agent_id: 'a1' }),
      event('tool_use', 2, { to: 'Bash' }), event('tool_use', 2, { to: 'Grep', agent_id: 'a1' }),
    ]))
    expect(local.map(step => step.tools.map(tool => tool.to))).toEqual([['Bash'], ['Grep']])
    // A window that starts in the middle of step 7 still puts its tool calls under step 7.
    const paged = stepsOf(placed([
      event('tool_use', 3, { to: 'Read', step: 7, step_n: 7 }), event('api_call', 4, { model: 'm', step: 8, step_n: 8, request_n: 5 }),
      event('tool_use', 4, { to: 'Bash', step: 8, step_n: 8 }), event('tool_use', 4.2, { to: 'Bash', step: 8, step_n: 8 }),
    ]))
    expect(paged.map(step => [step.n, step.kind, step.tools.length])).toEqual([[7, 'tool', 1], [8, 'round', 2]])
    expect(paged[1].call?.request_n).toBe(5)
    expect(callMetrics(paged[1].call!).map(metric => metric.text).join(' ')).not.toMatch(/req/)
  })

  it('groups by the step identity and shows only the number counted from the session start', () => {
    // Older windows of a flow not read from its start carry identities of zero and below and no step_n: the steps
    // are grouped as the server grouped them, and their number is not shown ("#–"), never as 0 or -22.
    const steps = stepsOf(placed([
      event('api_call', 1, { model: 'm', step: -3, request_n: 40 }), event('tool_use', 1.5, { to: 'Bash', step: -3 }),
      event('user_message', 2, { step: 0, turn_index: 12 }), event('api_call', 3, { model: 'm', step: 1, request_n: 41 }),
    ]))
    expect(steps.map(step => [step.id, step.n, step.events.length])).toEqual([['step:-3', undefined, 2], ['step:0', undefined, 1],
      ['step:1', undefined, 1]])
    const numbered = stepsOf(placed([event('api_call', 1, { model: 'm', step: -3, step_n: 15372 })]))
    expect(numbered[0].n).toBe(15372)
  })

  it('marks a model change and leaves a repeated model quiet', () => {
    const steps = stepsOf(placed([
      event('api_call', 1, { model: 'claude-opus-5-5' }), event('api_call', 2, { model: 'claude-opus-5-5' }),
      event('api_call', 3, { model: 'claude-sonnet-5-5' }),
    ]))
    expect(steps.map(step => step.modelChanged)).toEqual([false, false, true])
  })

  it('puts a wait marker between steps more than GAP_S apart, measured from the last result', () => {
    const steps = stepsOf(placed([
      event('api_call', 0, { model: 'm' }), event('tool_use', 0, { to: 'Bash', duration_ms: 20_000 }),
      event('api_call', 20 + GAP_S - 1, { model: 'm' }),
      event('user_message', 20 + GAP_S - 1 + 175),
    ]))
    const rows = rowsOf(steps)
    expect(rows.map(row => row.type)).toEqual(['step', 'step', 'gap', 'step'])
    const gap = rows[2]
    expect(gap.type === 'gap' && [Math.round(gap.seconds), gap.before]).toEqual([175, 'prompt'])
    expect(waitLabel(175)).toBe('2 m 55 s')
    expect(waitLabel(42)).toBe('42 s')
    expect(waitLabel(3 * 3600 + 120)).toBe('3 h 2 m')
  })

  it('counts a long model reply as work, not as a wait: a request is recorded when its reply arrived', () => {
    // The tool ends at 20 s; the next request is recorded at 80 s after a 55 s reply, so it was sent at 25 s.
    const steps = stepsOf(placed([
      event('api_call', 0, { model: 'm' }), event('tool_use', 0, { to: 'Bash', duration_ms: 20_000 }),
      event('api_call', 80, { model: 'm', duration_ms: 55_000 }),
    ]))
    expect(steps[1].start).toBe(25)
    expect(rowsOf(steps).map(row => row.type)).toEqual(['step', 'step'])
  })

  it('totals the loaded steps without counting an unpriced call as free', () => {
    const totals = totalsOf(stepsOf(placed([
      event('user_message', 0),
      event('api_call', 1, { tokens: tokens(10, 20, 300, 40), cost_usd: 0.5, duration_ms: 1000 }),
      event('tool_use', 1, { to: 'Bash', duration_ms: 200, success: false }),
      event('api_call', 9, { tokens: tokens(1, 2), is_error: true }),
    ])))
    expect(totals).toMatchObject({ steps: 3, requests: 2, tools: 1, failures: 2, prompts: 1, input: 11, output: 22,
      cacheRead: 300, cacheWrite: 40, cost: 0.5, costCalls: 1, toolMs: 200, wall: 9 })
  })
})

describe('DRW-FL-04 · Step numbers', () => {
  it('shows every reported number of a call and leaves absent ones out', () => {
    const call = event('api_call', 1, { request_n: 3, tokens: tokens(2, 383, 274575, 553), duration_ms: 4436, ttft_ms: 900,
      cost_usd: 0.065, finish_reason: 'tool_use', reasoning_tokens: 120 })
    expect(callMetrics(call).map(metric => metric.text)).toEqual(
      ['in 2', 'out 383', 'cache r 275 k', 'cache w 553', 'think 120 tok', '4.4 s', 'TTFT 900 ms', '$0.07', 'tool_use'])
    expect(callMetrics(event('api_call', 1)).map(metric => metric.key)).toEqual([])
    expect(callMetrics(call).every(metric => metric.title.length > 10)).toBe(true)
  })

  it('labels the result tokens of a tool call as an estimate from its size', () => {
    const metrics = toolMetrics(event('tool_use', 1, { input_bytes: 120, output_bytes: 30_000, duration_ms: 56, exit_code: 0, confirm: 'denied' }))
    expect(metrics.map(metric => metric.text)).toEqual(['120 B', '30 KB', '≈7.5 k tok est.', '56 ms', 'exit 0', 'denied'])
    expect(metrics.map(metric => metric.icon && metric.label)).toEqual(['Payload out', 'Payload in', undefined, undefined, undefined, 'Approval'])
    expect(metrics.find(metric => metric.key === 'resultTokens')?.title).toMatch(/estimate/i)
    expect(toolMetrics(event('tool_use', 1, { duration_ms: 3 })).map(metric => metric.text)).toEqual(['payload not reported', '3 ms'])
  })

})

describe('DRW-FL-09 · Calls titled by the program they ran', () => {
  const round = (...tools: FlowEvent[]) => stepsOf(placed([event('api_call', 1, { model: 'gpt-6.2-astra', request_n: 7 }), ...tools]))[0]

  it('names each call of a round by its program, or its tool when the command does not name one plainly', () => {
    const step = round(
      event('tool_use', 1, { to: 'powershell', target: "$ErrorActionPreference='Stop'; git status --short | Select-Object -First 5", output_bytes: 900 }),
      event('tool_use', 1.1, { to: 'powershell', target: 'python -m pytest -q', input_bytes: 40, output_bytes: 120_000 }),
      event('tool_use', 1.2, { to: 'Read', target: 'a.py' }),
      event('tool_use', 1.3, { to: 'Bash', target: '$x.Dispose()' }),
    )
    expect(step.tools.map(callTitle)).toEqual(['git +1', 'pytest', 'Read', 'Bash'])
    expect(stepTitle(step)).toBe('git +1, pytest, Read, Bash')
    expect(stepTitle(round(event('tool_use', 1, { to: 'Bash', target: 'git add -A' }), event('tool_use', 1.1, { to: 'Bash', target: 'git commit -m x' }))))
      .toBe('git (2 calls)')
    expect(callCount(1)).toBe('1 call')
  })

  it('labels the model where it starts or changes, not on every round', () => {
    const steps = stepsOf(placed([
      event('api_call', 1, { model: 'gpt-6.2-astra' }), event('api_call', 2, { model: 'gpt-6.2-astra' }),
      event('api_call', 3, { model: 'claude-opus-5-5' }), event('api_call', 4, { model: 'claude-opus-5-5' }),
      event('api_call', 5, { model: 'claude-opus-5-5', agent_id: 'sub' }),
    ]))
    expect(steps.map(step => step.modelShown)).toEqual([true, false, true, false, true])
  })
})

describe('DRW-FL-17 · A skill use is drawn once, with all its evidence', () => {
  const call = (ts: number, step: number, skill: string, extra: Partial<FlowEvent> = {}) =>
    event('tool_use', ts, { step, to: 'skill', params: JSON.stringify({ skill }), duration_ms: 260, ...extra })
  const record = (ts: number, step: number, name: string, phase = 'invoked', source = 'skill.invoked') =>
    event('skill_event', ts, { step, name, phase, source, step_key: `skill:${name}:${ts}:${phase}` })

  it('folds the record a tool writes after a Skill call into the round that made the call', () => {
    const steps = stepsOf(placed([
      event('user_message', 1, { step: 1, message: 'Review it' }),
      event('api_call', 5, { step: 2, model: 'm', duration_ms: 3000 }),
      call(5, 2, 'doc-types'),
      record(5.3, 3, 'doc-types'),
      event('api_call', 9, { step: 4, model: 'm', duration_ms: 2000 }),
      call(9, 4, 'design-document'), call(9, 4, 'work-list'),
      record(9.3, 5, 'work-list'), record(9.3, 6, 'design-document'),
    ]))
    expect(steps.map(step => step.kind)).toEqual(['prompt', 'round', 'round'])
    expect(steps[1].skills.map(use => [use.name, use.phases, use.sources])).toEqual([['doc-types', ['call', 'invoked'], ['skill.invoked']]])
    expect(steps[2].skills.map(use => use.name)).toEqual(['design-document', 'work-list'])
    expect(steps[2].skills.every(use => use.records.length === 1)).toBe(true)
    // The server counts the folded records as steps: the count of loaded steps still matches its total.
    expect(steps[1].folded).toBe(1)
    expect(countedSteps(steps)).toBe(6)
    // The row names the skills, not "Skill (2 calls)".
    expect(stepTitle(steps[1])).toBe('Skill doc-types')
    expect(stepTitle(steps[2])).toBe('Skills design-document, work-list')
    expect(skillEvidence(steps[1].skills[0])).toBe('called by the model · invoked')
    expect(skillTitle(steps[1].skills[0])).toContain('The model called the Skill tool (260 ms).')
  })

  it('still finds a folded record by a reference from another tab', () => {
    const steps = stepsOf(placed([event('api_call', 5, { step: 2, model: 'm' }), call(5, 2, 'doc-types'), record(5.3, 3, 'doc-types')]))
    const reference = { field: 'step_key', id: 'skill:doc-types:5.3:invoked' }
    expect(steps.find(step => step.events.some(item => matchesReference(item, reference)))).toBe(steps[0])
  })

  it('gives each of two calls of one skill its own record', () => {
    const [round] = stepsOf(placed([event('api_call', 5, { step: 2, model: 'm' }), call(5, 2, 'doc-types'), call(5, 2, 'doc-types'),
      record(5.3, 3, 'doc-types'), record(5.3, 4, 'doc-types')]))
    expect(round.skills.map(use => use.records.length)).toEqual([1, 1])
  })

  it('keeps the row of a skill with no call near it, and joins its records into that one row', () => {
    const steps = stepsOf(placed([
      event('api_call', 5, { step: 1, model: 'm' }),
      record(6, 2, 'plain-writing', 'loaded', 'session_loaded_files'),
      record(6.5, 3, 'plain-writing', 'invoked', 'skill_uses'),
      // The same skill used again long after is another use.
      record(6 + SKILL_FOLD_S + 30, 4, 'plain-writing', 'loaded', 'session_loaded_files'),
      // A call of another agent is not the call of this record.
      event('api_call', 200, { step: 5, model: 'm', agent_id: 'sub' }), call(200, 5, 'code-tool', { agent_id: 'sub' }),
      record(200.2, 6, 'code-tool'),
    ]))
    expect(steps.map(step => [step.kind, step.skills.map(use => use.phases.join('+'))])).toEqual([
      ['round', []], ['skill', ['loaded+invoked']], ['skill', ['loaded']], ['round', ['call']], ['skill', ['invoked']]])
    expect(stepTitle(steps[1])).toBe('Skill plain-writing · loaded · invoked')
    expect(skillTitle(steps[1].skills[0])).toContain('The store holds no Skill tool call for this use.')
    expect(skillTitle(steps[1].skills[0])).toContain('Loaded: its file was read into the context.')
  })
})
