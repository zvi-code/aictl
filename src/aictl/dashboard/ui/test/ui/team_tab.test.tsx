// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest'
import { flush } from 'solid-js'
import type { DetailAgent } from '../../src/data/contract.gen'
import Team from '../../src/drawer/tabs/Team'
import { cell, harness, headers } from './drawer_harness'
import { bodyRows, installDom, layoutHeaders, mount } from './dom'

beforeEach(() => { installDom(); layoutHeaders() })

const agent = (id: string, agent_type: string, extra: object = {}) => ({ id, title: `Task ${id}`, agent_type, role: agent_type, status: 'ended',
  status_evidence: 'tool recorded completed', primary_model: agent_type === 'checker' ? 'model-b' : 'model-a', resolved_model: null, models: [],
  input: 51, output: 8245, cache_read: 1000, cache_write: 64132, cost_usd: 1, tool_calls: 10, failures: 0, started_at: 100, ended_at: 160, ...extra })
const subagents = [
  agent('w1', 'writer', { cost_usd: 2, failures: 1, ended_at: 400 }),
  agent('w2', 'writer', { cost_usd: 5, tool_calls: 30, cache_read: 725858 }),
  agent('w3', 'writer', { cost_usd: 1, status: 'ended' }),
  agent('c1', 'checker', { cost_usd: 0.5 }),
]
const detail = (sources = 0) => ({ agent: { cost_usd: 10, includes_subagents: true }, subagents,
  sources: { session_file: 1, otel_spans: 0, otel_span_events: 0, otel_last_ts: null, hooks: sources, hooks_last_ts: null } }) as unknown as Partial<DetailAgent>
const roleButton = (host: Element, role: string) => Array.from(host.querySelectorAll('button')).find(b => b.textContent === role) as HTMLElement

describe('TEAM-UI · Team tab subagents', () => {
  it('leads with one row per role: count, model, cost against the session, tool calls, failures and duration', () => {
    const { tab } = harness({}, { detail: detail(), session: null })
    const { host, dispose } = mount(() => <Team {...tab} />)
    const roles = Array.from(host.querySelectorAll('[aria-label="Subagents by role"] tbody tr'))
    expect(roles.map(row => row.querySelector('button')?.textContent)).toEqual(['writer', 'checker'])
    const writer = Array.from(roles[0].querySelectorAll('td')).map(td => td.textContent)
    expect(writer[1]).toBe('3')
    expect(writer[2]).toBe('model-a')
    expect(writer[3]).toBe('$8.00 · 80%')
    expect(writer[4]).toBe('50')
    expect(writer[5]).toBe('1')
    expect(writer[6]).toContain('1 min · 5 min')
    expect(roles[0].querySelectorAll('[aria-hidden] span').length).toBe(4)
    expect(host.textContent).toContain('Cost as a share of the session cost, $10.00')
    // Nothing is listed until a role is chosen.
    expect(host.querySelector('table[aria-label="writer subagents"]')).toBeNull()
    dispose()
  })

  it('lists a role\'s subagents costliest first, without the columns every one shares, and opens a subagent from its title', () => {
    const { tab, opened } = harness({}, { detail: detail(), session: null })
    const { host, dispose } = mount(() => <Team {...tab} />)
    roleButton(host, 'writer').click()
    flush()
    const rows = bodyRows(host)
    expect(rows.map(row => cell(row, 'title')?.textContent)).toEqual(['Task w2', 'Task w1', 'Task w3'])
    expect(headers(host)).not.toContain('status')
    expect(headers(host)).not.toContain('model')
    expect(headers(host)).not.toContain('status_evidence')
    expect(headers(host)).toContain('cost_usd')
    expect(headers(host)).toContain('failures')
    // A token count the same on every row is not a column either.
    expect(headers(host)).not.toContain('input')
    expect(host.textContent).toContain('Input, cache excluded 51')
    expect(host.textContent).toContain('Status ended')
    expect(host.textContent).toContain('Model model-a')
    expect(cell(rows[0], 'cache_read')?.textContent).toBe('726 k')
    expect(cell(rows[0], 'cache_read')?.getAttribute('title')).toBe('725,858 tokens')
    ;(cell(rows[0], 'title')?.querySelector('button') as HTMLElement).click()
    expect(opened).toEqual([{ type: 'agent', id: 'w2', tab: 'overview' }])
    dispose()
  })

  it('says nothing of a hook-reported team when no hook reported on the session, and says it has none when hooks did', () => {
    const without = harness({ '/api/session-stats': () => ({ error: 'session not found' }) }, { detail: detail(0) })
    const first = mount(() => <Team {...without.tab} />)
    expect(first.host.textContent).not.toContain('hook-reported team')
    first.dispose()
    const withHooks = harness({ '/api/session-stats': () => ({ error: 'session not found' }) }, { detail: detail(3) })
    const second = mount(() => <Team {...withHooks.tab} />)
    expect(second.host.textContent).toContain('This session has no hook-reported team.')
    second.dispose()
  })
})
