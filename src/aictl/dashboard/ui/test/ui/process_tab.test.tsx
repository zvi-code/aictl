// @vitest-environment jsdom
import { createSignal, flush } from 'solid-js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { FlowEvent } from '../../src/data/contract.gen'
import { parseFilters } from '../../src/data/filters'
import type { V2SessionProcess } from '../../src/data/v2'
import { callTitle, toolTarget } from '../../src/drawer/flowSteps'
import { filterTodoItems, layoutTodoDag, processHeaderChip, relatedTodoIds } from '../../src/drawer/processModel'
import { formatTodoToolCall } from '../../src/drawer/todoToolFormat'
import ProcessTab from '../../src/drawer/tabs/Process'
import Insights from '../../src/shell/Insights'
import type { PanelContext } from '../../src/panels/types'
import { installDom, mount } from './dom'
import { harness as drawerHarness } from './drawer_harness'

const cleanups: (() => void)[] = []
beforeEach(installDom)
afterEach(() => {
  while (cleanups.length) cleanups.pop()!()
  vi.unstubAllGlobals()
})

const sampleProcess: V2SessionProcess = {
  node_id: 'desktop-1',
  session_id: 'sess-proc',
  tool: 'copilot-cli',
  title: 'Stage tools and verify',
  repository: 'zvi-code/aictl',
  project_path: 'C:/OSS/aictl',
  task_complete: true,
  last_mode: 'autopilot',
  todos_total: 3,
  todos_completed: 1,
  todos: {
    source: 'session.db',
    total: 3,
    completed: 1,
    in_progress: 1,
    pending: 0,
    blocked: 1,
    cancelled: 0,
    by_status: { done: 1, in_progress: 1, blocked: 1 },
    current: [{ id: 'p2-stage', title: 'Staging tools' }],
    blocked_items: [{ id: 'p3-verify', title: 'Verify NuGet auth', description: 'Needs credential provider' }],
    items: [
      { id: 'p1-inspect', title: 'Inspect repo', description: 'Check branch and remotes', status: 'done', depth: 0, depends_on: [], blocks: ['p2-stage'], active_ms: 42_000, updated_at: 1796560000 },
      { id: 'p2-stage', title: 'Staging tools', description: 'Copy generalized tools', status: 'in_progress', depth: 1, depends_on: ['p1-inspect'], blocks: ['p3-verify'], updated_at: 1796560100 },
      { id: 'p3-verify', title: 'Verify NuGet auth', description: 'Needs credential provider', status: 'blocked', depth: 2, depends_on: ['p2-stage'], blocks: [], updated_at: 1796560200 },
    ],
    deps: [['p2-stage', 'p1-inspect'], ['p3-verify', 'p2-stage']],
    transitions: [
      { ts: 1796559950, source: 'sql', op: 'mixed', summary: '+3 todos, +2 deps', tool_call_id: 'tc-add', turn_index: 1, counts: { total: 3, done: 0, in_progress: 1, blocked: 0, pending: 2 } },
      { ts: 1796560000, source: 'sql', op: 'update', summary: 'p1-inspect -> done', status: 'done', tool_call_id: 'tc-done', turn_index: 2, counts: { total: 3, done: 1, in_progress: 1, blocked: 0, pending: 1 } },
    ],
  },
  plan: { ts: 1796559900, title: 'Session plan', size_bytes: 120, content: '# Rollout Plan\n\nStage and verify safely.' },
  task_completions: [{ seq: 1, ts: 1796560300, title: 'Task complete', success: true, content: 'Completed phase 1 checks.' }],
  checkpoints: [],
  objectives: [],
  inbox_count: 0,
  milestones: [
    { ts: 1796559950, kind: 'todo', event_type: 'todo.mixed', name: '+3 todos, +2 deps', tool_call_id: 'tc-add', turn_index: 1, counts: { total: 3, done: 0, in_progress: 1, blocked: 0, pending: 2 } },
    { ts: 1796560000, kind: 'todo', event_type: 'todo.update', name: 'p1-inspect -> done', status: 'done', tool_call_id: 'tc-done', turn_index: 2, counts: { total: 3, done: 1, in_progress: 1, blocked: 0, pending: 1 } },
  ],
}

describe('todoToolFormat & Flow humanization', () => {
  it('humanizes Copilot SQL todo mutations, checklists, and task_complete while ignoring unrelated SQL', () => {
    const sqlInsert = {
      type: 'tool_use', ts: 1, to: 'sql',
      params: JSON.stringify({
        query: "INSERT INTO todos (id, title, status) VALUES ('a', 'A', 'in_progress'), ('b', 'B', 'pending'); INSERT INTO todo_deps VALUES ('b', 'a');",
      }),
    } as FlowEvent
    expect(callTitle(sqlInsert)).toBe('Todos')
    expect(toolTarget(sqlInsert)).toContain('+2 todos')
    expect(toolTarget(sqlInsert)).toContain('+1 dep')

    const sqlDone = {
      type: 'tool_use', ts: 2, to: 'sql',
      params: JSON.stringify({ query: "UPDATE todos SET status = 'done' WHERE id = 'a'" }),
    } as FlowEvent
    expect(formatTodoToolCall(sqlDone)).toMatchObject({ label: 'Todos', summary: 'a → done', tone: 'ok' })

    const sqlOther = {
      type: 'tool_use', ts: 3, to: 'sql',
      params: JSON.stringify({ query: 'SELECT * FROM custom_notes' }),
    } as FlowEvent
    expect(formatTodoToolCall(sqlOther)).toBeNull()

    const md = {
      type: 'tool_use', ts: 4, to: 'update_todo',
      params: JSON.stringify({ todos: '- [x] Check\n- [ ] BLOCKED: Needs clone' }),
    } as FlowEvent
    expect(formatTodoToolCall(md)).toMatchObject({ label: 'Todo checklist', summary: '1/2 done · 1 blocked', tone: 'bad' })

    const tc = {
      type: 'tool_use', ts: 5, to: 'task_complete',
      params: JSON.stringify({ summary: 'All tests passed and verified.' }),
    } as FlowEvent
    expect(formatTodoToolCall(tc)).toMatchObject({ label: 'Task complete', summary: 'All tests passed and verified.', tone: 'ok' })
  })
})

describe('processModel', () => {
  it('lays out layered DAG nodes, finds transitive dependencies, filters todos, and builds header chip', () => {
    const items = sampleProcess.todos!.items
    const deps = sampleProcess.todos!.deps
    const dag = layoutTodoDag(items, deps)
    expect(dag.nodes).toHaveLength(3)
    expect(dag.edges).toHaveLength(2)
    expect(dag.nodes[0].x).toBeLessThan(dag.nodes[1].x)
    expect(dag.nodes[1].x).toBeLessThan(dag.nodes[2].x)

    const rel = relatedTodoIds('p2-stage', deps)
    expect([...rel.upstream]).toEqual(['p1-inspect'])
    expect([...rel.downstream]).toEqual(['p3-verify'])
    expect(filterTodoItems(items, 'blocked', '').map(i => i.id)).toEqual(['p3-verify'])
    expect(filterTodoItems(items, 'all', 'credential').map(i => i.id)).toEqual(['p3-verify'])
    expect(processHeaderChip(sampleProcess)).toMatchObject({ label: 'Todos 1/3 · 1 blocked', tone: 'bad', count: 3 })
  })
})

describe('Plan & Todos drawer tab', () => {
  it('renders progress, active/blocked spotlights, interactive DAG, checklist, timeline with Flow jump, and plan.md', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ view: 'session.process', count: 1, rows: [sampleProcess] })))
    const { tab, opened } = drawerHarness({}, { agent: { node_id: 'desktop-1' } })
    const ui = mount(() => <ProcessTab {...tab} />)
    cleanups.push(ui.dispose)

    await vi.waitFor(() => { flush(); expect(ui.host.textContent).toContain('Verify NuGet auth') })
    expect(ui.host.textContent).toContain('Needs credential provider')
    expect(ui.host.textContent).toContain('Rollout Plan')
    expect(ui.host.textContent).toContain('Completed phase 1 checks.')
    expect(ui.host.querySelectorAll('svg [role="button"]')).toHaveLength(3)

    // Filter to Blocked tasks only
    const blockedBtn = [...ui.host.querySelectorAll('button')].find(b => b.textContent?.startsWith('Blocked ('))!
    blockedBtn.click(); flush()
    expect(ui.host.textContent).toContain('Tasks (1 shown of 3)')

    // Jump from milestone to Flow with tool_call_id
    const flowBtn = [...ui.host.querySelectorAll('button')].find(b => b.textContent === 'Flow →')!
    flowBtn.click()
    expect(opened[0]).toMatchObject({ tab: 'flow', flowRef: { field: 'tool_call_id', id: 'tc-add' } })
  })
})

describe('Insights Studio View 07: Process & Todos', () => {
  it('fetches /api/v2/insights/process, filters blocked sessions, and opens Plan & Todos tab directly', async () => {
    const rows = [
      {
        row_type: 'summary', sessions: 100, sessions_with_todos: 8, sessions_open_todos: 3, sessions_blocked_todos: 1,
        sessions_active_todos: 2, sessions_with_plan: 2, sessions_task_complete: 80, sessions_with_checkpoints: 5,
        sessions_with_objectives: 1, todos_total: 40, todos_done: 32, todos_in_progress: 3, todos_blocked: 2,
        todos_pending: 3, deps_total: 25, completion_pct: 80.0,
      },
      {
        row_type: 'by_project', repository: 'zvi-code/aictl', sessions: 10, sessions_with_todos: 4, sessions_open_todos: 2,
        sessions_blocked_todos: 1, sessions_with_plan: 1, sessions_task_complete: 9, todos_total: 20, todos_done: 15,
        todos_in_progress: 2, todos_blocked: 2, todos_pending: 1, completion_pct: 75.0,
        top_sessions: [{ node_id: 'desktop-1', session_id: 'sess-proc', title: 'Stage tools', todos_total: 3, todos_done: 1, todos_blocked: 1 }],
      },
      {
        row_type: 'session', node_id: 'desktop-1', session_id: 'sess-proc', tool: 'copilot-cli', title: 'Stage tools',
        repository: 'zvi-code/aictl', started_at: 100, last_activity_at: 190, todos_total: 3, todos_done: 1,
        todos_in_progress: 1, todos_blocked: 1, todos_pending: 0, deps_count: 2, current_todo: 'Staging tools',
        blocked_todo: 'Verify NuGet auth', has_plan: true, task_complete: true, checkpoints: 0, objectives: 0,
      },
    ]
    const openAgent = vi.fn()
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ view: 'analytics.process', count: rows.length, rows })))
    const [search] = createSignal('?scope=node&sel=100-200&view=process')
    const ctx = {
      scope: () => 'node', nodeId: () => 'desktop-1', filters: () => parseFilters(search()), tools: () => null,
      board: () => undefined, revision: () => 0, navigate: vi.fn(), openAgent, startedAt: 300,
    } as unknown as PanelContext

    const ui = mount(() => <Insights ctx={ctx} search={search()} />)
    cleanups.push(ui.dispose)
    await vi.waitFor(() => { flush(); expect(ui.host.textContent).toContain('Stage tools') }, { timeout: 5000 })
    expect(ui.host.textContent).toContain('80% todos done')
    expect(ui.host.textContent).toContain('Blocked: Verify NuGet auth')

    const rowBtn = ui.host.querySelector<HTMLElement>('[aria-label="Open Plan & Todos for Stage tools"]')!
    rowBtn.click()
    expect(openAgent).toHaveBeenCalledWith(JSON.stringify(['desktop-1', 'sess-proc']), 'process')
  })
})
