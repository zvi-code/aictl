import { createMemo, Show, untrack } from 'solid-js'
import { fmtNum } from '../../design/format'
import { nodeTitle } from '../../data/nodeNames'
import { READ_ROUTE, subagentId, type Answer } from '../../drawer/investigationModel'
import { fileDetail, path, Resource, Rows } from '../../drawer/shared'
import { shortSessionId } from '../insights/sessionName'
import type { Detail, PanelContext } from '../types'
import { HoverCards, type RowsQuery } from './HoverCard'
import { num, str, type Fields } from './model'
import { Report } from './Report'
import styles from './investigations.module.css'

export const LIST_ROUTE = '/api/board/investigations'
export const ROWS_ROUTE = '/api/board/investigation/rows'

/** What a report opens: a session's turn in Flow, a subagent, a file, a call key, the session's commits. */
export type Opens = {
  /** A turn in Flow, read in its own window: from its prompt to the next prompt, when that is known. */
  turn(ts: number, until?: number): void
  /** The session in Flow from a point in its time: the next quarter hour of its steps. */
  at(ts: number): void
  agent(agent: string): void
  file(path: string): void
  key(tool: string, kind: string, detail: string): void
  commits(): void
}

function List(props: { ctx: PanelContext }) {
  const read = untrack(() => props.ctx.detail<{ investigations: Fields[]; limit: number }>(createMemo(() => path(props.ctx, LIST_ROUTE))))
  return <section class={styles.part}>
    <h2>Investigations</h2>
    <p class={styles.muted}>Each stored report of one session, newest first. A session is investigated from its drawer: Investigation, then Investigate.</p>
    <Resource read={read} what="the investigations">{data =>
      <Rows label="Investigations" rows={data().investigations.map((row): Fields => ({
        ...row, session: shortSessionId(str(row.session_id)), node: nodeTitle(str(row.node_id)),
        coverage: `${fmtNum(num(row.covered_turns) ?? 0)} turns · ${fmtNum(num(row.covered_requests) ?? 0)} requests · ${fmtNum(num(row.covered_tool_calls) ?? 0)} calls`,
      }))} identity={['investigation_id', 'session_id']} empty="No session has been investigated yet." actionColumn="session"
        action={{ label: row => `Open the investigation of session ${str(row.session_id)}`,
          run: row => props.ctx.navigate({ session: str(row.session_id), turn: null }) }}
        columns={['session', 'tool', ['project_path', 'Project', 'path'], 'node', 'status', ['run', 'Run', 'ordinal'], 'coverage',
          ['updated_at', 'Updated', 'timeSec']]} />}
    </Resource>
  </section>
}

export default function Investigations(props: { ctx: PanelContext; search: string }) {
  const ctx = untrack(() => props.ctx)
  const params = createMemo(() => new URLSearchParams(props.search))
  const session = createMemo(() => params().get('session') || undefined)
  const read = ctx.detail<Answer>(createMemo(() => session() ? path(ctx, READ_ROUTE, { session_id: session() }) : undefined))
  const opens = (sid: string): Opens => ({
    turn: (ts, until) => ctx.openAgent(sid, 'flow', { promptAt: ts, ...(until == null ? {} : { window: { since: ts, until } }) }),
    at: ts => ctx.openAgent(sid, 'flow', { window: { since: ts, until: ts + 900 } }),
    agent: agent => ctx.openAgent(subagentId(sid, agent), 'overview'),
    file: file => ctx.openDetail(fileDetail(ctx, file, sid)),
    key: (tool, kind, detail) => ctx.openDetail({ type: 'tool', name: tool, ...(kind ? { group: { kind, detail } } : {}) } as Detail),
    commits: () => ctx.openAgent(sid, 'commits'),
  })
  const rowsPath = (query: RowsQuery, after?: string) => path(ctx, ROWS_ROUTE, {
    session_id: session(), kind: query.kind, since: query.since, until: query.until, agent: query.agent, tool: query.tool,
    detail: query.detail, category: query.category, failed: query.failed ? 1 : undefined, after, limit: 3,
  })
  return <div class={styles.screen}>
    <nav class={styles.crumbs} aria-label="Breadcrumb">
      <a href="?screen=investigations" onClick={event => { event.preventDefault(); ctx.navigate({ session: null, turn: null }) }}>Investigations</a>
      <Show when={session()}>{sid => <><span aria-hidden="true">›</span>
        <button type="button" class={styles.link} title={`Open session ${sid()}`} onClick={() => ctx.openAgent(sid())}>{shortSessionId(sid())}</button>
        <span aria-hidden="true">›</span><span>Turn analysis</span></>}</Show>
    </nav>
    <Show when={session()} fallback={<List ctx={ctx} />}>{sid =>
      <Resource read={read} what="the investigation">{data =>
        <Show when={data().investigation} fallback={<p class={styles.muted}>This session has not been investigated yet: open it, then Investigation, then Investigate.</p>}>{report =>
          <HoverCards rowsPath={rowsPath} openAgent={agent => opens(sid()).agent(agent)}>
            <Report ctx={ctx} session={sid()} report={report()} opens={opens(sid())}
              turn={num(Number(params().get('turn'))) || undefined} select={turn => ctx.navigate({ turn })} />
          </HoverCards>}
        </Show>}
      </Resource>}
    </Show>
  </div>
}
