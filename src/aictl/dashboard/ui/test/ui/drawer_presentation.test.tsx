// @vitest-environment jsdom
// The session drawer's presentation, names and read order (review of 2026-12-01): each case failed before its fix.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flush, type Accessor } from 'solid-js'
import type { PanelContext } from '../../src/panels/types'
import type { DrawerEntry, DrawerProps } from '../../src/shell/drawerTypes'
import { setNodes } from '../../src/data/nodeNames'
import { redirectOf } from '../../src/data/urlState'
import { toolDisplayName } from '../../src/design/format'
import { subagentOfFile } from '../../src/drawer/artifactModel'
import { promptPreview } from '../../src/drawer/promptText'
import { Resource, sessionOfEntry, statTitle, statValue } from '../../src/drawer/shared'
import { transcriptNumbers } from '../../src/drawer/transcriptModel'
import { harness } from './drawer_harness'
import { installDom, mount } from './dom'

vi.mock('../../src/drawer/tabs/Flow', () => ({ default: () => <p>flow body</p> }))
const { default: DrawerView, tabUnavailable, untitled } = await import('../../src/drawer/DrawerView')
const { default: Transcript } = await import('../../src/drawer/tabs/Transcript')
const { default: Processes } = await import('../../src/drawer/tabs/Processes')

beforeEach(() => { installDom(); setNodes('mini', ['mini', 'laptop']) })

const settle = async () => { await new Promise(resolve => setTimeout(resolve, 0)); flush() }

/** A drawer shell in `scope` whose reads answer from `routes`; the paths asked and the entries shown are recorded. */
function drawer(entry: DrawerEntry, scope: 'local' | 'fleet', routes: Record<string, (query: URLSearchParams) => unknown>) {
  const asked: string[] = []
  const replaced: DrawerEntry[] = []
  const released = { count: 0 }
  const ctx = {
    scope: () => scope, nodeId: () => null, stopped: () => false, copy() {}, stopAgent() {}, board: () => undefined,
    releaseBoard: () => { released.count++ },
    client: { store: { topic: () => undefined, meta: { capabilities: { topics: {} } } }, status: { error: null, connected: true }, resync() {} },
    detail: <T,>(target: Accessor<string | undefined>) => Object.assign(() => {
      const value = target()
      if (!value) return undefined
      if (!asked.includes(value)) asked.push(value)
      const [route, query = ''] = value.split('?')
      const answer = routes[route]?.(new URLSearchParams(query))
      return answer === undefined ? { data: undefined, status: 'loading' as const, error: null } : { data: answer as T, status: 'ready' as const, error: null }
    }, { retry() {} }),
  } as unknown as PanelContext
  const shell = { ctx, stack: [entry], open() {}, back() {}, close() {}, changeTab() {}, replace: (next: DrawerEntry) => replaced.push(next) } as unknown as DrawerProps
  return { shell, asked, replaced, released }
}

describe('DRW-PRES-01 · previews show the user\'s words, not the harness markup', () => {
  // A channel-driven session: every Turns preview and the drawer title read "<channel source=…>".
  it('takes known wrappers out of a preview and keeps the words', () => {
    expect(promptPreview('<channel source="telegram" chat_id="42">Fix the login page</channel>')).toBe('Fix the login page')
    expect(promptPreview('<wake reason="schedule"/>\n<project name="aictl">Run the nightly check</project>')).toBe('Run the nightly check')
    expect(promptPreview('<system-reminder>Be brief.</system-reminder>\nWhat changed?')).toBe('What changed?')
    expect(promptPreview('<command-message>review</command-message><command-name>/review</command-name><command-args>src</command-args>'))
      .toBe('/review src')
    expect(promptPreview('<wake reason="schedule"></wake>')).toBe('wake reason="schedule"')
    // Markup the harness does not write stays: it is the user's own text.
    expect(promptPreview('Use <div> here')).toBe('Use <div> here')
    expect(promptPreview(null)).toBe('')
  })

  it('shows the words in Transcript\'s "You:" line and the whole text on expand', async () => {
    const turn = (ts: number, prompt_event: boolean, prompt: string) => ({ ts, end_ts: ts + 1, prompt, prompt_preview: prompt, prompt_event,
      response: '', response_preview: '', model: 'claude-opus-5-5', tokens: {}, api_calls: 1, duration_ms: 1, wall_ms: 0, reply_ms: null,
      tool_use_count: 0, actions: [] })
    const { tab } = harness({ '/api/board/agent/transcript': () => ({ capture_mode: 'full', replies_kept: true, summary: { total_turns: 2 },
      turns: [turn(1, false, ''), turn(2, true, '<channel source="x">First words</channel>'), turn(3, true, 'Second')] }) }, { tab: 'transcript' })
    const { host, dispose } = mount(() => <Transcript {...tab} />)
    await settle()
    const heads = Array.from(host.querySelectorAll('[data-turn-head] button')).map(button => button.textContent?.split(' · ')[0])
    // Numbered as Turns, Flow and Timeline number turns: the part before the first prompt is not turn 1.
    expect(heads).toEqual(['Before the first prompt', 'Turn 1', 'Turn 2'])
    expect(host.textContent).toContain('You: First words')
    expect(host.textContent).not.toContain('<channel')
    // The model is a link to the board filtered to it.
    expect(host.querySelector('[data-turn-head] a[data-name-link="model"]')?.textContent).toBe('claude-opus-5-5')
    dispose()
  })

  it('titles the drawer of a channel-driven session with the words of its prompt', async () => {
    const { shell } = drawer({ type: 'agent', id: 's1', tab: 'overview' }, 'local', {
      '/api/board/agent': () => ({ agent: { id: 's1', title: '<channel source="telegram">Fix the login page\nand test it</channel>', status: 'ended' } }),
    })
    const { host, dispose } = mount(() => <DrawerView {...shell} />)
    await settle()
    expect(host.querySelector('aside h2, aside [id]')?.textContent).toBe('Fix the login page')
    dispose()
  })

  it('numbers a list that holds only the newest turns from the session\'s prompt total', () => {
    expect(transcriptNumbers([{ prompt_event: false }, { prompt_event: true }, { prompt_event: true }])).toEqual([null, 1, 2])
    expect(transcriptNumbers([{ prompt_event: true }, { prompt_event: true }], 10)).toEqual([9, 10])
  })
})

describe('DRW-PRES-02 · large numbers fit their tiles', () => {
  // Overview drew "3,014,298504,594,077": two exact counts ran into each other with the cost note on top.
  it('shows a large count compact, with the exact count on hover', () => {
    expect(statValue(3_014_298)).toBe('3.01 M')
    expect(statTitle({ label: 'Tokens', value: 504_594_077 })).toBe('Tokens: 504,594,077')
    expect(statValue(9_999)).toBe(9_999)
    expect(statTitle({ label: 'Turns', value: 12 })).toBeUndefined()
  })
})

describe('DRW-PRES-03 · names are the node\'s name and lead where they name', () => {
  it('names an untitled session\'s node by its host, never by its list number', () => {
    expect(untitled('["laptop","1f4c8ec7-7a9a-44a9-b1b5-056b06402d35"]')).toBe('Session 1f4c8ec7 on laptop')
    expect(untitled('1f4c8ec7-7a9a-44a9-b1b5-056b06402d35')).toBe('Session 1f4c8ec7')
  })

  // 37405d6f: the detail's agent.node_id was null in All nodes, and the header showed no node at all.
  it('shows the node of the drawer\'s id when the row has none, and links the tool, project, models and node', async () => {
    const id = '["laptop","s1"]'
    const { shell } = drawer({ type: 'agent', id, tab: 'overview' }, 'fleet', {
      '/api/board/agent': query => query.get('part') === 'counts' ? { counts: {} } : { agent: { id, title: 'Tidy', status: 'ended',
        tool: 'claude-code', project: '/work/aictl', models: ['claude-opus-5-5'], node_id: null, started_at: 1, last_activity_at: 2 } },
    })
    const { host, dispose } = mount(() => <DrawerView {...shell} />)
    await settle()
    const links = Object.fromEntries(Array.from(host.querySelectorAll('aside a[data-name-link]')).map(link =>
      [link.getAttribute('data-name-link'), [link.textContent, link.getAttribute('href')]]))
    expect(links.node[0]).toBe('Node: laptop')
    expect(links.node[1]).toContain('node_id=laptop')
    expect(links.tool[1]).toContain('tools=claude-code')
    expect(links.project[0]).toBe('aictl')
    expect(links.model[1]).toContain('model=claude-opus-5-5')
    expect(host.querySelector('aside')!.textContent).not.toContain('[1]')
    dispose()
  })

  it('links a subagent\'s header to its parent session', async () => {
    const opened: DrawerEntry[] = []
    const { shell } = drawer({ type: 'agent', id: 's1/a1', tab: 'overview' }, 'local', {
      '/api/board/agent': () => ({ agent: { id: 's1/a1', title: 'x', role: 'Explore', parent_id: 's1', status: 'ended' } }),
    })
    shell.open = (entry: DrawerEntry) => { opened.push(entry) }
    const { host, dispose } = mount(() => <DrawerView {...shell} />)
    await settle()
    host.querySelector<HTMLButtonElement>('[data-parent-session]')!.click()
    expect(opened).toEqual([{ type: 'agent', id: 's1', tab: 'flow' }])
    dispose()
  })

  it('opens a subagent\'s transcript file as that subagent\'s session, on the session\'s node', () => {
    expect(subagentOfFile('/h/.claude/projects/p/s1/subagents/agent-a1b2.jsonl', 's1')).toBe('s1/a1b2')
    expect(subagentOfFile('/h/.claude/projects/p/s1/subagents/agent-a1b2.jsonl', '["mini","s1"]')).toBe('["mini","s1/a1b2"]')
    expect(subagentOfFile('/h/.claude/projects/p/s1/notes.md', 's1')).toBeUndefined()
  })

  // Tool calls, Failures and the Flow pane showed MCP servers as UUIDs.
  it('names a tool of an MCP server known only by its id by the tool first', () => {
    expect(toolDisplayName('mcp__1a59c906-04da-521d-bda7-7f71b9f9e01c__batch')).toBe('batch (server id 1a59c906)')
    expect(toolDisplayName('mcp__github__create_issue')).toBe('github › create_issue')
  })
})

describe('DRW-PRES-04 · a bare session id outside This node', () => {
  // The drawer showed "A valid node-qualified identity is required" with a Retry that could only fail.
  it('opens the one node that holds it in place of the bare id', async () => {
    const { shell, replaced, asked } = drawer({ type: 'agent', id: 's1', tab: 'turns' }, 'fleet', {
      '/api/board/agent/resolve': () => ({ id: 's1', candidates: [{ node_id: 'laptop', id: '["laptop","s1"]' }] }),
    })
    const { host, dispose } = mount(() => <DrawerView {...shell} />)
    await settle()
    expect(asked).toEqual(['/api/board/agent/resolve?id=s1&scope=fleet'])
    expect(replaced).toEqual([{ type: 'agent', id: '["laptop","s1"]', tab: 'turns' }])
    expect(host.textContent).not.toContain('node-qualified')
    dispose()
  })

  it('offers the nodes to choose from when several hold it, and says so plainly when none does', async () => {
    const many = drawer({ type: 'agent', id: 's1', tab: 'flow' }, 'fleet', { '/api/board/agent/resolve': () => ({ id: 's1', candidates: [
      { node_id: 'laptop', id: '["laptop","s1"]' }, { node_id: 'mini', id: '["mini","s1"]' }] }) })
    const first = mount(() => <DrawerView {...many.shell} />)
    await settle()
    const buttons = Array.from(first.host.querySelectorAll<HTMLButtonElement>('[data-candidate]'))
    expect(buttons.map(button => button.textContent)).toEqual(['laptop', 'mini'])
    buttons[1].click()
    expect(many.replaced).toEqual([{ type: 'agent', id: '["mini","s1"]', tab: 'flow' }])
    first.dispose()
    const none = drawer({ type: 'agent', id: 'gone', tab: 'flow' }, 'fleet', { '/api/board/agent/resolve': () => ({ id: 'gone', candidates: [] }) })
    const second = mount(() => <DrawerView {...none.shell} />)
    await settle()
    expect(second.host.textContent).toContain('No session or agent gone is recorded on any node')
    expect(second.host.querySelector('button[data-retry], [class*="retry"]')).toBeNull()
    second.dispose()
  })

  it('qualifies a bare id in one node\'s scope with that node, keeping the tab', () => {
    expect(redirectOf('?scope=node&node_id=Laptop&agent=s1&tab=turns')).toBe('?scope=node&node_id=Laptop&agent=%5B%22laptop%22,%22s1%22%5D&tab=turns')
    expect(redirectOf('?scope=node&node_id=laptop&agent=%5B%22laptop%22%2C%22s1%22%5D&tab=turns')).toBeNull()
  })
})

describe('DRW-PRES-05 · reads in the order the reader looks', () => {
  // Processes, Integrations and Events waited for the session's row before reading anything.
  it('takes the session of a node-qualified id from the id itself', () => {
    expect(sessionOfEntry('["laptop","s1"]')).toBe('["laptop","s1"]')
    expect(sessionOfEntry('["laptop","s1/agent-a1"]')).toBe('["laptop","s1"]')
    expect(sessionOfEntry('s1')).toBeUndefined()
  })

  it('reads a fleet session\'s recorded processes at once, and says the resources are recorded on its node', async () => {
    const { tab, asked } = harness({ '/api/board/session/records': () => ({ node_id: 'laptop', session_id: 's1', total: 1, by_role: {},
      processes: [{ pid: 7, tool: 'claude-code', role: 'main', joined_at: 1 }] }) }, { tab: 'procs', scope: 'fleet', session: '["laptop","s1"]', agent: { tool_calls: 12, started_at: 1, last_activity_at: 61 } })
    const { host, dispose } = mount(() => <Processes {...tab} entry={{ ...tab.entry, id: '["laptop","s1"]' }} />)
    await settle()
    expect(asked).toEqual(['/api/board/session/records?session_id=%5B%22laptop%22%2C%22s1%22%5D&part=processes&scope=fleet'])
    expect(host.querySelector('[data-node-only]')?.textContent).toContain('Recorded on its node only')
    expect(host.querySelector('[data-node-only] a')?.getAttribute('href')).toContain('node_id=laptop')
    expect(host.textContent).not.toContain('Not available from this source')
    expect(host.textContent).not.toMatch(/Peak CPU|Process tree|Subprocesses/)
    dispose()
  })

  it('releases the board\'s section reads once the header has answered, not before', async () => {
    const id = '["laptop","s1"]'
    let header = false
    const { shell, released } = drawer({ type: 'agent', id, tab: 'turns' }, 'fleet', {
      '/api/board/agent': query => query.get('part') === 'turns' ? { turns: [] } : query.get('part') === 'header'
        ? (header ? { agent: { id, title: 't', status: 'ended' } } : undefined) : { counts: {} },
    })
    const { dispose } = mount(() => <DrawerView {...shell} />)
    await settle()
    expect(released.count).toBe(0)
    dispose()
    header = true
    const again = drawer({ type: 'agent', id, tab: 'turns' }, 'fleet', {
      '/api/board/agent': query => query.get('part') === 'turns' ? { turns: [] } : query.get('part') === 'header'
        ? { agent: { id, title: 't', status: 'ended' } } : { counts: {} },
    })
    const second = mount(() => <DrawerView {...again.shell} />)
    await settle()
    expect(again.released.count).toBeGreaterThan(0)
    second.dispose()
  })

  it('names the measures This node has no source for in one line, not a two-line tile each', async () => {
    const { tab } = harness({ '/api/session-processes': () => ({ session_id: 's1', total: 0, by_role: {}, processes: [] }) },
      { tab: 'procs', agent: { tool_calls: 3 }, detail: { resources: { cpu_peak: 12 } } as never })
    const { host, dispose } = mount(() => <Processes {...tab} />)
    await settle()
    expect(host.querySelector('[data-missing-measures]')?.textContent).toBe('Not available from this source: Memory, Received, Sent, State written')
    expect(Array.from(host.querySelectorAll('dt')).map(dt => dt.textContent)).toEqual(expect.arrayContaining(['Peak CPU', 'Tool calls']))
    dispose()
  })

  // KQL waited for the whole Flow read (12–41 s) for the session's id, node and Kusto link.
  it('opens KQL with the detail\'s scope part, never the session flow', async () => {
    const id = '["laptop","s1"]'
    const { shell, asked } = drawer({ type: 'agent', id, tab: 'kql' }, 'fleet', {
      '/api/board/agent': query => query.get('part') === 'scope' ? { session_scope: { session_id: id, node_id: 'mini', session_kql_url: null } }
        : query.get('part') === 'header' ? { agent: { id, title: 't', status: 'ended' } } : { counts: {} },
    })
    const { dispose } = mount(() => <DrawerView {...shell} />)
    await settle()
    await settle()
    expect(asked[0]).toBe(`/api/board/agent?id=${encodeURIComponent(id)}&part=scope&scope=fleet`)
    expect(asked.filter(path => path.startsWith('/api/board/agent/flow'))).toEqual([])
    dispose()
  })

  it('disables Native output outside This node, with a hover that says why', () => {
    expect(tabUnavailable('native', 'fleet')).toMatch(/only in This node scope/)
    expect(tabUnavailable('native', 'local')).toBeUndefined()
    expect(tabUnavailable('flow', 'fleet')).toBeUndefined()
  })

  // After Load all, Flow said "Showing the last available data" while it read its newest window again.
  it('marks an answer read again as the last available data only when it is not current', () => {
    const read = Object.assign(() => ({ status: 'refreshing' as const, data: { n: 1 }, error: null }), { retry() {} })
    const marked = mount(() => <Resource read={read}>{data => <p>{data().n}</p>}</Resource>)
    const notice = (host: Element) => host.querySelector('[class*="staleNotice"]')
    expect(notice(marked.host)?.getAttribute('aria-hidden')).toBeNull()
    marked.dispose()
    const current = mount(() => <Resource read={read} current={() => true}>{data => <p>{data().n}</p>}</Resource>)
    expect(notice(current.host)?.getAttribute('aria-hidden')).toBe('true')
    current.dispose()
  })
})
