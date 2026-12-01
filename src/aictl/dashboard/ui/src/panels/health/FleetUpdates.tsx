import { createMemo, createSignal, For, Show, untrack } from 'solid-js'
import type { FleetUpdates as Updates } from '../../data/contract.gen'
import type { PanelContext, PanelProps } from '../types'
import { json } from '../data'
import { Dialog } from '../../ui/Dialog'
import { PanelState } from '../../ui/PanelState'
import { Table } from '../../ui/Table'
import type { Field } from '../../ui/tableModel'
import { NA } from '../../design/format'
import { nodeNoun, nodeTag, nodeTitle } from '../../data/nodeNames'
import { Detail, HealthBox } from './HealthParts'
import { useHealth } from './healthData'
import type { StatusRow } from './nodeStatus'
import {
  offeredNodes, pollProblems, requestBody, requestNodes, requestSummary, short, STATE_LEVEL, UPDATE_ROUTE, when,
  type NodeUpdateState, type UpdatePreview, type UpdateRequest,
} from './fleetUpdateModel'
import styles from './Health.module.css'

const posted = (value: object): RequestInit => ({
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value),
})

/** A node name that opens that node's scope, as every node name on the board does. */
const toNode = (ctx: PanelContext, id: string) => ({
  label: () => `View ${nodeNoun(id)}`, run: () => ctx.navigate({ scope: 'node', node_id: id }),
})

/** "Update nodes": the confirm names the commit (origin's head, read by the route) and the nodes, then posts the request. */
export function UpdateButton(props: { ctx: PanelContext; rows: readonly StatusRow[]; refresh: () => void;
  notice?: (text: string) => void }) {
  const [open, setOpen] = createSignal(false)
  const [preview, setPreview] = createSignal<UpdatePreview>()
  const [error, setError] = createSignal<string>()
  const [busy, setBusy] = createSignal(false)
  const [chosen, setChosen] = createSignal<string[]>([])
  const offered = createMemo(() => offeredNodes(props.rows))
  const start = async () => {
    setOpen(true); setPreview(undefined); setError(undefined); setChosen(offered())
    try { setPreview(await json<UpdatePreview>(UPDATE_ROUTE, posted({ dry_run: true }))) }
    catch (cause) { setError(cause instanceof Error ? cause.message : String(cause)) }
  }
  const toggle = (node: string, on: boolean) => setChosen(list => on ? [...new Set([...list, node])] : list.filter(n => n !== node))
  const confirm = async () => {
    const value = preview()
    if (!value || !chosen().length) return
    setBusy(true)
    try {
      const answer = await json<{ request_id: string; target_commit: string }>(UPDATE_ROUTE,
        posted(requestBody(value, chosen(), offered())))
      setOpen(false)
      props.notice?.(`Update to ${short(answer.target_commit)} requested (${answer.request_id}).`)
      props.refresh()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally { setBusy(false) }
  }
  const all = () => offered().every(node => chosen().includes(node))
  return <div class={styles.updateBar}>
    <button type="button" class={styles.updateButton} data-update-nodes onClick={() => void start()}>Update nodes</button>
    <Dialog title="Update nodes" open={open()} onClose={() => setOpen(false)} blockClose={busy()}
      actions={<button type="button" class={styles.updateButton} data-confirm-update
        disabled={!preview() || !chosen().length || busy()} onClick={() => void confirm()}>
        {preview() ? `Update ${all() ? 'every node' : `${chosen().length} node${chosen().length === 1 ? '' : 's'}`} to ${short(preview()!.target_commit)}` : 'Update'}
      </button>}>
      <Show when={error()}>{text => <PanelState state="error" inline message={text()} />}</Show>
      <Show when={preview()} fallback={<Show when={!error()}><PanelState state="loading" inline message="Fetching origin…" /></Show>}>{value =>
        <div class={styles.flow}>
          <p data-update-commit>Commit <strong>{short(value().target_commit)}</strong>, the head of origin's {value().branch}
            {' '}({when(value().commit_time)}): {value().subject}</p>
          <fieldset class={styles.choices}>
            <legend>Nodes ({all() ? 'every node, also one that starts reporting later' : `${chosen().length} of ${offered().length}`})</legend>
            <For each={offered()} keyed={node => node}>{node =>
              <label><input type="checkbox" checked={chosen().includes(node())} data-node={node()}
                onChange={event => toggle(node(), event.currentTarget.checked)} /> {nodeTitle(node())}</label>}</For>
          </fieldset>
          <p class={styles.note}>Each node fetches, refuses unless the commit is a fast-forward on the branch it tracks
            and it has no local changes, then updates itself and restarts its daemon with the same arguments.</p>
        </div>}
      </Show>
    </Dialog>
  </div>
}

type NodeRow = ReturnType<typeof requestNodes>[number]

function stateCell(state: NodeUpdateState) {
  return <span class={styles.toned} data-tone={STATE_LEVEL[state]}>{state}</span>
}

function nodeFields(ctx: PanelContext): Field<NodeRow>[] {
  return [
    { id: 'node_id', label: 'Node', read: row => nodeTitle(row.node_id), action: { label: row => toNode(ctx, row.node_id).label(), run: row => toNode(ctx, row.node_id).run() } },
    { id: 'state', label: 'State', read: row => row.state, render: row => stateCell(row.state) },
    { id: 'message', label: 'Message', read: row => row.result?.message || (row.state === 'waiting' ? 'not seen yet' : 'none') },
    { id: 'commits', label: 'Commit before → after', read: row => row.result
      ? `${short(row.result.commit_before)} → ${row.result.commit_after ? short(row.result.commit_after) : NA}` : undefined,
      hint: row => row.result ? `${row.result.commit_before || NA} → ${row.result.commit_after || NA}` : undefined },
    { id: 'ts', label: 'At', read: row => row.result?.ts == null ? undefined : when(row.result.ts) },
  ]
}

function historyFields(ctx: PanelContext, rows: () => readonly StatusRow[]): Field<UpdateRequest>[] {
  return [
    { id: 'requested_at', label: 'Requested', read: r => when(r.requested_at) },
    { id: 'target_commit', label: 'Commit', read: r => short(r.target_commit), hint: r => r.target_commit },
    { id: 'requested_by', label: 'Asked on', read: r => nodeTitle(r.requested_by),
      action: { label: r => toNode(ctx, r.requested_by).label(), run: r => toNode(ctx, r.requested_by).run() } },
    { id: 'targets', label: 'Nodes', read: r => r.targets.length ? r.targets.map(nodeTag).join(', ') : 'every node' },
    { id: 'states', label: 'States', read: r => requestSummary(r, rows()) || 'none yet' },
  ]
}

/** The latest request: its commit, who asked, when, which nodes, and each node's state; older requests on expand. */
export function FleetUpdatesView(props: { ctx: PanelContext; rows: readonly StatusRow[]; updates: Updates; now: () => number }) {
  const latest = () => props.updates.requests[0]
  const problems = createMemo(() => pollProblems(props.rows, props.now()))
  return <div class={styles.flow}>
    <Show when={props.updates.error}>{text => <PanelState state="error" inline message={`Could not read update requests: ${text()}`} />}</Show>
    <Show when={problems().length}>
      <ul class={styles.reasons} aria-label="Update poll problems">
        <For each={problems()} keyed={p => p.node_id}>{p =>
          <li><span data-level="warning">Update poll</span>{' '}
            <button type="button" class={styles.restore} onClick={() => toNode(props.ctx, p().node_id).run()}
              aria-label={`${nodeTitle(p().node_id)}, ${toNode(props.ctx, p().node_id).label()}`}>{nodeTitle(p().node_id)}</button>
            {' '}{p().text}</li>}</For>
      </ul>
    </Show>
    <Show when={latest()} fallback={<PanelState state="empty" inline message="No fleet update was requested." />}>{request => <>
      <p data-latest-request>Latest request: commit <strong title={request().target_commit}>{short(request().target_commit)}</strong>
        {request().branch ? ` on ${request().branch}` : ''}, asked on{' '}
        <button type="button" class={styles.restore} onClick={() => toNode(props.ctx, request().requested_by).run()}>
          {nodeTitle(request().requested_by)}</button>{' '}
        {when(request().requested_at)}, for {request().targets.length ? request().targets.map(nodeTag).join(', ') : 'every node'}:
        {' '}{requestSummary(request(), props.rows) || 'no node reported yet'}.</p>
      <div class={styles.grid}>
        <Table label="Update request by node" tableId="fleet-update-nodes" fields={nodeFields(props.ctx)}
          rows={requestNodes(request(), props.rows)} rowId={row => row.node_id} />
      </div>
    </>}</Show>
    <Show when={props.updates.requests.length > 1}>
      <Detail label={`Earlier requests (${props.updates.requests.length - 1})`}>
        <Table label="Earlier update requests" tableId="fleet-update-history" fields={historyFields(props.ctx, () => props.rows)}
          rows={props.updates.requests.slice(1)} rowId={r => r.request_id} />
      </Detail>
    </Show>
  </div>
}

export default function FleetUpdates(props: PanelProps) {
  const ctx = untrack(() => props.ctx)
  const health = useHealth()
  const status = () => health.nodeStatus()
  return <HealthBox def={props.def}>
    <Show when={ctx.scope() === 'fleet'} fallback={<PanelState state="unavailable" inline message="Fleet updates show in All nodes." />}>
      <Show when={status().updates} fallback={<PanelState state={status().loading ? 'loading' : 'unavailable'} inline
        message={status().loading ? undefined : 'This node reads no shared store, so it sees no fleet update.'} />}>{updates =>
        <div class={styles.flow}>
          <Show when={updates().can_request}>
            <UpdateButton ctx={ctx} rows={status().rows ?? []} refresh={health.refreshStatus} />
          </Show>
          <FleetUpdatesView ctx={ctx} rows={status().rows ?? []} updates={updates()} now={health.now} />
        </div>}
      </Show>
    </Show>
  </HealthBox>
}
