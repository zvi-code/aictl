// @vitest-environment jsdom
import { flush } from 'solid-js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Answer } from '../../src/drawer/investigationModel'
import Investigations from '../../src/panels/investigations/Investigations'
import { layoutMarks, squarify } from '../../src/panels/investigations/charts'
import { distinctNames, extraFocus, shortAgent, failuresByKey, keyGroup, maxConcurrent, percentile, turnWindow } from '../../src/panels/investigations/model'
import type { PanelContext } from '../../src/panels/types'
import { installDom, layoutHeaders, mount } from './dom'

const T0 = 1_794_405_020
const turn = (n: number, extra: Record<string, unknown> = {}) => ({ turn: n, ts: T0 + n * 100, first_ts: T0 + n * 100, last_ts: T0 + n * 100 + 60,
  requests: 2, main_requests: 1, calls: 3, failures: 0, commits: 0, writes: 0, cost_usd: 1, duration_s: 60, ctx_first: 100, ctx_peak: 400,
  spawns: 0, prompt_bytes: 20, origin: 'human', ...extra })
const turns = [turn(0, { ts: undefined }), turn(1, { writes: 2 }),
  turn(2, { cost_usd: 875.44, commits: 4, failures: 2, prompt_bytes: 212, preview: 'make it so',
    failures_by_key: [{ key: 'Bash › cargo › test', tool_name: 'Bash', detail_kind: 'program', detail: 'cargo › test', failed: 2,
      exit_codes: { 101: 2 }, recovered: true, next_success_s: 252, calls_until_success: 3 },
      { key: 'edit', tool_name: 'edit', detail_kind: '', detail: '', failed: 1, exit_codes: {}, recovered: true, next_success_s: 5, calls_until_success: 1 }],
    steps: [{ kind: 'workflow', label: 'Workflow', count: 4 }, { kind: 'test', label: 'cargo › test', count: 9 }],
    activity: { start: T0 + 200, step_s: 1.25, calls: [3, 0, 5], main: [1, 0, 5], failed: [0, 0, 2], writes: [0, 0, 1], commits: [0, 1, 0] } })]
const report = {
  investigation_id: 'i1', session_id: 's', status: 'done', run: 3, finished_at: T0 + 9000, covered_through: T0 + 8000, covered_turns: 2,
  sections_computed: 7, sections_reused: 0, sections_failed: 0,
  sections: [
    { section: 'turns', items: 3, data: { turns: 2, totals: { cost_usd: 876.44 },
      focus: { costliest: { turn: 2, value: 875.44, ts: T0 + 200 }, most_commits: { turn: 2, value: 4, ts: T0 + 200 } } } },
    { section: 'summary', items: 0, data: { started_ts: T0, first_prompt_ts: T0 + 100, first_commit_ts: T0 + 250 } },
    { section: 'commands', items: 1, data: { keys: 1, calls: 6, failed: 2 } },
    { section: 'files', items: 1, data: { reads: 3, writes: 2, written: 1 } },
    { section: 'subagents', items: 2, data: { subagents: 2, completed: 2, structured_results: 1 } },
  ],
}
const items: Record<string, Answer['items']> = {
  turns: turns.map((detail, ordinal) => ({ ordinal, kind: 'turn', ts: detail.ts, name: String(detail.turn), detail })),
  commands: [{ ordinal: 0, kind: 'command', name: 'Bash › cargo › test', detail: { tool_name: 'Bash', detail_kind: 'program', detail: 'cargo › test',
    calls: 6, failed: 2, exit_codes: { 101: 2 }, top_targets: [{ target: 'cargo test -p kb', calls: 5 }] } }],
  files: [{ ordinal: 0, kind: 'file', name: '/repo/src/volume.rs', detail: { path: '/repo/src/volume.rs', reads: 3, writes: 2, read_agents: 1, write_agents: 1,
    edits: [{ ts: T0 + 210, tool_name: 'Edit', lines_added: 3, lines_removed: 1, agent_id: 'a1', turn: 2 }, { ts: T0 + 230, tool_name: 'Write', lines_added: 9, lines_removed: 0, turn: 2 }] } }],
  subagents: [
    { ordinal: 0, kind: 'subagent', name: 'explore', agent_id: 'a1', detail: { agent_id: 'a1', cost_usd: 3, requests: 10, first_ts: T0, last_ts: T0 + 600, parent_turn: 2 } },
    { ordinal: 1, kind: 'subagent', name: 'build', agent_id: 'a2', detail: { agent_id: 'a2', cost_usd: 1, requests: 4, first_ts: T0 + 300, last_ts: T0 + 900 } },
  ],
}

function context(search: string) {
  const calls = { navigate: [] as unknown[], agents: [] as unknown[], details: [] as unknown[] }
  const detail = (path: () => string | undefined) => Object.assign(() => {
    const asked = path()
    if (!asked) return undefined
    const url = new URL(asked, 'http://x')
    const section = url.searchParams.get('section')
    const data = url.pathname === '/api/board/investigations' ? { investigations: [{ investigation_id: 'i1', session_id: 's', status: 'done', run: 3 }] }
      : section ? { investigation: report, source: 'store', items: items[section] ?? [] } : { investigation: report, source: 'store' }
    return { data, status: 'ready' as const, error: null }
  }, { retry() {} })
  const ctx = { scope: () => 'local', nodeId: () => null, detail, copy() {},
    navigate: (patch: unknown) => calls.navigate.push(patch),
    openAgent: (id: string, tab?: string, extra?: unknown) => calls.agents.push([id, tab, extra]),
    openDetail: (entry: unknown) => calls.details.push(entry) } as unknown as PanelContext
  return { ctx, calls, search }
}

const fetched: string[] = []
beforeEach(() => {
  installDom(); layoutHeaders(); fetched.length = 0
  vi.stubGlobal('fetch', vi.fn((url: string) => {
    fetched.push(url)
    return Promise.resolve(new Response(JSON.stringify({ rows: [{ ts: T0 + 201, agent_id: 'a1', model: 'claude-opus-5-5', tokens: 1234, cost_usd: 0.5 }], next: null })))
  }))
})
afterEach(() => { vi.unstubAllGlobals() })

const settle = async () => { for (let i = 0; i < 5; i++) { await new Promise(resolve => setTimeout(resolve, 0)); flush() } }

describe('INV-01 · The Investigations screen draws a session report to the approved mockup', () => {
  it('shows the jumps, and the costliest turn with its tiles, its ask, its step flow and its failures by call key', () => {
    const { ctx, calls } = context('?screen=investigations&session=s')
    const { host, dispose } = mount(() => <Investigations ctx={ctx} search="?screen=investigations&session=s" />)
    const text = host.textContent!
    expect(text).toContain('Investigations›s›Turn analysis')
    expect(host.querySelector('[data-focus="costliest"]')?.textContent).toBe('Costliest · turn 2 · $875')
    expect(host.querySelector('[data-focus="first_edit"]')?.textContent).toBe('First edit · turn 1')
    expect(host.querySelector('[data-focus="largest_prompt"]')?.textContent).toBe('Largest prompt typed · turn 2 · 212 bytes')
    expect(text).toMatch(/Turn 2 · every agent/)
    expect(text).toContain('Prompt of 212 bytes, typed by a person')
    expect(text).toContain('make it so')
    expect(text).toMatch(/Workflow 4→cargo › test 9/)
    expect(text).toContain('exit 101 · next success 4 min 12 s later, 3 calls between')
    // A tool that reports no exit code says nothing of one, and one call is one call.
    expect(text).toContain('edit1next success 5 s later, 1 call between')
    // The turn's activity: a column per part, with its figures on hover.
    const parts = host.querySelectorAll('[aria-label="Activity of turn 2"] [data-mark]')
    expect(parts.length).toBe(3)
    // Turn by turn: a column per prompted turn in each of the six lanes, the chosen one pressed.
    const columns = host.querySelectorAll('[aria-label="Turn by turn"] [data-mark]')
    expect(columns.length).toBe(12)
    expect(host.querySelectorAll('[aria-label="Turn by turn"] [aria-pressed="true"]').length).toBe(6)
    // A jump names the turn it shows.
    host.querySelector<HTMLElement>('[data-focus="first_edit"]')!.closest('button')!.click()
    expect(calls.navigate).toEqual([{ turn: 1 }])
    dispose()
  })

  it('shows a figure’s card on hover: the exact value, its share and rank, and the first rows behind it, read for the turn’s window', async () => {
    const { ctx, calls } = context('')
    const { host, dispose } = mount(() => <Investigations ctx={ctx} search="?screen=investigations&session=s" />)
    const cost = Array.from(host.querySelectorAll<HTMLElement>('[data-figure]')).find(figure => figure.textContent!.startsWith('$875'))!
    cost.dispatchEvent(new Event('pointerenter'))
    await settle()
    const card = host.ownerDocument.querySelector('[data-hover-card]')!.textContent!
    expect(card).toContain('Cost of turn 2')
    expect(card).toContain('Exact value$875.44')
    expect(card).toMatch(/Share of the session99(\.9)?% of \$876\.44/)
    expect(card).toContain('Rank among turns1 of 2')
    const url = new URL(fetched.find(path => path.includes('/investigation/rows'))!, 'http://x')
    expect(Object.fromEntries(url.searchParams)).toMatchObject({ session_id: 's', kind: 'requests', since: String(T0 + 200), limit: '3' })
    expect(card).toContain('claude-opus-5-5')
    // A row names its subagent by the description the subagents section gives it, not by its id.
    expect(card).toContain('explore')
    cost.click()
    // The turn opens in Flow on its own window: the last turn runs to a second past its last event.
    expect(calls.agents).toEqual([['s', 'flow', { promptAt: T0 + 200, window: { since: T0 + 200, until: T0 + 261 } }]])
    dispose()
  })

  it('leads from a pick and a milestone to their details and their source', async () => {
    const { ctx, calls } = context('')
    const { host, dispose } = mount(() => <Investigations ctx={ctx} search="?screen=investigations&session=s" />)
    // The costliest pick: its turn below (the click), the requests behind it and the turn's steps in Flow.
    host.querySelector<HTMLElement>('[data-focus="costliest"]')!.closest('button')!.dispatchEvent(new Event('pointerenter'))
    await settle()
    const card = host.ownerDocument.querySelector<HTMLElement>('[data-hover-card]')!
    expect(card.textContent).toContain('Show turn 2')
    const url = new URL(fetched.filter(path => path.includes('/investigation/rows')).at(-1)!, 'http://x')
    expect(url.searchParams.get('kind')).toBe('requests')
    Array.from(card.querySelectorAll('button')).find(button => button.textContent === 'Open turn 2 in Flow')!.click()
    expect(calls.agents.at(-1)).toEqual(['s', 'flow', { promptAt: T0 + 200, window: { since: T0 + 200, until: T0 + 261 } }])
    // A milestone opens the session in Flow from its moment.
    host.querySelector<HTMLButtonElement>('[aria-label="Session milestones"] [data-mark]')!.click()
    const [, tab, extra] = calls.agents.at(-1) as [string, string, { window: { since: number; until: number } }]
    expect(tab).toBe('flow')
    expect(extra.window.until - extra.window.since).toBe(900)
    dispose()
  })

  it('keeps the card inside the window: above a figure near its foot, below one near its top', () => {
    const { ctx } = context('')
    const { host, dispose } = mount(() => <Investigations ctx={ctx} search="?screen=investigations&session=s" />)
    const card = host.ownerDocument.querySelector<HTMLElement>('[data-hover-card]')!
    Object.defineProperty(card, 'offsetHeight', { value: 300 })
    Object.defineProperty(card, 'offsetWidth', { value: 400 })
    const figure = host.querySelector<HTMLElement>('[data-figure]')!
    const at = (top: number, left: number) => () => ({ top, bottom: top + 20, left, right: left + 50, width: 50, height: 20, x: left, y: top, toJSON() {} }) as DOMRect
    figure.getBoundingClientRect = at(window.innerHeight - 40, window.innerWidth - 60)
    figure.dispatchEvent(new Event('pointerenter'))
    expect([card.style.top, card.style.left]).toEqual([`${window.innerHeight - 40 - 8 - 300}px`, `${window.innerWidth - 400 - 8}px`])
    figure.getBoundingClientRect = at(100, 30)
    figure.dispatchEvent(new Event('pointerenter'))
    expect([card.style.top, card.style.left]).toEqual(['128px', '30px'])
    dispose()
  })

  it('opens a call key at its tool drawer group, a file at its diffs, and a subagent by its drawer id', () => {
    const { ctx, calls } = context('')
    const { host, dispose } = mount(() => <Investigations ctx={ctx} search="?screen=investigations&session=s" />)
    host.querySelector<HTMLButtonElement>('[aria-label="Calls by key"] [aria-label="Bash › cargo › test: 6"]')!.click()
    host.querySelector<HTMLButtonElement>('[aria-label="Edits over time"] [data-mark]')!.click()
    expect(host.querySelectorAll('[aria-label="Edits over time"] [data-mark]').length).toBe(3)
    expect(calls.details).toEqual([{ type: 'tool', name: 'Bash', group: { kind: 'program', detail: 'cargo › test' } }, { type: 'file', path: '/repo/src/volume.rs' }])
    // A dot per subagent on the cost-by-duration scatter.
    expect(host.querySelectorAll('[aria-label="cost by duration"] [data-mark]').length).toBe(2)
    expect(host.textContent).toContain('2subagents · 2 completed')
    expect(host.textContent).toContain('1structured results returned')
    host.querySelectorAll<HTMLButtonElement>('[role="list"] button')[0].click()
    expect(calls.agents).toEqual([['s/a1', 'overview', undefined]])
    dispose()
  })

  it('lists the stored investigations without a session, each opening its report', () => {
    const { ctx, calls } = context('')
    const { host, dispose } = mount(() => <Investigations ctx={ctx} search="?screen=investigations" />)
    expect(host.textContent).toContain('Each stored report of one session')
    host.querySelector<HTMLButtonElement>('button[aria-label*="Open the investigation of session s"]')!.click()
    expect(calls.navigate).toEqual([{ session: 's', turn: null }])
    dispose()
  })
})

describe('INV-02 · The figures the screen computes from a report’s rows', () => {
  it('bounds a turn by its prompt and the next one', () => {
    expect(turnWindow(turns, 1)).toEqual({ since: T0 + 100, until: T0 + 200 })
    expect(turnWindow(turns, 2)).toEqual({ since: T0 + 200, until: T0 + 261 })
  })

  it('picks the extra jumps, the percentiles and the most running at once', () => {
    expect(extraFocus(turns)).toEqual({ largest_prompt: { turn: 2, value: 212, ts: T0 + 200 }, first_edit: { turn: 1, value: 2, ts: T0 + 100 },
      first_commit: { turn: 2, value: 4, ts: T0 + 200 } })
    expect([percentile([5, 1, 3, 2, 4], 0.5), percentile([5, 1, 3, 2, 4], 0.9), percentile([], 0.5)]).toEqual([3, 5, undefined])
    expect(maxConcurrent([{ start: 0, end: 10 }, { start: 5, end: 15 }, { start: 10, end: 20 }])).toEqual({ count: 2, at: 5 })
  })

  it('lays milestone names out apart: close marks take further levels, edge names grow inward', () => {
    // Three marks within a few pixels of each other, one at each edge, on a 1,000 px line.
    const shares = [0, 30, 30.5, 31, 99.5, 100]
    const labels = ['Session started', 'First request', 'First tool call', 'First prompt', 'Last tool call', 'Last prompt ended']
    const placed = layoutMarks(shares, labels, 1000)
    expect(placed.map(place => place.anchor)).toEqual(['start', 'middle', 'middle', 'middle', 'end', 'end'])
    expect(new Set(placed.slice(1, 4).map(place => place.level)).size).toBe(3)
    expect(placed[4].level).not.toBe(placed[5].level)
  })

  it('lays out tiles with areas in proportion to the values, filling the box', () => {
    const boxes = squarify([6, 3, 1], { x: 0, y: 0, w: 100, h: 100 })
    expect(boxes.map(box => Math.round(box.w * box.h))).toEqual([6000, 3000, 1000])
    expect(Math.round(boxes.reduce((sum, box) => sum + box.w * box.h, 0))).toBe(10000)
  })

  it('cuts a subagent id to what tells it apart, past the prefix every Copilot id shares', () => {
    expect(shortAgent('toolu_01AbCdEfGhIjK')).toBe('AbCdEfGh')
    expect(shortAgent('toolu_vrtx_01XyZ12345')).toBe('XyZ12345')
    expect(shortAgent('a1b2c3d4e5f6')).toBe('1b2c3d4e')
  })

  it('names files apart by the folder that differs, and groups call keys by tool family', () => {
    const names = distinctNames(['/r/.claude/worktrees/a/src/store/v.rs', '/r/.claude/worktrees/b/src/store/v.rs', '/r/README.md'])
    expect([...names.values()]).toEqual(['a/…/v.rs', 'b/…/v.rs', 'README.md'])
    expect([keyGroup({ tool_name: 'Bash', detail_kind: 'program' }), keyGroup({ tool_name: 'Read' }), keyGroup({ tool_name: 'mcp__x__y', detail_kind: 'mcp' }),
      keyGroup({ tool_name: 'Agent', detail_kind: 'agent' }), keyGroup({ tool_name: 'WebFetch', detail_kind: 'host' })]).toEqual(['shell', 'files', 'mcp', 'agents', 'other'])
    // Copilot CLI's tools group by what their calls act on: files, shells and background agents are not "other".
    expect([keyGroup({ tool_name: 'create', target_kind: 'file' }), keyGroup({ tool_name: 'view' }), keyGroup({ tool_name: 'read_bash' }),
      keyGroup({ tool_name: 'write_agent' }), keyGroup({ tool_name: 'read_file', target_kind: 'file' }), keyGroup({ tool_name: 'sql', target_kind: 'query' })])
      .toEqual(['files', 'files', 'shell', 'agents', 'files', 'other'])
  })

  it('groups failed calls by key with their exit codes', () => {
    expect(failuresByKey([{ tool_name: 'Bash', detail: 'grep', exit_code: '1' }, { tool_name: 'Bash', detail: 'grep', exit_code: '2' },
      { tool_name: 'Read', detail: '', exit_code: '' }])).toEqual([
      { key: 'Bash › grep', tool: 'Bash', detail: 'grep', failed: 2, exits: { 1: 1, 2: 1 } },
      { key: 'Read', tool: 'Read', detail: '', failed: 1, exits: { none: 1 } }])
  })
})
