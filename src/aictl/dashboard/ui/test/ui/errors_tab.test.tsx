// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest'
import { flush } from 'solid-js'
import type { DetailAgent, FlowEvent } from '../../src/data/contract.gen'
import { failureKinds } from '../../src/drawer/failureKindsModel'
import { matchesReference } from '../../src/drawer/flowSteps'
import type { TabProps } from '../../src/drawer/shared'
import Errors from '../../src/drawer/tabs/Errors'
import type { DrawerEntry, DrawerProps } from '../../src/shell/drawerTypes'
import { bodyRows, installDom, layoutHeaders, mount } from './dom'

const cells = (row: Element) => Array.from(row.querySelectorAll('td')).map(td => td.textContent)
const base = new Date(2026, 10, 16, 14, 51, 0).getTime() / 1000

const detail = { errors: [
  { ts: base + 5, key: 'tool:task:Model "claude-opus-#" is not available.', detail: 'Model "claude-opus-5" is not available.' },
  { ts: base + 2, key: 'api:invalid_request:', detail: 'invalid_request' },
  { ts: base + 1, key: 'tool:mcp__db__query:Timeout after #s', detail: 'Timeout after 30s' }], loop: null } as unknown as DetailAgent

function harness() {
  const opened: DrawerEntry[] = []
  const tab = { shell: { ctx: { copy() {}, scope: () => 'local', nodeId: () => null }, open: (entry: DrawerEntry) => opened.push(entry), changeTab() {} } as unknown as DrawerProps,
    entry: { type: 'agent', id: 's', tab: 'errors' }, detail: Object.assign(() => ({ data: detail, status: 'ready' as const, error: null }), { retry() {} }),
    agent: () => undefined, runtime: () => undefined, session: () => 's' } as unknown as TabProps
  return { opened, tab }
}

beforeEach(() => { installDom(); layoutHeaders() })

describe('DRW-ER-01 · The Failures tab', () => {
  it('shows the tool and the message as text, and keeps the grouping key out of sight', () => {
    const { tab } = harness()
    const { host, dispose } = mount(() => <Errors {...tab} />)
    const rows = bodyRows(host).map(cells)
    expect(rows.map(row => row.slice(1))).toEqual([['task', 'Model "claude-opus-5" is not available.'], ['Model request', 'invalid_request'],
      ['db › query', 'Timeout after 30s']])
    expect(host.textContent).not.toMatch(/tool:|api:|#/)
    dispose()
  })

  it('opens the Flow step of a failure from its time, and the group of failures from its message', () => {
    const { opened, tab } = harness()
    const { host, dispose } = mount(() => <Errors {...tab} />)
    const first = bodyRows(host)[0]
    first.querySelector<HTMLButtonElement>('td[data-col="ts"] button')!.click(); flush()
    first.querySelector<HTMLButtonElement>('td[data-col="message"] button')!.click(); flush()
    expect(opened).toEqual([
      { type: 'agent', id: 's', tab: 'flow', failedAt: base + 5 },
      { type: 'error', key: 'tool:task:Model "claude-opus-#" is not available.' }])
    dispose()
  })
})

describe('DRW-ER-02 · A failure time names a Flow event', () => {
  const event = (type: string, ts: number, extra: Partial<FlowEvent> = {}): FlowEvent => ({ type, ts, source: 'store', rt_tokens: null, cum_tokens: null, ...extra })
  const ref = { field: 'failed_at', id: String(base + 5) }
  it('matches the failed call at that time, not a successful call or the end of a subagent at the same second', () => {
    expect(matchesReference(event('tool_use', base + 5.0004, { success: false }), ref)).toBe(true)
    expect(matchesReference(event('tool_use', base + 5, { success: true }), ref)).toBe(false)
    expect(matchesReference(event('subagent_end', base + 5, { is_error: true }), ref)).toBe(false)
    expect(matchesReference(event('tool_use', base + 6, { success: false }), ref)).toBe(false)
  })
  it('still matches an event by a plain reference field', () => {
    expect(matchesReference(event('tool_use', 1, { tool_call_id: 'tc1' }), { field: 'tool_call_id', id: 'tc1' })).toBe(true)
    expect(matchesReference(event('tool_use', 1, { tool_call_id: 'tc2' }), { field: 'tool_call_id', id: 'tc1' })).toBe(false)
  })
})

// A Copilot CLI session: 373 failures, of which the newest 200 are listed.
describe('DRW-ER-03 · Failure kinds, ranked', () => {
  const listed = [
    ...Array.from({ length: 150 }, (_, index) => ({ ts: base + 100 + index, key: 'tool:bash:Exit code #', detail: `Exit code ${index % 3 + 1}` })),
    ...Array.from({ length: 50 }, (_, index) => ({ ts: base + 10 + index, key: 'api:rate_limited:', detail: 'rate_limited' })),
  ]
  const session = { agent: { id: 's', failures: 373 }, errors: listed, loop: null,
    tool_totals: [{ name: 'bash', mcp_server: null, calls: 9000, failed: 300 }] } as unknown as DetailAgent
  const mountWith = (data: DetailAgent) => {
    const { opened, tab } = harness()
    return { opened, ...mount(() => <Errors {...tab} detail={Object.assign(() => ({ data, status: 'ready' as const, error: null }), { retry() {} })} />) }
  }

  it('says how many of the session\'s failures are listed', () => {
    const { host, dispose } = mountWith(session)
    const failures = Array.from(host.querySelectorAll('dl')).find(item => item.querySelector('dt')?.textContent === 'Failures')!
    expect(Array.from(failures.querySelectorAll('dd')).map(dd => dd.textContent)).toEqual(['373', '200 of 373 listed'])
    dispose()
  })

  it('groups the failures by kind, the most frequent first, with the tool\'s failures out of its calls', () => {
    expect(failureKinds(listed, session.tool_totals)?.map(kind => [kind.key, kind.count, kind.first, kind.last, kind.toolFailed, kind.toolCalls]))
      .toEqual([['tool:bash:Exit code #', 150, base + 100, base + 249, 300, 9000], ['api:rate_limited:', 50, base + 10, base + 59, undefined, undefined]])
    const { host, opened, dispose } = mountWith(session)
    const kinds = Array.from(host.querySelectorAll('li[data-kind]'))
    expect(kinds.map(kind => kind.querySelector('[data-count]')?.textContent)).toEqual(['150', '50'])
    expect(kinds[0].querySelector('[data-share]')?.textContent).toBe('300 of 9.0 k bash calls failed')
    kinds[0].querySelector<HTMLButtonElement>('[data-open]')!.click(); flush()
    kinds[0].querySelector<HTMLButtonElement>('[data-tool] [data-open]')!.click(); flush()
    expect(opened).toEqual([{ type: 'error', key: 'tool:bash:Exit code #' }, { type: 'tool', name: 'bash' }])
    // Each failure is still there, behind an expand.
    expect(host.querySelector('details summary')?.textContent).toBe('Each listed failure (200 of 373 listed)')
    expect(host.querySelector('details')?.hasAttribute('open')).toBe(false)
    dispose()
  })

  it('says in one line that no loop was detected', () => {
    const { host, dispose } = mountWith(session)
    expect(host.textContent).toContain('No loop detected')
    expect(Array.from(host.querySelectorAll('dt')).map(dt => dt.textContent)).not.toContain('Loop')
    dispose()
  })
})
