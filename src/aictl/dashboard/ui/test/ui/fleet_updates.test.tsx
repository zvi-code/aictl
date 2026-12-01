// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flush } from 'solid-js'
import type { FleetUpdates } from '../../src/data/contract.gen'
import type { PanelContext } from '../../src/panels/types'
import { NodeStatusTable } from '../../src/panels/health/Nodes'
import { FleetUpdatesView, UpdateButton } from '../../src/panels/health/FleetUpdates'
import { commitState, latestTarget, pollProblems, pollState, requestBody } from '../../src/panels/health/fleetUpdateModel'
import type { StatusRow } from '../../src/panels/health/nodeStatus'
import { setNodes } from '../../src/data/nodeNames'
import { bodyRows, installDom, layoutHeaders, mount } from './dom'

const NOW = 1_800_000_000
const NEW = 'c'.repeat(40), OLD = 'b'.repeat(40)

function node(id: string, commit: string | null, poll: Partial<NonNullable<NonNullable<StatusRow['record']>['remote_update']>> | null = {},
  commitTime = commit === NEW ? NOW - 600 : NOW - 86400): StatusRow {
  return {
    node_id: id, reported_at: NOW - 20, status: 'reported', origin: 'store',
    record: {
      node_id: id, reported_at: NOW - 20, version: '0.4.0', commit, commit_time: commit ? commitTime : null,
      remote_update: poll === null ? null : { enabled: true, polled_at: NOW - 30, error: null, handled: null, ...poll },
      layout: { version: 13, data_epoch: 'e' }, state: 'current', daemon_started_at: NOW - 3600, history: null,
      readers: [], writer: null, tasks: [],
    },
  }
}

const rows = [
  node('mac', NEW), node('win', OLD, { polled_at: NOW - 900 }), node('linux', OLD, { enabled: false }),
  node('pi', OLD, { error: 'Kusto view update.poll failed' }), node('box', null, null),
]

const updates: FleetUpdates = {
  can_request: true, error: null,
  requests: [
    { request_id: 'r2', target_commit: NEW, branch: 'main', requested_by: 'mac', requested_at: NOW - 300, targets: [],
      results: [
        { node_id: 'mac', status: 'updated', commit_before: OLD, commit_after: NEW, message: 'bbbbbbbbb → ccccccccc, 2 commits', ts: NOW - 200 },
        { node_id: 'win', status: 'updating', commit_before: OLD, commit_after: '', message: 'aictl update --to ccccccccc started', ts: NOW - 250 },
        { node_id: 'linux', status: 'refused', commit_before: OLD, commit_after: '', message: 'remote update is off on this node', ts: NOW - 280 },
        { node_id: 'pi', status: 'failed', commit_before: OLD, commit_after: OLD, message: 'the daemon did not come up; went back to bbbbbbbbb', ts: NOW - 100 },
      ] },
    { request_id: 'r1', target_commit: OLD, branch: 'main', requested_by: 'win', requested_at: NOW - 86400, targets: ['win'],
      results: [{ node_id: 'win', status: 'updated', commit_before: 'a'.repeat(40), commit_after: OLD, message: '', ts: NOW - 86000 }] },
  ],
}

function context() {
  const navigations: unknown[] = []
  const ctx = {
    scope: () => 'fleet', nodeId: () => null, metadata: () => undefined,
    navigate: (patch: unknown) => navigations.push(patch),
  } as unknown as PanelContext
  return { ctx, navigations }
}

const cell = (row: Element, col: string) => {
  const td = row.querySelector(`td[data-col="${col}"]`)
  // A drawn cell keeps its text for assistive technology beside the drawing: read the drawing.
  return (td?.querySelector('[data-tone]') ?? td)?.textContent ?? ''
}

beforeEach(() => {
  installDom(); layoutHeaders()
  const proto = HTMLDialogElement.prototype as unknown as Record<string, unknown>
  proto.showModal = function (this: HTMLDialogElement) { this.setAttribute('open', '') }
  proto.close = function (this: HTMLDialogElement) { this.removeAttribute('open'); this.dispatchEvent(new Event('close')) }
  setNodes('mac', rows.map(r => r.node_id)); flush()
})
afterEach(() => { vi.unstubAllGlobals(); setNodes(null, []); flush() })

describe('fleet updates in the Nodes view', () => {
  it('shows each node its commit, whether it is behind, its update poll and its state of the latest request', () => {
    const { ctx } = context()
    const { host, dispose } = mount(() => <NodeStatusTable ctx={ctx} rows={rows} now={() => NOW} updates={updates} />)
    const byNode = Object.fromEntries(bodyRows(host).map(row => [cell(row, 'node_id').replace(/^\[\d+\] /, ''), row]))
    expect(cell(byNode.mac, 'commit')).toBe('ccccccccc')
    expect(cell(byNode.win, 'commit')).toBe('bbbbbbbbb, behind ccccccccc')
    expect(cell(byNode.box, 'commit')).toContain('No commit reported')
    expect(cell(byNode.mac, 'update_poll')).toBe('Read 30 s ago')
    expect(cell(byNode.win, 'update_poll')).toBe('Stale: last read 15 min ago')
    expect(cell(byNode.linux, 'update_poll')).toBe('Opted out')
    expect(cell(byNode.pi, 'update_poll')).toBe('Failing: Kusto view update.poll failed')
    expect(cell(byNode.box, 'update_poll')).toBe('No update poll (an older aictl)')
    expect(['mac', 'win', 'linux', 'pi', 'box'].map(id => cell(byNode[id], 'update')))
      .toEqual(['updated', 'updating', 'refused', 'failed', 'waiting'])
    expect(host.querySelector('[data-update-nodes]')).not.toBeNull()
    dispose()
  })

  it('takes the newest commit any node runs when nothing was requested', () => {
    expect(latestTarget(rows)).toMatchObject({ commit: NEW, source: 'nodes' })
    expect(latestTarget(rows, updates)).toMatchObject({ commit: NEW, source: 'request' })
    expect(commitState(node('dev', 'd'.repeat(40), {}, NOW), latestTarget(rows, updates))).toMatchObject({ behind: false })
    expect(pollState(node('x', NEW, { polled_at: null }), NOW).label).toBe('Not polled yet')
  })

  it('asks with a confirm that names the commit and the nodes, then requests the chosen ones', async () => {
    const posts: unknown[] = []
    vi.stubGlobal('fetch', vi.fn(async (_path: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body))
      posts.push(body)
      return new Response(JSON.stringify(body.dry_run
        ? { target_commit: NEW, branch: 'main', subject: 'Fix the poll', commit_time: NOW - 600, nodes: [], requested_by: 'mac' }
        : { request_id: 'r3', target_commit: NEW }))
    }))
    const refresh = vi.fn(), notices: string[] = []
    const { ctx } = context()
    const { host, dispose } = mount(() => <UpdateButton ctx={ctx} rows={rows} refresh={refresh} notice={text => notices.push(text)} />)
    host.querySelector<HTMLButtonElement>('[data-update-nodes]')!.click()
    await vi.waitFor(() => expect(host.querySelector('[data-update-commit]')).not.toBeNull())
    flush()
    expect(host.querySelector('[data-update-commit]')!.textContent).toContain('ccccccccc')
    expect(host.querySelector('[data-update-commit]')!.textContent).toContain("head of origin's main")
    const confirm = host.querySelector<HTMLButtonElement>('[data-confirm-update]')!
    expect(confirm.textContent).toBe('Update every node to ccccccccc')
    const linux = host.querySelector<HTMLInputElement>('input[data-node="linux"]')!
    linux.checked = false
    linux.dispatchEvent(new Event('change'))
    flush()
    expect(confirm.textContent).toBe('Update 4 nodes to ccccccccc')
    confirm.click()
    await vi.waitFor(() => expect(refresh).toHaveBeenCalled())
    expect(posts).toEqual([{ dry_run: true }, { commit: NEW, nodes: ['mac', 'win', 'pi', 'box'] }])
    expect(notices).toEqual(['Update to ccccccccc requested (r3).'])
    expect(requestBody({ target_commit: NEW } as never, ['a', 'b'], ['a', 'b'])).toEqual({ commit: NEW, nodes: [] })
    dispose()
  })
})

describe('fleet updates under Health', () => {
  it('shows the latest request, each node state with its message, poll problems, and earlier requests on expand', () => {
    const { ctx, navigations } = context()
    const { host, dispose } = mount(() => <FleetUpdatesView ctx={ctx} rows={rows} updates={updates} now={() => NOW} />)
    const latest = host.querySelector('[data-latest-request]')!.textContent!
    expect(latest).toContain('commit ccccccccc on main, asked on [0] mac')
    expect(latest).toContain('for every node: 1 updated, 1 updating, 1 waiting, 1 refused, 1 failed')
    const table = Object.fromEntries(bodyRows(host).map(row => [cell(row, 'node_id').replace(/^\[\d+\] /, ''), row]))
    expect(cell(table.pi, 'state')).toBe('failed')
    expect(cell(table.pi, 'message')).toBe('the daemon did not come up; went back to bbbbbbbbb')
    expect(cell(table.box, 'state')).toBe('waiting')
    expect(cell(table.mac, 'commits')).toBe('bbbbbbbbb → ccccccccc')
    // A node whose poll fails or stopped is a health problem, named.
    const problems = host.querySelector('[aria-label="Update poll problems"]')!.textContent!
    expect(problems).toContain('Stale: last read 15 min ago')
    expect(problems).toContain('Failing: Kusto view update.poll failed')
    expect(pollProblems(rows, NOW).map(p => p.node_id)).toEqual(['win', 'pi', 'box'])
    // Every node name opens that node.
    table.win.querySelector<HTMLButtonElement>('td[data-col="node_id"] button')!.click()
    expect(navigations).toEqual([{ scope: 'node', node_id: 'win' }])
    const details = host.querySelector('details')!
    expect(details.querySelector('summary')!.textContent).toBe('Earlier requests (1)')
    details.open = true
    details.dispatchEvent(new Event('toggle'))
    flush()
    expect(details.textContent).toContain('bbbbbbbbb')
    expect(details.textContent).toContain('1 updated')
    dispose()
  })
})
