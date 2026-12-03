// @vitest-environment jsdom
// Tool confirmations, Failures and errors and Changes: each figure is a label with its value, an error is said
// in words, and a row opens from its first cell.
import { beforeEach, describe, expect, it } from 'vitest'
import { createSignal, flush } from 'solid-js'
import { Changes, Confirmations, errorView, HistoryBreakdown, NO_ERROR_TEXT, reportedTotals } from '../../src/panels/overview/b/History'
import { installDom, layoutHeaders, mount } from './dom'
import { def, pairs, panel } from './overviewPanel'

beforeEach(() => { installDom(); layoutHeaders() })

describe('Tool confirmations', () => {
  const confirms = { asked: 0, auto: 10271, approved: 0, denied: 0, blocked: 23, not_reported: 712, p95_wait_s: null,
    pending: [], by_tool: [{ name: 'powershell', auto: 9000, approved: 0, denied: 0, blocked: 3, not_reported: 12, median_wait_s: null }] }

  it('pairs each outcome with its value and names a figure the source lacks once', () => {
    const { props, opened } = panel('confirms', { reads: [{ state: 'ready', value: confirms }] })
    const { host, dispose } = mount(() => <Confirmations {...props} />)
    expect(pairs(host, 'Confirmation outcomes')).toEqual([['Auto approved', '10.3 K'], ['Blocked by a rule', '23']])
    expect(host.querySelector('progress[aria-label="Auto approved"]')?.getAttribute('max')).toBe('10294')
    expect(host.textContent).toContain('712 calls did not report confirmation status')
    expect(host.textContent).toContain('Not reported by this source: p95 wait (s).')
    expect(host.textContent).not.toContain('Not available from this source')
    // The tool cell opens the tool; there is no Actions column to cut the label.
    expect(Array.from(host.querySelectorAll('thead th')).map(th => th.getAttribute('data-col'))).not.toContain('@actions')
    const open = host.querySelector<HTMLButtonElement>('tbody button[aria-label="Open tool powershell"]')!
    expect(open.textContent).toBe('powershell')
    open.click()
    expect(opened).toEqual([{ type: 'tool', name: 'powershell' }])
    dispose()
  })

  it('keeps unreported calls distinct from decisions and lists their tools only on request', () => {
    const data = { ...confirms, auto: 0, blocked: 0, not_reported: 61196,
      by_tool: [{ name: 'view', auto: 0, approved: 0, denied: 0, blocked: 0, not_reported: 61196 }] }
    const { props } = panel('confirms', { reads: [{ state: 'ready', value: data }] })
    const { host, dispose } = mount(() => <Confirmations {...props} />)
    expect(host.textContent).toContain('No confirmation prompts recorded in this window')
    expect(host.textContent).toContain('61.2 K calls did not report confirmation status')
    expect(host.querySelector('table,progress')).toBeNull()
    const disclosure = host.querySelector('details')!
    disclosure.open = true; disclosure.dispatchEvent(new Event('toggle')); flush()
    expect(host.querySelector('table')?.getAttribute('aria-label')).toBe('Unreported confirmations by tool')
    expect(Array.from(host.querySelectorAll('th')).map(h => h.dataset.col)).toEqual(['name', 'not_reported'])
    dispose()
  })

  it('keeps only the totals with a number', () => {
    expect(reportedTotals([{ path: 'a', label: 'A' }, { path: 'b', label: 'B' }], { a: 0, b: null })).toEqual({
      shown: [{ path: 'a', label: 'A' }], missing: ['B'] })
  })
})

describe('Failures and errors', () => {
  it('names the tool and the reason in words, not the grouping key', () => {
    expect(errorView({ key: 'tool:powershell:', kind: 'Tool', sample: null })).toEqual({ source: 'powershell', reason: NO_ERROR_TEXT })
    expect(errorView({ key: 'tool:Bash:<tool_use_error>File has not been read', kind: 'Tool', sample: '<tool_use_error>File has not been read yet</tool_use_error>' }))
      .toEqual({ source: 'Bash', reason: 'File has not been read yet' })
    expect(errorView({ key: 'tool:view:Path does not exist', kind: 'Tool', sample: null })).toEqual({ source: 'view', reason: 'Path does not exist' })
    expect(errorView({ key: 'api:api_error:529', kind: 'API', sample: 'api_error 529' }))
      .toEqual({ source: 'Model API', reason: 'API error, HTTP 529 (overloaded)' })
    expect(errorView({ key: 'api:rate_limit_error:', kind: 'API' })).toEqual({ source: 'Model API', reason: 'Rate limit error' })
  })

  it('names a group of failures that differ in their numbers by the group, not by one of them', () => {
    // A row once read "Exit code 134" for 1,224 failures with exit codes 1, 2, 127, 255 and more.
    expect(errorView({ key: 'tool:Bash:Exit code #', kind: 'Tool', sample: 'Exit code 134', label: 'Bash: non-zero exit, 6 codes' }))
      .toEqual({ source: 'Bash', reason: 'non-zero exit, 6 codes' })
  })

  it('shows no internal key column', () => {
    expect(def('errors').columns.map(column => column.path)).toEqual(['reason', 'source', 'count', 'agents', 'last_ts'])
  })
})

describe('Changes', () => {
  it('distinguishes unmeasured line counts from measured zero without losing the accessible reason', () => {
    const file = { path: '/repo/file', project: '/repo', lines_added: null, lines_removed: 0, edits: 1, last_ts: 20 }
    const { props } = panel('changesT', { board: { changes: { files: [file, { ...file, path: '/repo/other', lines_added: 2 }] } } })
    const { host, dispose } = mount(() => <Changes {...props} />)
    const marker = host.querySelector<HTMLElement>('tbody td[data-col="lines_added"] [data-missing]')
    expect(marker?.textContent).toBe('—')
    expect(marker?.title).toBe('Not available from this source')
    expect(host.querySelector('tbody td[data-col="lines_removed"]')?.textContent).toContain('−0')
    dispose()
  })

  it('scales the inline diffstat from totals, not the capped list, and does not invent an unreported side', () => {
    const [removed, setRemoved] = createSignal<number | null>(4120)
    const { props } = panel('changesT', {})
    const { host, dispose } = mount(() => <Changes {...props} ctx={{ ...props.ctx, read: () => ({ state: 'ready',
      value: { totals: { files: 707, edits: 2410, lines_added: 71100, lines_removed: removed() } } }) }} />)
    const strip = host.querySelector('[aria-label="Change summary"]')!
    expect(strip.textContent).toContain('+71.1 K')
    expect(strip.textContent).toContain('−4.1 K')
    expect([...strip.querySelectorAll('i')].map(i => Number(i.style.flexGrow))).toEqual([71100, 4120])
    setRemoved(null); flush()
    expect(strip.querySelector('i')).toBeNull()
    dispose()
  })

  it('explains "Outside any project" on the row it marks, and the file cell opens the file', () => {
    const files = [{ path: '/tmp/notes.txt', project: null, node_id: 'node-a', record: 'r1', lines_added: 2, lines_removed: 0, edits: 1, sessions: 1, last_ts: 1 }]
    const { props, opened } = panel('changesT', {
      reads: [{ state: 'ready', value: { totals: { files: 1, outside_projects: { files: 1, lines_added: 2, lines_removed: 0 } } } }],
      board: { changes: { files } },
    })

    const { host, dispose } = mount(() => <Changes {...props} />)
    const cell = host.querySelector('tbody td[data-col="project"]')!
    expect(cell.textContent).toBe('Outside any project')
    expect(cell.getAttribute('title')).toContain('not under a known project folder')
    host.querySelector<HTMLButtonElement>('tbody button[aria-label="Open file /tmp/notes.txt"]')!.click()
    expect(opened).toEqual([{ type: 'file', path: '/tmp/notes.txt', record: 'r1' }])
    dispose()
  })
})

it('computes the testing badge from complete pass/fail buckets rather than the listed commands', () => {
  const [failed, setFailed] = createSignal<(number | null)[]>([0, 263])
  const { props } = panel('tests', {})
  const { host, dispose } = mount(() => <HistoryBreakdown {...props} params={{ compact: true }}
    ctx={{ ...props.ctx, read: s => s === props.def.sources[0] ? { state: 'ready', value: { passed: [250, 1], failed: failed() } }
      : { state: 'empty', value: [] } }} />)
  expect(host.querySelector('[aria-label="Test outcomes"]')?.textContent).toBe('251 / 514 passed · 48.8%')
  setFailed([null, 263]); flush()
  expect(host.querySelector('[aria-label="Test outcomes"]')).toBeNull()
  dispose()
})
