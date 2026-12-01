// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest'
import Kql, { sessionScope, sessionWindow } from '../../src/drawer/tabs/Kql'
import { harness } from './drawer_harness'
import { installDom, mount } from './dom'

beforeEach(() => installDom())

const catalog = {
  presets: [{ id: 'steps', label: 'Steps', title: 'Session steps', description: 'Recorded steps.', model: false, tool: false,
    keyword: false, fleet: false, all_sessions: false }],
  tables: ['session_steps'], fields: ['node_id', 'session_id'], operators: ['where'],
}
const pair = '["node-b","sess-1"]'
const flow = (url: string | null) => ({ session_id: pair, node_id: 'node-a', session_kql_url: url, turns: [], summary: {},
  capture_mode: 'full', scope: { models: [], tools: [] } })
const routes = (url: string | null) => ({
  '/api/board/agent/kql': (query: URLSearchParams) => query.get('preset') ? { query: `let sid = "${query.get('session')}";` } : catalog,
  '/api/board/agent/flow': () => flow(url),
})

describe('KQL-TAB · the KQL tab queries the session it was opened for, in every scope', () => {
  it('splits a node-qualified session into Session and Reporting node, so the pair never reaches sid', () => {
    expect(sessionScope(pair, 'node-a')).toEqual({ session: 'sess-1', reporting_node: 'node-b' })
    expect(sessionScope('sess-1', undefined, 'node-a')).toEqual({ session: 'sess-1', reporting_node: 'node-a' })
    expect(sessionScope(undefined)).toEqual({ session: '', reporting_node: '' })
    expect(sessionWindow({ started_at: 100, ended_at: null })).toEqual({ since: '100', until: '' })
    expect(sessionWindow(undefined)).toEqual({ since: '', until: '' })
  })

  it('in All nodes scope asks for the stored session on its node, from the session start, without count tiles', () => {
    const { tab, asked } = harness(routes(null), {
      scope: 'fleet', session: pair, tab: 'kql', agent: { node_id: 'node-b', started_at: null },
      detail: { agent: { started_at: 1795428930, ended_at: 1795432530 } as never, session_scope: { session_id: pair, node_id: 'node-a', session_kql_url: null } },
    })
    const { host, dispose } = mount(() => <Kql {...tab} />)
    const query = asked.map(value => new URLSearchParams(value.split('?')[1] ?? '')).find(params => params.get('preset'))
    expect(query?.get('session')).toBe('sess-1')
    expect(query?.get('reporting_node')).toBe('node-b')
    expect(query?.get('since')).toBe('1795428930')
    expect(query?.get('until')).toBe('1795432530')
    expect(asked.join('\n')).not.toContain('%5B%22node-b')
    const fields = Array.from(host.querySelectorAll('input')).map(input => input.value)
    expect(fields).toContain('sess-1')
    expect(fields).not.toContain(pair)
    expect(fields).toContain('2026-11-23T10:15:30Z')
    const text = host.textContent ?? ''
    for (const tile of ['Presets', 'Tables', 'Fields']) expect(text).not.toContain(tile)
    expect(text).toContain('Kusto not configured')
    expect(host.querySelector('a[href*="kusto"]')).toBeNull()
    dispose()
  })

  it('links to Kusto when the store names a cluster', () => {
    const { tab, asked } = harness(routes('https://c.kusto.windows.net/aictl'), { session: 'sess-1', tab: 'kql', agent: { node_id: 'node-a' },
      detail: { session_scope: { session_id: 'sess-1', node_id: 'node-a', session_kql_url: 'https://c.kusto.windows.net/aictl' } } })
    const { host, dispose } = mount(() => <Kql {...tab} />)
    expect(host.textContent).not.toContain('Kusto not configured')
    expect(host.querySelector('a')?.getAttribute('href')).toContain('https://c.kusto.windows.net/aictl?')
    // The tab needs the session's scope part only, never the whole flow (12–41 s on a long session).
    expect(asked.filter(path => path.startsWith('/api/board/agent/flow'))).toEqual([])
    dispose()
  })
})
