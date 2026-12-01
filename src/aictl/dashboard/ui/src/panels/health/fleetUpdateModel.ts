import type { FleetUpdates } from '../../data/contract.gen'
import { ago, NA, stamp } from '../../design/format'
import type { StatusRow } from './nodeStatus'

/** Fleet updates (remote_update.py): which commit each node runs, whether it is behind, its update poll, and the
    requests with each node's state. All of it comes with the node status read (/api/board/nodes?view=status). */

export type UpdateRequest = FleetUpdates['requests'][number]
export type UpdateResult = UpdateRequest['results'][number]
export type NodeUpdateState = UpdateResult['status'] | 'waiting'
export type Level = 'ok' | 'busy' | 'warning' | 'muted'

// The node polls every 60 s; three missed polls are a problem (remote_update.POLL_STALE_S).
export const POLL_STALE_S = 210
export const UPDATE_ROUTE = '/api/board/update'

export const short = (sha: string | null | undefined) => sha ? sha.slice(0, 9) : NA

/** The commit a node should run: the newest request's, else the newest commit any node runs. */
export function latestTarget(rows: readonly StatusRow[], updates?: FleetUpdates | null):
  { commit: string; commit_time: number | null; source: 'request' | 'nodes' } | undefined {
  const request = updates?.requests?.[0]
  if (request?.target_commit) {
    const runs = rows.find(row => row.record?.commit === request.target_commit)
    return { commit: request.target_commit, commit_time: runs?.record?.commit_time ?? null, source: 'request' }
  }
  let best: StatusRow | undefined
  for (const row of rows) {
    const time = row.record?.commit_time
    if (row.record?.commit && time != null && (best?.record?.commit_time == null || time > best.record.commit_time)) best = row
  }
  return best ? { commit: best.record!.commit!, commit_time: best.record!.commit_time ?? null, source: 'nodes' } : undefined
}

/** Whether a node runs the target commit: current, behind (an older commit) or unknown (it reports none). */
export function commitState(row: StatusRow, target: ReturnType<typeof latestTarget>): { label: string; level: Level; behind: boolean } {
  const commit = row.record?.commit
  if (!row.record) return { label: NA, level: 'muted', behind: false }
  if (!commit) return { label: 'No commit reported (not a git checkout, or an older aictl)', level: 'muted', behind: false }
  if (!target || commit === target.commit) return { label: short(commit), level: 'ok', behind: false }
  const time = row.record.commit_time
  const newer = time != null && target.commit_time != null && time > target.commit_time
  if (newer) return { label: `${short(commit)}, newer than ${short(target.commit)}`, level: 'ok', behind: false }
  return { label: `${short(commit)}, behind ${short(target.commit)}`, level: 'warning', behind: true }
}

/** The node's update poll: on or opted out, when it last read the store, and a poll that stopped or fails. */
export function pollState(row: StatusRow, now: number): { label: string; level: Level } {
  if (!row.record) return { label: NA, level: 'muted' }
  const poll = row.record.remote_update
  if (!poll) return { label: 'No update poll (an older aictl)', level: 'warning' }
  if (!poll.enabled) return { label: 'Opted out', level: 'muted' }
  if (poll.error) return { label: `Failing: ${poll.error}`, level: 'warning' }
  if (poll.polled_at == null) return { label: 'Not polled yet', level: 'busy' }
  if (now - poll.polled_at > POLL_STALE_S) return { label: `Stale: last read ${ago(poll.polled_at, now)}`, level: 'warning' }
  return { label: `Read ${ago(poll.polled_at, now)}`, level: 'ok' }
}

/** The nodes whose poll is a health problem: it fails, or stopped reading while the node reports. */
export function pollProblems(rows: readonly StatusRow[], now: number): { node_id: string; text: string }[] {
  return rows.filter(row => row.status === 'reported').flatMap(row => {
    const state = pollState(row, now)
    return state.level === 'warning' ? [{ node_id: row.node_id, text: state.label }] : []
  })
}

/** Each node a request targets (every reporting node when it names none) with its state and message. */
export function requestNodes(request: UpdateRequest, rows: readonly StatusRow[]):
  { node_id: string; state: NodeUpdateState; result?: UpdateResult }[] {
  const results = new Map(request.results.map(result => [result.node_id, result]))
  const nodes = request.targets.length ? request.targets
    : [...new Set([...rows.filter(row => row.status !== 'none').map(row => row.node_id), ...results.keys()])].sort()
  return nodes.map(node_id => ({ node_id, state: results.get(node_id)?.status ?? 'waiting', result: results.get(node_id) }))
}

export const STATE_LEVEL: Record<NodeUpdateState, Level> = {
  waiting: 'muted', seen: 'busy', updating: 'busy', updated: 'ok', failed: 'warning', refused: 'warning',
}

/** One line for a request: its counts per state. */
export function requestSummary(request: UpdateRequest, rows: readonly StatusRow[]) {
  const counts = new Map<NodeUpdateState, number>()
  for (const node of requestNodes(request, rows)) counts.set(node.state, (counts.get(node.state) ?? 0) + 1)
  const order: NodeUpdateState[] = ['updated', 'updating', 'seen', 'waiting', 'refused', 'failed']
  return order.filter(state => counts.get(state)).map(state => `${counts.get(state)} ${state}`).join(', ')
}

export const when = (ts: number | null | undefined) => ts == null ? NA : stamp(ts, true)

/** The confirm of an update: what the route says it would request (dry_run). */
export type UpdatePreview = { target_commit: string; branch: string; subject: string; commit_time: number;
  nodes: string[]; requested_by: string }

/** The nodes a confirm offers: every node that reports, with the serving node first. */
export function offeredNodes(rows: readonly StatusRow[]) {
  return rows.filter(row => row.status !== 'none' && row.node_id !== 'legacy').map(row => row.node_id)
}

/** The body of the request: every node when all are chosen (also nodes that start reporting later), else the list. */
export function requestBody(preview: UpdatePreview, chosen: readonly string[], offered: readonly string[]) {
  const all = offered.length > 0 && offered.every(node => chosen.includes(node))
  return { commit: preview.target_commit, nodes: all ? [] : [...chosen] }
}
