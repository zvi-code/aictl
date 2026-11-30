import { describe, expect, it } from 'vitest'
import type { BoardAgentRow, SessionEvidenceRow } from '../src/data/contract.gen'
import { existence, folderGroups, TOP_FOLDER, viewable } from '../src/drawer/artifactModel'
import { sharedValues, uniformColumns, varyingColumns } from '../src/drawer/columnModel'
import { stepLabel, stepRows, stepTokens, tokenDetail } from '../src/drawer/evidenceModel'
import { NO_ROLE, roleGroups, sessionCost } from '../src/drawer/teamModel'

describe('Drawer columns · empty and constant columns', () => {
  const rows = [{ a: 1, b: 'x', c: null, d: [1] }, { a: 2, b: 'x', c: undefined, d: [1] }]

  it('finds a column empty on every row and one holding the same value on every row', () => {
    expect([...uniformColumns(rows, ['a', 'b', 'c', 'd', 'e'])]).toEqual([['b', 'x'], ['c', undefined], ['d', [1]], ['e', undefined]])
  })

  it('keeps a single row\'s values, which are its own, but drops its empty columns', () => {
    expect([...uniformColumns([{ a: 1, b: null }], ['a', 'b'])]).toEqual([['b', undefined]])
    expect(uniformColumns([], ['a']).size).toBe(0)
  })

  it('keeps the varying columns, in order and in their own shape, and the ones asked to stay', () => {
    expect(varyingColumns(['a', ['b', 'B'], 'c'] as const, rows)).toEqual(['a'])
    expect(varyingColumns(['a', ['b', 'B'], 'c'] as const, rows, ['b'])).toEqual(['a', ['b', 'B']])
  })

  it('states each shared value once, with its label, and leaves the empty columns out', () => {
    expect(sharedValues(rows, { a: 'A', b: 'B', c: 'C' })).toEqual([{ key: 'b', label: 'B', value: 'x' }])
  })
})

const agent = (role: string | null, extra: Partial<BoardAgentRow> = {}) =>
  ({ id: `${role}-${Math.random()}`, agent_type: role, role, primary_model: `${role}-model`, cost_usd: 1, tool_calls: 1, failures: 0,
    started_at: 0, ended_at: 10, ...extra }) as BoardAgentRow

describe('Team · subagents by role', () => {
  it('groups by agent type, costliest role first, with each role\'s agents costliest first', () => {
    const groups = roleGroups([agent('a', { cost_usd: 1 }), agent('b', { cost_usd: 5, id: 'b1' }), agent('b', { cost_usd: 9, id: 'b2' }), agent('a', { cost_usd: 2 })])
    expect(groups.map(group => [group.role, group.agents.length, group.cost])).toEqual([['b', 2, 14], ['a', 2, 3]])
    expect(groups[0].agents.map(row => row.id)).toEqual(['b2', 'b1'])
  })

  it('falls back to the role field, then to a stated absence of a role', () => {
    const groups = roleGroups([agent(null, { role: 'reviewer' }), agent(null, { role: null })])
    expect(groups.map(group => group.role).sort()).toEqual([NO_ROLE, 'reviewer'])
  })

  it('sums what is recorded and keeps a measure no agent records missing, not zero', () => {
    const [group] = roleGroups([agent('a', { cost_usd: null, failures: null, tool_calls: 3 }), agent('a', { cost_usd: null, failures: null, tool_calls: 4 })])
    expect(group.cost).toBeNull()
    expect(group.failures).toBeNull()
    expect(group.toolCalls).toBe(7)
  })

  it('spreads durations with median and max, and counts only agents with a start and an end', () => {
    const [group] = roleGroups([agent('a', { ended_at: 10 }), agent('a', { ended_at: 30 }), agent('a', { ended_at: 100 }), agent('a', { ended_at: null })])
    expect(group.durations).toEqual([10, 30, 100])
    expect([group.median, group.max]).toEqual([30, 100])
  })

  it('lists the models of a role, the most used first', () => {
    const [group] = roleGroups([agent('a', { primary_model: 'x' }), agent('a', { primary_model: 'y' }), agent('a', { primary_model: 'y' })])
    expect(group.models).toEqual(['y', 'x'])
  })

  it('measures against the session cost, adding the subagents when the record leaves them out', () => {
    const subagents = [agent('a', { cost_usd: 2 }), agent('a', { cost_usd: 3 })]
    expect(sessionCost({ cost_usd: 10, includes_subagents: true }, subagents)).toBe(10)
    expect(sessionCost({ cost_usd: 10, includes_subagents: false }, subagents)).toBe(15)
    expect(sessionCost(undefined, subagents)).toBe(5)
  })
})

describe('Artifacts · folders of the listed rows', () => {
  it('counts, sums and spans each folder, the largest first, with the session folder as the top level', () => {
    const groups = folderGroups([
      { folder: 'policies', size_bytes: 100, mtime: 30 }, { folder: 'policies', size_bytes: 50, mtime: 10 },
      { folder: '', size_bytes: 500, mtime: 20, first_ts: 5 }, { folder: 'snapshots', size_bytes: null, mtime: null },
    ])
    expect(groups).toEqual([
      { folder: TOP_FOLDER, count: 1, bytes: 500, first: 5, last: 20 },
      { folder: 'policies', count: 2, bytes: 150, first: 10, last: 30 },
      { folder: 'snapshots', count: 1, bytes: null },
    ])
  })

  it('says a presence nobody checked is not checked, and offers text only where the index allows it', () => {
    expect([existence(true), existence(false), existence(null)]).toEqual(['yes', 'missing', 'not checked'])
    expect([viewable({ viewable: true }), viewable({}), viewable({ viewable: false }), viewable({ viewable: true, exists: false })])
      .toEqual([true, true, false, false])
  })
})

describe('Source steps · one Step column', () => {
  const step = (extra: Partial<SessionEvidenceRow>) =>
    ({ step_key: 'k', session_id: 's', kind: 'message', source: 'assistant.message', tool: 'copilot-cli', ts: 1, text_status: 'not_reported', text_preview: null, ...extra }) as SessionEvidenceRow

  it('names a step by its kind and phase, in words, and by its kind alone when it has no phase', () => {
    expect(stepLabel(step({ kind: 'session_command', phase: 'final_answer' }))).toBe('session command · final answer')
    expect(stepLabel(step({ phase: null }))).toBe('message')
  })

  it('adds input and output tokens, and keeps a step that reports neither without a count', () => {
    expect(stepTokens(step({ input_tokens: 10, output_tokens: 5 }))).toBe(15)
    expect(stepTokens(step({ input_tokens: 10 }))).toBe(10)
    expect(stepTokens(step({}))).toBeUndefined()
    expect(tokenDetail(step({ input_tokens: 1200 }))).toBe('Input 1,200 · output not reported tokens')
    expect(tokenDetail(step({}))).toBeUndefined()
  })

  it('shows a preview only of text the source kept', () => {
    const [kept, dropped] = stepRows([step({ text_status: 'captured', text_preview: 'hello' }), step({ text_preview: 'hidden' })])
    expect([kept.preview, dropped.preview]).toEqual(['hello', '—'])
    expect(kept.step).toBe('message')
  })
})
