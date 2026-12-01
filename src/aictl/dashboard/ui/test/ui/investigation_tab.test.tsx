// @vitest-environment jsdom
import { flush } from 'solid-js'
import { beforeEach, describe, expect, it } from 'vitest'
import { setNodes } from '../../src/data/nodeNames'
import { barHeights, milestones, startable, subagentId, turnText, type Answer } from '../../src/drawer/investigationModel'
import type { TabProps } from '../../src/drawer/shared'
import Investigation from '../../src/drawer/tabs/Investigation'
import type { DrawerProps } from '../../src/shell/drawerTypes'
import { installDom, layoutHeaders, mount } from './dom'

const T0 = 1_794_405_020
const turn = (n: number, extra: Record<string, unknown> = {}) => ({ turn: n, ts: T0 + n * 100, first_ts: T0 + n * 100, requests: 2, calls: 3,
  failures: 0, commits: 0, writes: 1, cost_usd: 1, duration_s: 60, ctx_peak: 1000, spawns: 0, ...extra })
const turns = [turn(0, { ts: undefined }), turn(1), turn(2, { cost_usd: 875.44, commits: 4, failures: 2 })]
const report = {
  investigation_id: 'i1', session_id: 's', status: 'done', run: 2, finished_at: T0 + 9000, covered_through: T0 + 8000,
  covered_requests: 3, covered_tool_calls: 6, covered_turns: 2, sections_computed: 0, sections_reused: 7, sections_failed: 0, text_kept: true,
  sections: [
    { section: 'summary', items: 0, data: { started_ts: T0 - 60, first_prompt_ts: T0, first_commit_ts: T0 + 400, subagents_completed: 1 } },
    { section: 'turns', items: 3, data: { turns: 2, before_first_prompt: 1, totals: { cost_usd: 876.44, failures: 2 },
      focus: { costliest: { turn: 2, value: 875.44, ts: T0 + 200 }, most_commits: { turn: 2, value: 4, ts: T0 + 200 }, longest: null } } },
    { section: 'commands', items: 2, data: { keys: 2, calls: 6, failed: 1 } },
    { section: 'files', items: 0, data: { files: 0 } },
    { section: 'subagents', items: 1, data: { subagents: 1, cost_usd: 0.4 } },
    { section: 'commits', items: 0, data: { commits: 0 } },
    { section: 'memory', items: 0, data: { updates: 0 } },
  ],
}
const items: Record<string, Answer['items']> = {
  turns: turns.map((detail, ordinal) => ({ ordinal, kind: 'turn', ts: detail.ts, name: String(detail.turn), detail })),
  commands: [
    { ordinal: 0, kind: 'command', name: 'Bash › git › commit', detail: { tool_name: 'Bash', detail_kind: 'program', detail: 'git › commit',
      calls: 4, failed: 1, exit_codes: { 1: 1 }, top_targets: [{ target: 'git commit -m x', calls: 3 }] } },
    { ordinal: 1, kind: 'command', name: 'Read', detail: { tool_name: 'Read', detail_kind: '', detail: '', calls: 2, failed: 0 } },
  ],
  subagents: [{ ordinal: 0, kind: 'subagent', name: 'explore', agent_id: 'a1', detail: { agent_id: 'a1', cost_usd: 0.4 } }],
}

function tabFor(answer: Answer, opened: unknown[], paths: string[] = []) {
  const detail = (path: () => string | undefined) => Object.assign(() => {
    const asked = path()
    if (!asked) return undefined
    paths.push(asked)
    const section = new URL(asked, 'http://x').searchParams.get('section')
    return { data: section ? { ...answer, items: items[section] ?? [] } : answer, status: 'ready' as const, error: null }
  }, { retry() {} })
  return { shell: { ctx: { copy() {}, scope: () => 'local', nodeId: () => null, detail }, open: (entry: unknown) => opened.push(entry) } as unknown as DrawerProps,
    entry: { type: 'agent', id: 's', tab: 'investigation' }, detail: () => undefined, agent: () => undefined, runtime: () => undefined,
    session: () => 's' } as unknown as TabProps
}

beforeEach(() => { installDom(); layoutHeaders() })

describe('DRW-IN-01 · The Investigation tab draws the stored report, every figure with its data and a link', () => {
  it('names each focus turn with the value that picked it, and opens it in Flow', () => {
    const opened: unknown[] = []
    const { host, dispose } = mount(() => <Investigation {...tabFor({ investigation: report, source: 'store' } as Answer, opened)} />)
    expect(host.querySelector('[data-investigation-status]')?.textContent).toContain('Run 2')
    const costliest = host.querySelector<HTMLButtonElement>('[data-focus="costliest"]')!
    expect(costliest.textContent).toBe('CostliestTurn 2$875')
    expect(costliest.title).toMatch(/^Costliest: turn 2, \$875\.44, .+\. Click to open it in Flow\.$/)
    // A figure no turn has (no turn has a duration) is not offered.
    expect(host.querySelector('[data-focus="longest"]')).toBeNull()
    costliest.click()
    expect(opened).toEqual([{ type: 'agent', id: 's', tab: 'flow', promptAt: T0 + 200 }])
    dispose()
  })

  it('draws one bar per prompted turn, each with every figure of its turn on hover', () => {
    const opened: unknown[] = []
    const { host, dispose } = mount(() => <Investigation {...tabFor({ investigation: report, source: 'store' } as Answer, opened)} />)
    const titles = Array.from(host.querySelectorAll('svg title')).map(title => title.textContent)
    expect(titles).toHaveLength(2)
    expect(titles[1]).toMatch(/^Turn 2 · .+ · Cost: \$875\.44 · Requests: 2 · Tool calls: 3 · Failed calls: 2 · Commits: 4 · File writes: 1 · Duration: 1 min · Context peak: 1,000 tokens\. Click to open turn 2 in Flow\.$/)
    host.querySelectorAll<SVGGElement>('svg g')[1].dispatchEvent(new MouseEvent('click', { bubbles: true }))
    expect(opened).toEqual([{ type: 'agent', id: 's', tab: 'flow', promptAt: T0 + 200 }])
    dispose()
  })

  it('reads a long list only when asked, and opens a command by its call key', () => {
    const opened: unknown[] = []
    const paths: string[] = []
    const { host, dispose } = mount(() => <Investigation {...tabFor({ investigation: report, source: 'store' } as Answer, opened, paths)} />)
    expect(paths.some(path => path.includes('section=commands'))).toBe(false)
    const list = Array.from(host.querySelectorAll('button')).find(button => button.textContent === 'List the 2 commands')!
    list.click()
    flush()
    expect(paths.some(path => path.includes('section=commands') && path.includes('run=2'))).toBe(true)
    const command = host.querySelector<HTMLButtonElement>('button[aria-label*="Bash › git › commit"]')!
    command.click()
    flush()
    expect(opened).toEqual([{ type: 'tool', name: 'Bash', group: { kind: 'program', detail: 'git › commit' } }])
    // A list with no rows is said, not offered.
    expect(Array.from(host.querySelectorAll('button')).some(button => button.textContent === 'No files')).toBe(true)
    dispose()
  })

  it('offers to investigate a session not investigated yet', () => {
    const { host, dispose } = mount(() => <Investigation {...tabFor({ investigation: null, source: 'store' }, [])} />)
    expect(host.textContent).toContain('This session has not been investigated yet.')
    expect(Array.from(host.querySelectorAll('button')).map(button => button.textContent)).toContain('Investigate')
    dispose()
  })
})

describe('DRW-IN-02 · The links and the start rule of an investigation', () => {
  it('names a subagent by its drawer id, qualified by the session node outside This node', () => {
    expect(subagentId('s', 'a1')).toBe('s/a1')
    expect(subagentId('["n1","s"]', 'a1')).toBe('["n1","s/a1"]')
  })

  it('runs on the node that serves the dashboard, over the session raw id', () => {
    setNodes('n1', ['n1', 'n2'])
    flush()
    expect(startable('local', 's')).toEqual({ id: 's' })
    expect(startable('fleet', '["n1","s"]')).toEqual({ id: 's' })
    expect(startable('fleet', '["n2","s"]').id).toBeUndefined()
    expect(startable('fleet', '["n2","s"]').reason).toMatch(/recorded on node \[1\]/)
    expect(startable('local', undefined).id).toBeUndefined()
  })

  it('orders the milestones in time with their offset from the start, and scales the bars to the largest', () => {
    expect(milestones({ started_ts: 10, first_commit_ts: 70, first_prompt_ts: 20 }).map(row => [row.label, row.after_s]))
      .toEqual([['Session started', 0], ['First prompt', 10], ['First commit', 60]])
    expect(barHeights([{ c: 1 }, { c: 4 }, {}], 'c')).toEqual([0.25, 1, 0])
    expect(turnText({ turn: 3, cost_usd: 2 }, () => 'then')).toBe('Turn 3 · Cost: $2.00')
  })
})
