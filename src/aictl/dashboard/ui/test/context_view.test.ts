import { describe, expect, it } from 'vitest'
import type { DetailAgent } from '../src/data/contract.gen'
import { additionsOf, agentsOf, compositionOf, curveOf, promptGroups, resultsOf } from '../src/drawer/contextView'
import { contextLead } from '../src/drawer/tabs/Context'

describe('CTX-VIEW · what an agent\'s context held and how it moved', () => {
  it('names the real calls of a sampled curve and finds a compaction\'s fall', () => {
    // Two calls a point: the third point stands for calls 5 and 6, the sixth point for calls 11 and 12.
    const curve = curveOf([20_000, 60_000, 150_000, 210_000, 30_000, 40_000], 2, 12)
    expect(curve.points[2]).toEqual({ call: 5, to: 6, tokens: 150_000 })
    expect(curve.peak).toEqual({ call: 7, to: 8, tokens: 210_000 })
    expect(curve.drops).toEqual([{ call: 9, before: 210_000, after: 30_000 }])
    expect(curve.calls).toBe(12)
    // A small dip is not a compaction.
    expect(curveOf([100_000, 97_000, 99_000]).drops).toEqual([])
  })

  it('splits the last request into its parts, what was not itemized and what was free', () => {
    const detail = { context: { prompt_limit: 272_000, breakdown: { at_ts: 5, total: 100_289, limit: 272_000,
      rest: { key: 'rest', label: 'Not itemized', tokens: 54_171 },
      parts: [{ key: 'tool_definitions', label: 'Tool definitions', tokens: 33_704, items: [] },
        { key: 'system_prompt', label: 'System prompt', tokens: 11_035, items: [{ name: 'tools', tokens: 3016, estimated: true }] },
        { key: 'conversation', label: 'Conversation', tokens: 1_379, items: [] }] } } } as unknown as DetailAgent
    const { slices, total, window } = compositionOf(detail)
    expect(slices.map(slice => [slice.key, slice.tokens])).toEqual([['rest', 54_171], ['tool_definitions', 33_704],
      ['system_prompt', 11_035], ['conversation', 1_379]])
    expect([total, window]).toEqual([100_289, 272_000])
    // One colour, one meaning: blue is the context's size elsewhere in the tab, so no part of a request is blue.
    expect(slices.map(slice => slice.colour)).not.toContain('var(--color-series-1)')
    expect(new Set(slices.map(slice => slice.colour)).size).toBe(slices.length)
  })

  it('groups the system prompt with the reader\'s own files first, each by its name', () => {
    const groups = promptGroups([
      { name: 'Skills: 42 skills', tokens: 3743, estimated: true }, { name: 'tools', tokens: 3016, estimated: true },
      { name: 'docs-lead.agent.md', path: '/r/.github/agents/docs-lead.agent.md', tokens: 991, estimated: true },
      { name: 'code_change_instructions', tokens: 705, estimated: true },
    ])
    expect(groups.map(group => [group.key, group.tokens])).toEqual([['files', 991], ['skills', 3743], ['tools', 3016], ['builtin', 705]])
    expect(groups[0].items[0].name).toBe('docs-lead')
  })

  it('names an addition by the call that made it, and gathers tool results by what they read', () => {
    const detail = {
      context: { breakdown: { heaviest: [{ kind: 'Tool results', name: 'bash', tokens: 2256, ts: 1000 },
        { kind: 'Replies and tool calls', name: null, tokens: 750, ts: 900 }] } },
      tool_calls: [
        { ts: 1030, name: 'bash', target: 'make test', output_bytes: 800, failed: false },
        { ts: 1100, name: 'view', target: '/r/a.c', output_bytes: 20_000, failed: false },
        { ts: 1200, name: 'view', target: '/r/a.c', output_bytes: 30_000, failed: true },
        { ts: 1300, name: 'view', target: '/r/b.c', output_bytes: 40_000, failed: false },
      ],
    } as unknown as DetailAgent
    expect(additionsOf(detail)[0]).toEqual({ ts: 1000, kind: 'Tool results', tool: 'bash', target: 'make test', tokens: 2256 })
    expect(resultsOf(detail.tool_calls).map(row => [row.target, row.reads, row.bytes, row.largest, row.failed]))
      .toEqual([['/r/a.c', 2, 50_000, 30_000, 1], ['/r/b.c', 1, 40_000, 40_000, 0], ['make test', 1, 800, 800, 0]])
  })

  it('ranks the subagents by peak under their titles, and says the figures in one sentence', () => {
    const detail = {
      subagents: [{ id: 's/a', title: 'Check memory' }],
      context: { by_agent: [{ agent_id: '', address: 's', calls: 4, first: 1, peak: 9, last: 2 },
        { agent_id: 'b', address: 's/b', calls: 2, first: 1, peak: 50, last: 3 },
        { agent_id: 'a', address: 's/a', calls: 3, first: 1, peak: 70, last: 4 }] },
    } as unknown as DetailAgent
    const { main, subagents } = agentsOf(detail)
    expect(main?.name).toBe('main agent')
    expect(subagents.map(row => row.name)).toEqual(['Check memory', 'b'])
    expect(contextLead({ last: 100_289, first: 22_798, peak: 206_333, calls: 472, prompt_limit: 272_000 }, 311, { count: 1, tokens: 194_627 }))
      .toBe('The last request sent 100,289 tokens, 37 % of the 272,000-token window. Over 472 model calls the context went from '
        + '22,798 to a peak of 206,333 around call 311 (76 % of the window); a compaction freed 194,627 tokens.')
  })
})
