// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest'
import { flush } from 'solid-js'
import type { DetailAgent } from '../../src/data/contract.gen'
import type { TabProps } from '../../src/drawer/shared'
import Tools from '../../src/drawer/tabs/Tools'
import { callCounts, relativeTarget, spread } from '../../src/drawer/toolCallsModel'
import type { DrawerEntry, DrawerProps } from '../../src/shell/drawerTypes'
import { bodyRows, installDom, layoutHeaders, mount } from './dom'

const cells = (row: Element) => Array.from(row.querySelectorAll('td')).map(td => td.textContent)
const heads = (host: Element) => Array.from(host.querySelectorAll('thead th')).map(th => th.textContent?.replace(/\s*↕$/, '').trim())
const section = (host: Element, title: string) => Array.from(host.querySelectorAll('section'))
  .find(item => item.querySelector('h3')?.textContent?.startsWith(title))!

const base = new Date(2026, 10, 16, 14, 51, 0).getTime() / 1000
const call = (extra: object) => ({ ts: base, name: 'Bash', target: 'ls', duration_ms: 121.99, failed: false, confirm: 'auto', input_bytes: 2221, output_bytes: 163,
  agent_id: 's', agent: 'Main agent', ...extra })
const detail = {
  agent: { id: 's', tool_calls: 833 },
  tool_calls: [call({ ts: base + 7 }), call({ ts: base + 8, agent_id: 's/a1', agent: 'Explore: map the allocator', duration_ms: 19000, target: 'git status' }),
    call({ ts: base + 9, agent_id: 's/a2', agent: null, name: 'mcp__db__query' })],
  tool_totals: [
    { name: 'Bash', mcp_server: null, calls: 583, failed: 13, total_ms: 848488, p50_ms: 484, p95_ms: 19000, max_ms: 1, input_bytes: 345314,
      output_bytes: 1698668, avg_input_bytes: 1, avg_output_bytes: 1, max_output_bytes: 1, details: [
        { kind: 'program', detail: 'git', calls: 400, failed: 10, total_ms: 800000, p50_ms: 500, p95_ms: 19000, max_ms: 1 },
        { kind: 'program', detail: 'pytest', calls: 180, failed: 3, total_ms: 48000, p50_ms: 200, p95_ms: 900, max_ms: 1 },
        { kind: 'program', detail: '', calls: 3, failed: 0, total_ms: 488, p50_ms: 100, p95_ms: 300, max_ms: 1 }] },
    { name: 'mcp__db__query', mcp_server: 'db', calls: 2, failed: 0, total_ms: 40, p50_ms: 20, p95_ms: 20, max_ms: 20, input_bytes: 10,
      output_bytes: 20, avg_input_bytes: 5, avg_output_bytes: 10, max_output_bytes: 20 }],
} as unknown as DetailAgent
const tab = { shell: { ctx: { copy() {}, scope: () => 'local', nodeId: () => null } } as unknown as DrawerProps,
  entry: { type: 'agent', id: 's', tab: 'tools' }, detail: Object.assign(() => ({ data: detail, status: 'ready', error: null }), { retry() {} }),
  agent: () => detail.agent, runtime: () => undefined, session: () => 's' } as unknown as TabProps

beforeEach(() => { installDom(); layoutHeaders() })

describe('DRW-TL-01 · The Tool calls tab', () => {
  it('names the agent of each call, shows times to the second and says how many calls are shown of the total', () => {
    const { host, dispose } = mount(() => <Tools {...tab} />)
    const calls = section(host, 'Individual calls')
    expect(calls.querySelector('h3')?.textContent).toBe('Individual calls · newest 3 of 833 shown')
    expect(heads(calls).slice(0, 4)).toEqual(['Time', 'Agent', 'Name', 'Target'])
    const rows = bodyRows(calls).map(cells)
    expect(rows.map(row => row.slice(0, 2))).toEqual([
      [expect.stringMatching(/:07$/), 'Main agent'], [expect.stringMatching(/:08$/), 'Explore: map the allocator'],
      [expect.stringMatching(/:09$/), 'n/aNot available from this source']])
    // The id of the agent is on hover.
    expect(bodyRows(calls)[1].querySelector('td[data-col="agent"]')?.getAttribute('title')).toBe('s/a1')
    dispose()
  })

  it('shows durations as durations and sizes as sizes', () => {
    const { host, dispose } = mount(() => <Tools {...tab} />)
    const table = host.querySelector('table[aria-label="Calls by tool"]')!
    expect(heads(table)).toEqual(['Name', 'MCP server', 'Calls', 'Failed', 'Total time', 'P50', 'P95', 'Slowest', 'Slowest ÷ P50',
      'Input', 'Output', 'Largest output'])
    const bash = bodyRows(table).map(cells).find(row => row[0] === 'Bash')!
    expect(bash.slice(0, 7)).toEqual(['Bash', 'built-in', '583', '13', '14 min', '484 ms', '19 s'])
    expect(cells(bodyRows(table).find(row => row.textContent?.startsWith('db › query'))!)[1]).toBe('db')
    const individual = bodyRows(section(host, 'Individual calls')).map(cells)
    expect(individual[1][4]).toBe('19 s')
    dispose()
  })

  it('does not claim a cap when every call is listed', () => {
    const all = { ...detail, agent: { id: 's', tool_calls: 3 } } as unknown as DetailAgent
    const { host, dispose } = mount(() => <Tools {...tab} detail={Object.assign(() => ({ data: all, status: 'ready' as const, error: null }), { retry() {} })} />)
    expect(section(host, 'Individual calls').querySelector('h3')?.textContent).toBe('Individual calls')
    dispose()
  })
})

// A Copilot CLI session: 21,000 calls and 373 failures, of which the newest 200 calls are listed with 5 failed.
const big = (extra: object = {}) => {
  const listed = Array.from({ length: 200 }, (_, index) => call({ ts: base + index, failed: index < 5, agent_id: 's', target: `/home/me/repo/src/${index % 2 ? 'b' : 'a'}.ts` }))
  return { ...detail, agent: { id: 's', tool_calls: 21000, failures: 373, project: '/home/me/repo' }, tool_calls: listed,
    tool_totals: [{ ...detail.tool_totals[0], calls: 21000, failed: 373 }], ...extra } as unknown as DetailAgent
}
const withData = (data: DetailAgent, open: (entry: DrawerEntry) => void = () => undefined) => ({ ...tab, shell: { ...tab.shell, open },
  detail: Object.assign(() => ({ data, status: 'ready' as const, error: null }), { retry() {} }) }) as TabProps
const stat = (host: Element, label: string) => Array.from(host.querySelectorAll('dl'))
  .find(item => item.querySelector('dt')?.textContent === label)?.querySelector('dd')?.textContent

describe('DRW-TL-02 · The failed calls of the whole session', () => {
  it('counts the failures of the session, not those of the newest calls listed', () => {
    expect(callCounts(big())).toEqual({ calls: 21000, failed: 373, listed: 200 })
    // Without the session record, the per-tool totals count; the list counts only when nothing else does.
    expect(callCounts(big({ agent: { id: 's' } }))).toEqual({ calls: 21000, failed: 373, listed: 200 })
    expect(callCounts(big({ agent: { id: 's' }, tool_totals: [] }))).toEqual({ calls: 200, failed: 5, listed: 200 })
    const { host, dispose } = mount(() => <Tools {...withData(big())} />)
    expect(stat(host, 'Failed')).toBe('373')
    const meter = host.querySelector('meter[aria-label="Failed calls"]')!
    expect([meter.getAttribute('value'), meter.getAttribute('max')]).toEqual(['373', '21000'])
    dispose()
  })
})

describe('DRW-TL-03 · Names open what they name', () => {
  it('opens the tool from its name, with no separate Actions column, and the subagent from the agent cell', () => {
    const opened: DrawerEntry[] = []
    const { host, dispose } = mount(() => <Tools {...withData(detail, entry => opened.push(entry))} />)
    const table = host.querySelector('table[aria-label="Calls by tool"]')!.closest('section')!
    expect(heads(table)).not.toContain('Actions')
    bodyRows(table)[0].querySelector<HTMLButtonElement>('td[data-col="name"] button')!.click(); flush()
    const calls = section(host, 'Individual calls')
    // The main agent is the drawer already open: its cell is text. A subagent's cell opens it.
    expect(bodyRows(calls)[0].querySelector('td[data-col="agent"] button')).toBeNull()
    bodyRows(calls)[1].querySelector<HTMLButtonElement>('td[data-col="agent"] button')!.click(); flush()
    expect(opened).toEqual([{ type: 'tool', name: 'Bash' }, { type: 'agent', id: 's/a1', tab: 'overview' }])
    dispose()
  })
})

describe('DRW-TL-04 · Cells that say something', () => {
  it('leaves out the MCP card with no MCP tool, and columns that are the same on every row', () => {
    const builtIn = { ...detail, tool_totals: [detail.tool_totals[0]] } as unknown as DetailAgent
    const { host, dispose } = mount(() => <Tools {...withData(builtIn)} />)
    expect(Array.from(host.querySelectorAll('h3')).map(h => h.textContent)).not.toContain('MCP server totals')
    // Every listed call succeeded and was confirmed the same way: no Failed or Confirm column.
    expect(heads(section(host, 'Individual calls'))).not.toEqual(expect.arrayContaining(['Failed']))
    expect(heads(section(host, 'Individual calls'))).not.toContain('Confirm')
    dispose()
  })

  it('marks a failed call instead of writing true or false, and strips the repository folder from targets', () => {
    const { host, dispose } = mount(() => <Tools {...withData(big())} />)
    const rows = bodyRows(section(host, 'Individual calls'))
    const failed = rows.map(row => row.querySelector('td[data-col="failed"]')?.textContent)
    expect(failed.slice(0, 6)).toEqual(['✕ Failed', '✕ Failed', '✕ Failed', '✕ Failed', '✕ Failed', ''])
    expect(host.querySelector('section')!.textContent).not.toMatch(/true|false/)
    const target = rows[0].querySelector('td[data-col="target"]')!
    expect([target.textContent, target.getAttribute('title')]).toEqual(['src/a.ts', '/home/me/repo/src/a.ts'])
    dispose()
  })

  it('takes the repository folder out of paths and commands, and leaves other folders alone', () => {
    expect(relativeTarget('/home/me/repo/src/a.ts', '/home/me/repo/')).toBe('src/a.ts')
    expect(relativeTarget('cd /home/me/repo && make', '/home/me/repo')).toBe('cd . && make')
    expect(relativeTarget('/home/me/repository/a.ts', '/home/me/repo')).toBe('/home/me/repository/a.ts')
    expect(relativeTarget('C:\\src\\app\\x.py', 'C:\\src\\app')).toBe('x.py')
    expect(relativeTarget('ls', undefined)).toBe('ls')
  })
})

describe('DRW-TL-05 · Calls and time as bars', () => {
  it('draws calls and total time per tool as bars, with the numbers in the legend, and marks a slow tail', () => {
    const { host, dispose } = mount(() => <Tools {...tab} />)
    const calls = host.querySelector('[data-chart="tool-calls"]')!
    // One bar per tool and program, busiest first: "Bash" alone says nothing of what ran.
    expect(Array.from(calls.querySelectorAll('li[data-row]')).map(row => row.getAttribute('data-row')))
      .toEqual(['Bash › git', 'Bash › pytest', 'Bash › no command recorded', 'db › query'])
    expect(calls.querySelector('[aria-label$="legend"]')?.textContent).toBe('Succeeded 572Failed 13')
    const time = host.querySelector('[data-chart="tool-time"]')!
    expect(time.querySelector('li[data-row="Bash"] [data-total]')?.textContent).toBe('14 min')
    // Bash: P95 19 s is 39× its 484 ms median; the database tool's calls all take 20 ms.
    expect(time.querySelector('li[data-row="Bash"] small')?.textContent).toMatch(/^▲ P95 39×/)
    expect(time.querySelector('li[data-row="mcp__db__query"] small')).toBeNull()
    expect(spread({ p50_ms: 484, p95_ms: 19000, max_ms: 20000 }).far).toBe(true)
    expect(spread({ p50_ms: 20, p95_ms: 20, max_ms: 20 }).far).toBe(false)
    dispose()
  })
})

describe('DRW-TL-06 · Calls by tool and program', () => {
  it('lists every program of every tool, adding up to the tool, and opens the tool kept to one program', () => {
    const opened: DrawerEntry[] = []
    const { host, dispose } = mount(() => <Tools {...withData(detail, entry => opened.push(entry))} />)
    const table = host.querySelector('table[aria-label="Calls by tool and program"]')!
    const rows = bodyRows(table).map(cells)
    expect(rows.map(row => row.slice(0, 3))).toEqual([['Bash', 'git', '400'], ['Bash', 'pytest', '180'],
      ['Bash', 'no command recorded', '3'], ['db › query', 'other calls', '2']])
    expect(rows.filter(row => row[0] === 'Bash').reduce((sum, row) => sum + Number(row[2]), 0)).toBe(583)
    table.querySelector<HTMLButtonElement>('tbody tr td[data-col="detail"] button')!.click(); flush()
    expect(opened).toEqual([{ type: 'tool', name: 'Bash', group: { kind: 'program', detail: 'git' } }])
    expect(table.querySelector('tbody tr td[data-col="detail"]')?.getAttribute('title')).toContain('Bash › git: 400 of the 583 calls of Bash')
    dispose()
  })
})
