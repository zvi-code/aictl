// @vitest-environment jsdom
import { createSignal, flush } from 'solid-js'
import { beforeEach, describe, expect, it } from 'vitest'
import type { DetailAgent, FlowEvent } from '../../src/data/contract.gen'
import { FlowContextPane, LIST_ROWS } from '../../src/drawer/FlowContextPane'
import { contextFacts, FLOW_CONTEXT_PREF } from '../../src/drawer/flowContextModel'
import { installDom, mount, pointer } from './dom'
import { harness, type Routes } from './drawer_harness'

const ROOT = '/work/app'
const detail = {
  agent: { id: 'sess-1', models: ['claude-opus-5-5'] },
  context_files: {
    git_root: ROOT, read: true, source: 'kusto.queryable', total: 6,
    files: [{ path: `${ROOT}/CLAUDE.md`, name: 'CLAUDE.md', loaded: true }, { path: `${ROOT}/docs/AGENTS.md`, name: 'AGENTS.md' }],
    loaded: [{ path: `${ROOT}/CLAUDE.md`, name: 'CLAUDE.md', how: 'session start', detail: '', ts: 1_800_000_100 },
      { path: '/home/u/.config/tool/CLAUDE.md', name: 'CLAUDE.md', how: 'session start', detail: '', ts: 1_800_000_100 }],
  },
  tool_totals: [
    { name: 'Bash', mcp_server: null, calls: 5, failed: 1 },
    { name: 'Read', mcp_server: null, calls: 3, failed: 0 },
    { name: 'mcp__github__get_issue', mcp_server: 'github', calls: 2, failed: 0 },
  ],
  skills: [{ name: 'review', uses: 2, agents: 1, started_by: null, first_ts: null, last_ts: null }],
  by_model: [{ model: 'claude-opus-5-5', msgs: 10, tokens: 5000 }],
  context: {
    prompt_limit: 200000, peak: 74675, last: 61000, available_tools: null,
    breakdown: { parts: [
      { key: 'memory_files', label: 'Memory files', tokens: 900, items: [{ name: 'CLAUDE.md', path: `${ROOT}/CLAUDE.md`, tokens: 900 }] },
      { key: 'tools_listed', label: 'Deferred tools', tokens: 400, items: [{ name: 'github (MCP): 3 tools', tokens: 300 }, { name: 'WebSearch', tokens: 100 }] },
      { key: 'skills', label: 'Skills', tokens: 120, items: [{ name: 'review', tokens: 60 }, { name: 'deploy', tokens: 60 }] },
    ] },
  },
} as unknown as DetailAgent
const events = [
  { type: 'tool_use', name: 'Bash', ts: 1, source: 's', rt_tokens: null, cum_tokens: null },
  { type: 'tool_use', name: 'Bash', ts: 2, source: 's', rt_tokens: null, cum_tokens: null },
  { type: 'skill_event', name: 'review', phase: 'invoked', ts: 3, source: 's', rt_tokens: null, cum_tokens: null },
  { type: 'api_call', model: 'claude-opus-5-5', ts: 4, source: 's', rt_tokens: null, cum_tokens: null },
] as FlowEvent[]
const routes: Routes = {
  '/api/board/agent': () => detail,
  '/api/session-mcp-usage': () => ({ session_id: 'sess-1', total_calls: 4, configured_servers: ['github', 'linear'],
    servers: [{ server_name: 'github', call_count: 4, err_count: 1, total_duration_ms: null, last_ts: null }] }),
}

const list = (host: Element, kind: string) => host.querySelector(`[data-context-list="${kind}"]`)!
const names = (host: Element, kind: string) => Array.from(list(host, kind).querySelectorAll('a')).map(a => a.textContent)
const counts = (host: Element, kind: string) => list(host, kind).querySelector('[data-counts]')!.textContent
const toggle = (host: Element) => host.querySelector<HTMLButtonElement>('[data-flow-context] > button')!

/** A stub of the Flow tab: it holds the walk (the selected step) in a signal and counts how often its view is built. */
function stubParent(options: { ready?: boolean; scope?: string; data?: DetailAgent } = {}) {
  const tools = harness({ ...routes, '/api/board/agent': () => options.data ?? detail }, { scope: options.scope })
  const [selected, select] = createSignal('step-7')
  const [ready, setReady] = createSignal(options.ready ?? true)
  let built = 0
  const FlowView = () => { built++; return <div data-flow-view data-selected={selected()}>diagram</div> }
  const view = mount(() => <FlowContextPane shell={tools.shell} agentId="sess-1" session="sess-1" events={events} ready={ready()}>
    <FlowView />
  </FlowContextPane>)
  return { ...tools, ...view, selected, select, setReady, built: () => built }
}

beforeEach(() => installDom())

function filter(host: Element, value: string) {
  const input = host.querySelector<HTMLInputElement>('input[type=search]')!
  input.value = value
  input.dispatchEvent(new Event('input', { bubbles: true })); flush()
}

describe('FCP-01 · the pane lists what the session loaded, with counts', () => {
  it('lists instruction files, MCP servers, tools, skills and models with their counts', () => {
    const { host, dispose } = stubParent()
    expect(names(host, 'files')).toEqual(['CLAUDE.md', 'CLAUDE.md'])
    // One of the two loaded files is in the project's folders; the other is the user's own.
    expect(counts(host, 'files')).toBe('2 loaded · 1 of 6 in scope')
    const files = Array.from(list(host, 'files').querySelectorAll('li')).map(li => li.textContent)
    expect(files).toContain('CLAUDE.md./project900 tok')
    expect(files).toContain('CLAUDE.md~/.config/tool/user')

    expect(names(host, 'mcp')).toEqual(['github', 'linear'])
    expect(counts(host, 'mcp')).toBe('2 · 4 calls')
    expect(list(host, 'mcp').textContent).toContain('tools listed')
    expect(list(host, 'mcp').textContent).toContain('configured')

    expect(names(host, 'tools')).toEqual(['Bash', 'Read', 'github › get_issue', 'WebSearch'])
    expect(counts(host, 'tools')).toBe('3 called')
    const bash = list(host, 'tools').querySelector('li')!
    expect(bash.querySelector('[aria-label="5 calls"]')?.textContent).toBe('5')
    expect(bash.querySelector('[data-tone="bad"]')?.textContent).toBe('1 err')
    expect(list(host, 'tools').querySelectorAll('[data-tone="bad"]')).toHaveLength(1)

    expect(names(host, 'skills')).toEqual(['review', 'deploy'])
    expect(counts(host, 'skills')).toBe('1 used of 2 available')

    expect(names(host, 'models')).toEqual(['claude-opus-5-5'])
    expect(host.querySelector('[data-context-window]')!.textContent).toContain('Context window200 k tokens')
    expect(host.querySelector('[data-summary]')!.textContent).toBe('2 files · 2 MCP servers · 4 tools · 2 skills · 1 model')
    dispose()
  })

  it('shows the file path, load evidence, and exact counts on hover or keyboard focus', () => {
    const { host, dispose } = stubParent()
    const hover = (kind: string) => {
      const row = list(host, kind).querySelector<HTMLElement>('[aria-describedby]')!
      expect(row.querySelector('[title]')).toBeNull()
      pointer(row, 'pointerenter', 0)
      return document.getElementById(row.getAttribute('aria-describedby')!)!
    }
    const file = hover('files')
    expect(file.querySelector('code')?.textContent).toBe(`${ROOT}/CLAUDE.md`)
    expect(file.textContent).toContain('Loaded bysession start')
    expect(file.textContent).toContain('Context tokens900')
    const mcp = hover('mcp')
    expect(mcp.textContent).toContain('tools listed')
    expect(mcp.textContent).toContain('Tools3Calls4Failed1')
    list(host, 'tools').querySelector('a')!.focus(); flush()
    const tool = list(host, 'tools').querySelector('[role=tooltip]')!
    expect(tool.textContent).toContain('Calls5Failed1Error rate20%Loaded steps2')
    dispose()
  })

  it('groups files by kind, names skills by folder, and searches across kinds without changing Flow', () => {
    const paths = ['skills/kusto-bond-blobs/SKILL.md', 'skills/rust-perf-agent/SKILL.md', 'direct-bond-tester.agent.md', 'foo.prompt.md']
    const data = { ...detail, context_files: { ...detail.context_files!, loaded: [...detail.context_files!.loaded!,
      ...paths.map(path => ({ path: `${ROOT}/${path}`, name: path.split('/').at(-1)! }))] } }
    const { host, built, dispose } = stubParent({ data })
    expect(Array.from(list(host, 'files').querySelectorAll('h5'), h => h.textContent))
      .toEqual(['Instructions (2)', 'Custom agents (1)', 'Skills (2)', 'Prompts (1)'])
    expect(names(host, 'files')).toEqual(['CLAUDE.md', 'CLAUDE.md', 'direct-bond-tester', 'kusto-bond-blobs', 'rust-perf-agent', 'foo'])
    filter(host, ' RUST-PERF ')
    expect(names(host, 'files')).toEqual(['rust-perf-agent'])
    expect(host.querySelector('[data-context-list="tools"]')).toBeNull()
    filter(host, 'github')
    expect(names(host, 'mcp')).toEqual(['github'])
    expect(names(host, 'tools')).toEqual(['github › get_issue'])
    filter(host, 'no-such-item')
    expect(host.querySelector('[role=status]')?.textContent).toContain('No matches')
    filter(host, '')
    expect(names(host, 'files')).toHaveLength(6)
    expect(built()).toBe(1)
    dispose()
  })

  it('keeps matching subcommands under their tool with their own calls, failures and detail link', () => {
    const data = { ...detail, tool_totals: [{ ...detail.tool_totals![0], details: [
      { kind: 'program', detail: 'git', calls: 2, failed: 1 }, { kind: 'program', detail: 'ls', calls: 3, failed: 0 },
    ] }] } as DetailAgent
    const { host, dispose } = stubParent({ data })
    filter(host, 'git')
    const git = list(host, 'tools').querySelectorAll('li')[1]
    expect(git.querySelector('a')?.textContent).toBe('git')
    expect(git.querySelector('a')?.search).toContain('tool_detail=program%3Agit')
    expect(git.querySelector('[aria-label="2 calls"]')?.textContent).toBe('2')
    expect(git.querySelector('[data-tone="bad"]')?.textContent).toBe('1 err')
    expect(git.querySelector<HTMLElement>('[aria-describedby]')?.style.getPropertyValue('--usage')).toBe('40%')
    pointer(git.querySelector('[aria-describedby]')!, 'pointerenter', 0)
    expect(git.querySelector('[role=tooltip]')?.textContent).toContain('Error rate50%Loaded stepsNot itemized')
    dispose()
  })

  it('compares peak and last context independently with the reported limit', () => {
    const data = { ...detail, context: { ...detail.context!, peak: 184000, last: 160000 } }
    const { host, dispose } = stubParent({ data })
    const meters = host.querySelectorAll<HTMLMeterElement>('[data-context-window] meter')
    expect([...meters].map(m => [m.getAttribute('aria-label'), m.max, m.value, m.dataset.tone]))
      .toEqual([['Peak context', 200000, 184000, 'danger'], ['Last call', 200000, 160000, 'warning']])
    dispose()
  })

  it('folds a long list behind Show all', () => {
    const many = { ...detail, tool_totals: Array.from({ length: LIST_ROWS + 3 }, (_, i) => ({ name: `T${String(i).padStart(2, '0')}`, mcp_server: null, calls: 1, failed: 0 })) }
    const tools = harness({ ...routes, '/api/board/agent': () => many })
    const { host, dispose } = mount(() => <FlowContextPane shell={tools.shell} agentId="sess-1" events={[]} ready>{null}</FlowContextPane>)
    expect(list(host, 'tools').querySelectorAll('li').length).toBe(LIST_ROWS)
    const more = list(host, 'tools').querySelector<HTMLButtonElement>('button')!
    expect(more.textContent).toBe(`Show all ${LIST_ROWS + 4}`)
    more.click(); flush()
    expect(list(host, 'tools').querySelectorAll('li').length).toBe(LIST_ROWS + 4)
    dispose()
  })
})

describe('FCP-02 · every name lands on what it names, in a new browser tab', () => {
  it('links files, servers, tools, skills and models to their detail', () => {
    const { host, opened, dispose } = stubParent()
    const href = (kind: string, index = 0) => new URL(list(host, kind).querySelectorAll('a')[index].getAttribute('href')!, 'http://x').searchParams
    expect(Object.fromEntries(href('files'))).toEqual({ detail: 'file', record: `${ROOT}/CLAUDE.md` })
    expect(Object.fromEntries(href('mcp'))).toEqual({ detail: 'mcp', record: 'github' })
    expect(Object.fromEntries(href('tools', 2))).toEqual({ detail: 'tool', record: 'mcp__github__get_issue' })
    expect(Object.fromEntries(href('skills'))).toEqual({ detail: 'skill', record: 'review' })
    expect(Object.fromEntries(href('models'))).toEqual({ model: 'claude-opus-5-5' })
    for (const link of host.querySelectorAll('[data-flow-context] a')) {
      expect(link.getAttribute('target')).toBe('_blank')
      expect(link.getAttribute('rel')).toBe('noopener')
    }
    // Nothing is pushed on the drawer: the flow under it is not replaced.
    expect(opened).toEqual([])
    dispose()
  })
})

describe('FCP-03 · the pane keeps the flow in place', () => {
  it('toggling keeps the parent state and the flow view itself', () => {
    const { host, selected, select, built, dispose } = stubParent()
    select('step-12'); flush()
    const view = host.querySelector('[data-flow-view]')!
    const body = host.querySelector<HTMLElement>('[data-flow-context] > div')!
    expect(toggle(host).getAttribute('aria-expanded')).toBe('true')
    toggle(host).click(); flush()
    expect(toggle(host).getAttribute('aria-expanded')).toBe('false')
    expect(body.hidden).toBe(true)
    expect(localStorage.getItem(FLOW_CONTEXT_PREF)).toBe('closed')
    toggle(host).click(); flush()
    expect(body.hidden).toBe(false)
    list(host, 'tools').querySelector('a')!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    flush()
    expect(selected()).toBe('step-12')
    expect(host.querySelector('[data-flow-view]')).toBe(view)
    expect(view.getAttribute('data-selected')).toBe('step-12')
    expect(built()).toBe(1)
    dispose()
  })

  it('keeps open or closed per browser and survives a storage that throws', () => {
    localStorage.setItem(FLOW_CONTEXT_PREF, 'closed')
    const first = stubParent()
    expect(toggle(first.host).getAttribute('aria-expanded')).toBe('false')
    first.dispose()
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, get() { throw new Error('blocked') } })
    const second = stubParent()
    expect(toggle(second.host).getAttribute('aria-expanded')).toBe('true')
    toggle(second.host).click(); flush()
    expect(toggle(second.host).getAttribute('aria-expanded')).toBe('false')
    second.dispose()
  })

  it('reads nothing before the flow has answered, and what the session loaded only once the pane is open', () => {
    localStorage.setItem(FLOW_CONTEXT_PREF, 'closed')
    const { host, asked, setReady, dispose } = stubParent({ ready: false })
    expect(asked).toEqual([])
    // Before the detail is read, the loaded steps give the counts.
    expect(names(host, 'tools')).toEqual(['Bash'])
    // A closed pane reads nothing: its part competed with Flow's own reads for every session opened.
    setReady(true); flush()
    expect(asked).toEqual([])
    toggle(host).click(); flush()
    expect(asked).toEqual(['/api/board/agent?id=sess-1&part=loaded', '/api/session-mcp-usage?session_id=sess-1'])
    dispose()
  })

  it('reads the fleet MCP records in All nodes scope', () => {
    const { asked, dispose } = stubParent({ scope: 'fleet' })
    expect(asked).toContain('/api/board/agent?id=sess-1&part=loaded&scope=fleet')
    expect(asked).toContain('/api/board/session/records?session_id=sess-1&part=mcp&scope=fleet')
    dispose()
  })
})

describe('FCP-04 · contextFacts', () => {
  it('sorts project files first within kind, then by tokens and name, even when shortened folders collide', () => {
    const items = [
      ['/home/a/.agents/CLAUDE.md', 1000], ['/work/app/CLAUDE.md', 30], ['/work/app/AGENTS.md', 30],
      ['/work/app/model-selection.instructions.md', 45], ['/home/b/.agents/CLAUDE.md', 2000], ['/work/app/helper.agent.md', 3000],
    ].map(([path, tokens]) => ({ path, tokens }))
    const data = { ...detail, context_files: { ...detail.context_files!, files: [], loaded: [] },
      context: { ...detail.context!, breakdown: { parts: [{ key: 'system_prompt', items }] } } } as DetailAgent
    const files = contextFacts(data, []).files
    expect(files.map(f => f.name)).toEqual(['model-selection.instructions.md', 'AGENTS.md', 'CLAUDE.md', 'CLAUDE.md', 'CLAUDE.md', 'helper'])
    expect(files.filter(f => f.name === 'CLAUDE.md').map(f => f.subtitle))
      .toEqual(['./', '/home/b/.agents/CLAUDE.md', '/home/a/.agents/CLAUDE.md'])
  })

  it('counts a stored tool call by the tool it names in `to`, as the flow does', () => {
    // Stored calls carry their tool in `to` (telemetry in `name`): the pane read only `name` and said
    // "0 called" for a session of 36 k tool calls.
    const stored = [
      { type: 'tool_use', to: 'Bash', ts: 1, source: 'store', rt_tokens: null, cum_tokens: null },
      { type: 'tool_use', to: 'Bash', ts: 2, source: 'store', rt_tokens: null, cum_tokens: null },
      { type: 'tool_use', to: 'view', ts: 3, source: 'store', rt_tokens: null, cum_tokens: null },
    ] as FlowEvent[]
    expect(contextFacts(undefined, stored).tools.map(tool => [tool.name, tool.loaded])).toEqual([['Bash', 2], ['view', 1]])
  })

  it('counts the loaded steps alone before the detail is read', () => {
    const facts = contextFacts(undefined, events)
    expect(facts.whole).toBe(false)
    expect(facts.tools).toEqual([{ name: 'Bash', server: undefined, loaded: 2, listed: false }])
    expect(facts.skills).toEqual([{ name: 'review', loaded: 1, available: false }])
    expect(facts.models).toEqual([{ model: 'claude-opus-5-5', loaded: 1 }])
  })

  it('takes a Copilot skill count and an OTel MCP state', () => {
    const copilot = { otel: { mcp_servers: [{ name: 'linear', state: 'running' }] },
      context: { breakdown: { parts: [{ key: 'skills', items: [{ name: 'Skills: 7 skills', tokens: 10 }] }] } } } as unknown as DetailAgent
    const facts = contextFacts(copilot, [])
    expect(facts.skillsAvailable).toBe(7)
    expect(facts.servers).toEqual([{ name: 'linear', state: 'running', tools: undefined }])
  })
})
