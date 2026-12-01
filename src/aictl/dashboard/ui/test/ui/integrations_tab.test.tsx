// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fmtMs, fmtN, fmtUsd, NO_MODEL } from '../../src/design/format'
import Integrations, { listedCalls, modelShares, toolsUsed } from '../../src/drawer/tabs/Integrations'
import { harness } from './drawer_harness'
import { bodyRows, installDom, layoutHeaders, mount } from './dom'

beforeEach(() => { installDom(); layoutHeaders() })

const summary = (extra: object = {}) => ({ total_calls: 3, total_errors: 0, by_model: { m1: 3 }, avg_latency_ms: null, p95_latency_ms: null, ...extra })
const mcp = (servers: object[] = [], extra: object = {}) => ({ session_id: 'sess-1', servers, total_calls: servers.length, configured_servers: [], ...extra })
const routes = (calls: object, servers: object) => ({ '/api/api-calls': () => calls, '/api/session-mcp-usage': () => servers })
const stat = (host: Element, label: string) => {
  const dl = Array.from(host.querySelectorAll('dl')).find(item => item.querySelector('dt')?.textContent === label)
  return dl?.textContent?.slice(label.length)
}

describe('INT-UI · Integrations tab', () => {
  it('says "not available" for a latency nobody recorded, never 0 ms', () => {
    const { tab } = harness(routes({ calls: [{ session_id: 's', ts: 1, model: 'm1', input_tokens: 1, output_tokens: 1, duration_ms: null, status: 'ok' }],
      summary: summary({ source: 'stored requests' }) }, mcp()), { agent: { tool: 'copilot-cli' } })
    const { host, dispose } = mount(() => <Integrations {...tab} />)
    expect(stat(host, 'Calls')).toContain('3')
    expect(stat(host, 'Calls')).toContain('stored requests')
    expect(stat(host, 'Mean latency')).toContain('Not available')
    expect(stat(host, 'P95 latency')).toContain('Not available')
    expect(host.textContent).not.toContain('0 ms')
    dispose()
  })

  // f2cf44a6: "Input tokens" read about 2 a call: it is the input past the cache, and says so.
  it('names the input column of the model calls for the uncached input it holds', () => {
    const { tab } = harness(routes({ calls: [{ session_id: 's', ts: 1, model: 'm1', input_tokens: 2, output_tokens: 1, duration_ms: 5, status: 'ok' }],
      summary: summary() }, mcp()), { agent: { tool: 'copilot-cli' } })
    const { host, dispose } = mount(() => <Integrations {...tab} />)
    const table = Array.from(host.querySelectorAll('table')).find(node => node.getAttribute('aria-label') === 'Model calls' || node.textContent?.includes('m1'))!
    const heads = Array.from(table.querySelectorAll('thead th')).map(th => th.textContent?.replace(/\s*↕$/, '').trim())
    expect(heads).toContain('Uncached input tokens')
    expect(heads).not.toContain('Input tokens')
    dispose()
  })

  it('says no model calls were recorded instead of a row of zeros', () => {
    const { tab } = harness(routes({ calls: [], summary: summary({ total_calls: 0, by_model: {}, source: null }) }, mcp()), { agent: { tool: 'copilot-cli' } })
    const { host, dispose } = mount(() => <Integrations {...tab} />)
    expect(host.textContent).toContain('No model calls recorded for this session.')
    expect(stat(host, 'Mean latency')).toBeUndefined()
    dispose()
  })

  it('lists the servers the session used apart from the configured ones, and no "Servers 0" for none', () => {
    const used = [{ server_name: 'computer-use', call_count: 5, err_count: 1, total_duration_ms: null, last_ts: 50 }]
    const { tab } = harness(routes({ calls: [], summary: summary() }, mcp(used, { total_calls: 5, configured_servers: ['github'] })), { agent: { tool: 'copilot-cli' } })
    const first = mount(() => <Integrations {...tab} />)
    expect(first.host.textContent).toContain('MCP servers used')
    expect(stat(first.host, 'Servers used')).toBe('1')
    expect(stat(first.host, 'Configured in project files')).toBe('github')
    expect(bodyRows(first.host).some(row => row.textContent?.includes('computer-use'))).toBe(true)
    first.dispose()

    const none = harness(routes({ calls: [], summary: summary() }, mcp()), { agent: { tool: 'copilot-cli' } })
    const second = mount(() => <Integrations {...none.tab} />)
    expect(second.host.textContent).toContain('No MCP tool calls recorded for this session.')
    expect(stat(second.host, 'Servers used')).toBeUndefined()
    expect(stat(second.host, 'Configured in project files')).toBe('none found')
    second.dispose()
  })

  it('shows only the panels that can apply to the session tool', () => {
    const empty = routes({ calls: [], summary: summary() }, mcp())
    const cli = mount(() => <Integrations {...harness(empty, { agent: { tool: 'copilot-cli' } }).tab} />)
    expect(cli.host.textContent).not.toContain('Rate limits')
    expect(cli.host.textContent).not.toContain('VS Code language models')
    cli.dispose()
    const claude = mount(() => <Integrations {...harness(empty, { agent: { tool: 'claude-code' } }).tab} />)
    expect(claude.host.textContent).toContain('Rate limits')
    claude.dispose()
    const vscode = mount(() => <Integrations {...harness(empty, { agent: { tool: 'copilot-vscode' } }).tab} />)
    expect(vscode.host.textContent).toContain('VS Code language models')
    vscode.dispose()
  })

  it('shows durations in milliseconds as durations, never as a count: 12000 ms is 12 s, not 12 k', () => {
    const used = [{ server_name: 'github', call_count: 2, err_count: 0, total_duration_ms: 15955, last_ts: 50 }]
    const { tab } = harness(routes({ calls: [{ session_id: 's', ts: 1, model: 'm1', input_tokens: 1, output_tokens: 1, duration_ms: 12000, status: 'ok' }],
      summary: summary({ avg_latency_ms: 15955, p95_latency_ms: 420 }) }, mcp(used, { total_calls: 2 })), { agent: { tool: 'copilot-cli' } })
    const { host, dispose } = mount(() => <Integrations {...tab} />)
    expect(stat(host, 'Mean latency')).toBe(fmtMs(15955))
    expect(stat(host, 'P95 latency')).toBe('420 ms')
    const cells = bodyRows(host).map(row => row.textContent ?? '').join('\n')
    expect(cells).toContain(fmtMs(12000))
    expect(cells).toContain(fmtMs(15955))
    expect(host.textContent).not.toContain('15,955')
    expect(host.textContent).not.toMatch(/\b12 k\b/)
    dispose()
  })

  it('says how many of all the calls the list holds', () => {
    expect(listedCalls(200, 1234)).toBe('200 newest of 1,234 calls')
    expect(listedCalls(3, 3)).toBe('All 3 calls')
    const { tab } = harness(routes({ calls: [{ session_id: 's', ts: 1, model: 'm1', input_tokens: 1, output_tokens: 1, duration_ms: 5, status: 'ok' }],
      summary: summary() }, mcp()), { agent: { tool: 'copilot-cli' } })
    const { host, dispose } = mount(() => <Integrations {...tab} />)
    expect(host.textContent).toContain('1 newest of 3 calls')
    dispose()
  })

  it('shows messages, tokens and cost by model with share bars, each model linking to what it names', () => {
    const by_model = [
      { model: 'claude-opus-5-5', msgs: 30, input: 1_200_000, output: 40_000, cache_read: 9_000_000, cache_write: null, cost_usd: 12.5, tokens: 0, cached_share: null },
      { model: 'claude-haiku-5', msgs: 10, input: 2000, output: 300, cache_read: null, cache_write: null, cost_usd: null, tokens: 0, cached_share: null },
    ]
    expect(modelShares(by_model as never, { other: 99 }).map(row => [row.model, row.share])).toEqual([['claude-opus-5-5', 0.75], ['claude-haiku-5', 0.25]])
    expect(modelShares([], { m1: 3 })).toEqual([{ model: 'm1', msgs: 3, input: null, output: null, cache_read: null, cost_usd: null, share: 1 }])
    const { tab } = harness(routes({ calls: [], summary: summary() }, mcp()), { agent: { tool: 'claude-code' }, detail: { by_model } as never })
    const { host, dispose } = mount(() => <Integrations {...tab} />)
    const list = host.querySelector('[aria-label="Messages by model"]')!
    const links = Array.from(list.querySelectorAll('a'))
    expect(links.map(link => link.textContent)).toEqual(['claude-opus-5-5', 'claude-haiku-5'])
    expect(new URL(links[0].href, 'http://x').searchParams.get('model')).toBe('claude-opus-5-5')
    expect(Array.from(list.querySelectorAll('meter')).map(meter => meter.getAttribute('value'))).toEqual(['30', '10'])
    expect(list.textContent).toContain('75%')
    expect(list.textContent).toContain(`cache read ${fmtN(9_000_000)}`)
    expect(list.textContent).toContain(fmtUsd(12.5))
    expect(list.querySelector('small')?.getAttribute('title')).toContain('30 messages of 40 (75%)')
    expect(host.textContent).toContain("Bar: the model's share of the session's 40 messages.")
    dispose()
  })

  it('names the messages that carry no model id and links them nowhere, never a blank row', () => {
    const by_model = [
      { model: 'claude-opus-5-5', msgs: 30, input: 1, output: 1, cache_read: null, cache_write: null, cost_usd: null, tokens: 0, cached_share: null },
      { model: '', msgs: 17, input: null, output: null, cache_read: null, cache_write: null, cost_usd: null, tokens: 0, cached_share: null },
    ]
    const { tab } = harness(routes({ calls: [], summary: summary() }, mcp()), { agent: { tool: 'claude-code' }, detail: { by_model } as never })
    const { host, dispose } = mount(() => <Integrations {...tab} />)
    const list = host.querySelector('[aria-label="Messages by model"]')!
    const items = Array.from(list.querySelectorAll('li'))
    expect(items[1].textContent).toContain(NO_MODEL)
    expect(items[1].querySelector('a')).toBeNull()
    expect(items[1].querySelector(`[title="17 messages of this session carry no model id in their record"]`)).not.toBeNull()
    expect(Array.from(list.querySelectorAll('a')).map(link => link.textContent)).toEqual(['claude-opus-5-5'])
    dispose()
  })

  it('reads the stored calls of a long session past the first page, each call once, to the end', async () => {
    const all = Array.from({ length: 5 }, (_, i) => ({ session_id: 's', ts: 100 - i, model: 'm1', input_tokens: 1, output_tokens: 1,
      duration_ms: 5, status: 'ok' }))
    const asked: string[] = []
    vi.stubGlobal('fetch', vi.fn<typeof globalThis.fetch>(async path => {
      const after = new URL(String(path), 'http://x').searchParams.get('after')
      asked.push(after ?? '')
      const start = Number(after) + 1
      const rows = all.slice(start, start + 2)
      return new Response(JSON.stringify({ calls: rows, next: start + 2 < all.length ? String(start + 1) : null }))
    }))
    const { tab } = harness(routes({ calls: all.slice(0, 2), next: '1', summary: summary({ total_calls: 5, source: 'stored requests' }) }, mcp()),
      { agent: { tool: 'copilot-cli' } })
    const { host, dispose } = mount(() => <Integrations {...tab} />)
    expect(host.textContent).toContain('2 newest of 5 calls')
    const readAll = Array.from(host.querySelectorAll('[data-more-rows] button')).find(button => button.textContent?.startsWith('Read all'))!
    expect(readAll.textContent).toBe('Read all 3 more model calls')
    readAll.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await vi.waitFor(() => expect(host.textContent).toContain('All 5 calls'))
    expect(asked).toEqual(['1', '3'])
    expect(host.querySelector('[data-more-rows]')).toBeNull()
    vi.unstubAllGlobals()
    dispose()
  })

  it('says how many tools the session used when none came from an MCP server', () => {
    const tool_totals = ['Bash', 'Read', 'Edit'].map(name => ({ name, mcp_server: null, calls: 4 }))
    expect(toolsUsed(tool_totals as never)?.text).toBe('3 tools used, 0 from MCP servers')
    expect(toolsUsed([])).toBeUndefined()
    const { tab } = harness(routes({ calls: [], summary: summary() }, mcp()), { agent: { tool: 'copilot-cli' }, detail: { tool_totals } as never })
    const { host, dispose } = mount(() => <Integrations {...tab} />)
    expect(host.textContent).toContain('3 tools used, 0 from MCP servers')
    expect(host.textContent).not.toContain('No MCP tool calls recorded')
    dispose()
  })

  it('keeps the session files in Artifacts and links there', () => {
    const { tab, asked } = harness(routes({ calls: [], summary: summary() }, mcp()), { agent: { tool: 'copilot-cli' }, detail: { artifacts_total: 4 } })
    const { host, dispose } = mount(() => <Integrations {...tab} />)
    expect(asked.some(path => path.includes('/api/copilot-sessions'))).toBe(false)
    expect(host.textContent).toContain('4 session files')
    dispose()
  })
})
