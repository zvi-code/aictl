// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest'
import { flush } from 'solid-js'
import type { PanelContext } from '../../src/panels/types'
import { NodeStatusTable } from '../../src/panels/health/Nodes'
import { nodeStatusRead, noticeText, readingSummary, scopeBadge, statusPath, type StatusRow } from '../../src/panels/health/nodeStatus'
import { ScopeStatus } from '../../src/shell/ScopeStatus'
import { setNodes } from '../../src/data/nodeNames'
import { bodyRows, installDom, layoutHeaders, mount } from './dom'

const NOW = 1_800_000_000
const GB = 1e9

function row(node: string, status: StatusRow['status'], reading: boolean, extra: Partial<StatusRow> = {}): StatusRow {
  return {
    node_id: node, reported_at: status === 'none' ? null : status === 'stale' ? NOW - 900 : NOW - 20, status, origin: 'store',
    record: status === 'none' ? null : {
      node_id: node, reported_at: NOW - 20, version: '2.4.0', layout: { version: 7, data_epoch: 'e1' },
      state: reading ? 'reading history' : 'current', daemon_started_at: NOW - 3600,
      history: {
        state: reading ? 'reading' : 'done', files: 2016, complete: reading ? 137 : 2016, reading: reading ? 1 : 0,
        waiting: reading ? 1878 : 0, outside_window: 0, bytes: 14.5 * GB, bytes_read: reading ? 3.1 * GB : 14.5 * GB,
        bytes_skipped: 0, bytes_to_read: reading ? 11.4 * GB : 0, percent: reading ? 21.4 : 100,
        rate_bps: reading ? 1.1e6 : null, eta_s: reading ? 9600 : null,
        by_tool: [{ tool: 'claude-code', files: 2016, complete: 137, reading: 1, waiting: 1878, bytes: 14.5 * GB,
          bytes_read: 3.1 * GB, bytes_to_read: 11.4 * GB }],
      },
      readers: [{ name: 'transcript-usage', label: 'Transcript reader', state: 'reading history', last_success_at: NOW - 30,
        last_error: null, rows_total: 4200, progress: null }],
      writer: { status: 'active', rows_queued: 1234, bytes_queued: 5e6, in_flight: 2, failures: 0, rows_dropped: 0,
        tables_failing: [], last_error: null },
      tasks: [{ name: 'schema', label: 'store schema', state: 'done', started_at: NOW - 3600, ended_at: NOW - 3598,
        progress: '', result: 'layout 7, data epoch e1', last_error: null }],
    },
    ...extra,
  }
}

const fleet = [row('mac', 'reported', true), row('win', 'reported', true), row('linux', 'reported', false),
  row('old', 'none', false), row('gone', 'stale', false)]

function context(rows: StatusRow[] | undefined, asked: string[] = []) {
  const navigations: unknown[] = []
  const ctx = {
    scope: () => 'fleet', nodeId: () => null, metadata: () => undefined,
    navigate: (patch: unknown) => navigations.push(patch),
    detail: (path: () => string | undefined) => Object.assign(() => {
      const p = path()
      if (p) asked.push(p)
      return rows ? { data: { view: 'status', rows }, status: 'ready', error: null } : undefined
    }, { retry: () => {} }),
  } as unknown as PanelContext
  return { ctx, navigations }
}

beforeEach(() => { installDom(); layoutHeaders() })

describe('node status', () => {
  it('counts the nodes that still read history and says it with figures', () => {
    const summary = readingSummary(fleet)!
    expect(summary).toEqual({ reading: 2, nodes: 4, complete: 274, files: 4032 })
    expect(noticeText(summary)).toBe('History is still being read on 2 of 4 nodes: 274 of 4,032 files; figures are incomplete')
    expect(readingSummary([row('mac', 'reported', false), row('old', 'none', false)])).toBeUndefined()
    expect(noticeText(readingSummary([row('mac', 'reported', true)])!)).toMatch(/^History is still being read on this node:/)
    expect(statusPath('node', 'win')).toBe('/api/board/nodes?view=status&scope=node&node_id=win')
  })

  it('shows one row per node with concrete figures, flags a silent node and an older one', () => {
    const { ctx } = context(undefined)
    setNodes('mac', fleet.map(r => r.node_id)); flush()
    const { host, dispose } = mount(() => <NodeStatusTable ctx={ctx} rows={fleet} now={() => NOW} />)
    const rows = bodyRows(host)
    const text = (i: number, col: string) => rows[i].querySelector(`td[data-col="${col}"]`)?.textContent ?? ''
    expect(rows.length).toBe(5)
    expect(text(0, 'status')).toContain('Reading history')
    expect(text(0, 'files')).toContain('137 of 2,016 files')
    expect(text(0, 'bytes')).toContain('3.1 GB of 14.5 GB (21.4%)')
    expect(text(0, 'left')).toContain('about 2 h 40 min')
    expect(text(0, 'queued')).toContain('1,234')
    expect(text(0, 'version')).toContain('2.4.0 · layout 7')
    expect(text(3, 'status')).toContain('No status reported')
    expect(text(4, 'status')).toContain('Not reporting for 15 min')
    // This table introduces the node numbers: each with its host name; elsewhere a node is its number.
    expect([text(0, 'node_id'), text(1, 'node_id'), text(4, 'node_id')]).toEqual(['[0] mac', '[4] win', '[1] gone'])
    expect(rows[1].querySelector('button')?.getAttribute('aria-label') ?? rows[1].textContent).toContain('View node [4]')
    // Each node with a record expands to its readers, tools, writer and tasks.
    const summaries = Array.from(host.querySelectorAll('summary'))
    expect(summaries.map(s => s.textContent)).toEqual([
      'Node [0]: readers, history per tool, writer and tasks', 'Node [4]: readers, history per tool, writer and tasks',
      'Node [2]: readers, history per tool, writer and tasks', 'Node [1]: readers, history per tool, writer and tasks'])
    expect(summaries[1].getAttribute('title')).toBe('[4] win')
    const details = host.querySelector('details')!
    details.open = true
    details.dispatchEvent(new Event('toggle'))
    flush()
    expect(details.textContent).toContain('Transcript reader')
    expect(details.textContent).toContain('1,234 rows queued')
    expect(details.textContent).toContain('layout 7, data epoch e1')
    dispose()
    setNodes(null, []); flush()
  })

  it('says in the top row badge how many nodes report, that history is still read, and the live link', () => {
    expect(scopeBadge(fleet, 'All nodes')).toEqual({ count: '3', tone: 'ok', reading: true, lines: [
      'All nodes: 3 of 4 nodes report.',
      'History is still being read on 2 of 4 nodes: 274 of 4,032 files; figures are incomplete.'] })
    expect(scopeBadge([row('mac', 'reported', false)], 'This node', { text: 'Live connected', tone: 'live' })).toEqual({
      count: '1', tone: 'ok', reading: false, lines: ['This node: 1 node reports.', 'Live connected.'] })
    expect(scopeBadge([row('mac', 'reported', false)], 'This node', { text: 'Live paused', tone: 'idle' }).tone).toBe('idle')
    expect(scopeBadge([row('gone', 'stale', false)], 'All nodes')).toMatchObject({ count: '0', tone: 'warning' })
    expect(scopeBadge(undefined, 'All nodes')).toEqual({ count: '', tone: 'idle', reading: false,
      lines: ['All nodes: node status not received yet.'] })
  })

  it('draws the badge with the count, the sentences on hover, and opens Health on a click', () => {
    const asked: string[] = []
    const { ctx, navigations } = context(fleet, asked)
    const { host, dispose } = mount(() => <ScopeStatus ctx={ctx} />)
    const mark = host.querySelector<HTMLElement>('[data-scope-status]')!
    expect(mark.textContent).toBe('3')
    expect(mark.dataset.tone).toBe('ok')
    expect(mark.hasAttribute('data-reading')).toBe(true)
    expect(host.querySelector('[role="tooltip"]')!.textContent).toBe(
      'All nodes: 3 of 4 nodes report.\nHistory is still being read on 2 of 4 nodes: 274 of 4,032 files; figures are incomplete.')
    expect(asked).toContain('/api/board/nodes?view=status&scope=fleet')
    host.querySelector('button')!.click()
    expect(navigations).toEqual([{ screen: 'health' }])
    dispose()
    const done = mount(() => <ScopeStatus ctx={context([row('mac', 'reported', false)]).ctx} />)
    expect(done.host.querySelector('[data-scope-status]')!.hasAttribute('data-reading')).toBe(false)
    done.dispose()
  })

  // The node table of fleet scope came only from the health report, which reads the slow node reports: when that
  // read timed out the table said "Not available" although the status read had answered.
  it('takes the node table from the status read, whatever the health report does', () => {
    const status = { data: { view: 'status', rows: [row('mac', 'reported', false), row('win', 'reported', true)] }, error: null }
    // The health report timed out: no report at all.
    expect(nodeStatusRead(status, undefined)).toEqual({ rows: status.data.rows, error: null, loading: false })
    // The report adds the nodes it knows that publish no record.
    const merged = nodeStatusRead(status, { node_status: [row('old', 'none', false), row('mac', 'reported', true)] })
    expect(merged.rows!.map(r => [r.node_id, r.status])).toEqual([['mac', 'reported'], ['old', 'none'], ['win', 'reported']])
    expect(merged.rows![0].record!.history!.state).toBe('done')
    // A failed status read says why instead of "Not available"; the report's rows still show.
    expect(nodeStatusRead({ data: undefined, error: new Error('Kusto view nodes.status failed: timed out') }, undefined))
      .toEqual({ rows: undefined, error: 'Kusto view nodes.status failed: timed out', loading: false })
    expect(nodeStatusRead({ data: { view: 'status', rows: [], error: 'store down' }, error: null }, undefined).error).toBe('store down')
    expect(nodeStatusRead(undefined, { node_status: [row('mac', 'reported', false)], node_status_error: null }).rows!.length).toBe(1)
    expect(nodeStatusRead(undefined, undefined)).toEqual({ rows: undefined, error: null, loading: true })
  })
})
