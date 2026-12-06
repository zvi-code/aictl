import { createEffect, createMemo, createSignal, For, lazy, Loading, onCleanup, Show, untrack, type Component } from 'solid-js'
import type { BoardAgentRow, DetailAgent, TopicConfigurationLoaded, TopicRuntimeAgent } from '../data/contract.gen'
import { isLive, stamp } from '../design/format'
import { statusText } from '../data/runtimeAgents'
import { nodeName, nodeTitle } from '../data/nodeNames'
import type { DrawerEntry, DrawerProps } from '../shell/drawerTypes'
import { Drawer } from '../ui/Drawer'
import { Icon, type Glyph } from '../ui/Icon'
import { Tooltip } from '../ui/Tooltip'
import { PanelState } from '../ui/PanelState'
import { agentView, watchedDetail } from './liveAgent'
import { ModelLink, NodeLink, ProjectLink, ToolLink } from './NameLink'
import { promptPreview } from './promptText'
import { SessionTabs } from './SessionTabs'
import { DrawerLineageNavigation } from '../panels/v2/V2Visuals'
import { qualifySessionId } from '../data/v2'
import { sessionSpan, spanLabel } from './sessionSpan'
import { path, NA, recordNode, sessionEnded, sessionOfEntry, SessionReading, type AgentEntry, type TabProps } from './shared'
import styles from './drawer.module.css'
import { sessionParts, shortSessionId } from '../panels/insights/sessionName'
import { listCounts } from './tabCounts'
import { captureAnswers } from '../offline/capture'
import { dismissSave } from '../offline/exporter'
import { notIncluded, OTHER_WINDOW, tabIncluded } from '../offline/layers'
import { offlineCopy } from '../offline/mode'
import offlineStyles from '../offline/offline.module.css'
import { SaveOffline, SaveOfflineDialog } from '../offline/SaveOffline'

const OtherDetail = lazy(() => import('./OtherDetail'))
const items = [
  ['flow', 'Flow', lazy(() => import('./tabs/Flow'))],
  ['process', 'Plan & Todos', lazy(() => import('./tabs/Process'))],
  ['thinking', 'Thinking', lazy(() => import('./tabs/Thinking'))],
  ['context', 'Context', lazy(() => import('./tabs/Context'))],
  ['overview', 'Overview', lazy(() => import('./tabs/Overview'))],
  ['instructions', 'Instructions', lazy(() => import('./tabs/Instructions'))],
  ['transcript', 'Transcript', lazy(() => import('./tabs/Transcript'))],
  ['timeline', 'Timeline', lazy(() => import('./tabs/Timeline'))],
  ['turns', 'Turns', lazy(() => import('./tabs/Turns'))],
  ['tools', 'Tool calls', lazy(() => import('./tabs/Tools'))],
  ['errors', 'Failures and loops', lazy(() => import('./tabs/Errors'))],
  ['convergence', 'Convergence', lazy(() => import('./tabs/Convergence'))],
  ['investigation', 'Investigation', lazy(() => import('./tabs/Investigation'))],
  ['changes', 'Changes', lazy(() => import('./tabs/Changes'))],
  ['artifacts', 'Artifacts', lazy(() => import('./tabs/Artifacts'))],
  ['commits', 'Commits', lazy(() => import('./tabs/Commits'))],
  ['events', 'Events', lazy(() => import('./tabs/Events'))],
  ['team', 'Team', lazy(() => import('./tabs/Team'))],
  ['procs', 'Processes', lazy(() => import('./tabs/Processes'))],
  ['integrations', 'Integrations', lazy(() => import('./tabs/Integrations'))],
  ['evidence', 'Source steps', lazy(() => import('./tabs/Evidence'))],
  ['v2', 'v2 Forensics', lazy(() => import('./tabs/V2Forensics'))],
  ['otel', 'OTel', lazy(() => import('./tabs/Otel'))],
  ['native', 'Native output', lazy(() => import('./tabs/NativeOutput'))],
  ['kql', 'KQL', lazy(() => import('./tabs/Kql'))],
] as const satisfies readonly (readonly [string, string, Component<TabProps>])[]
type TabId = typeof items[number][0]

const glyphs: Record<TabId, Glyph> = {
  flow: 'flow', process: 'check', thinking: 'spark', context: 'context', overview: 'detail', instructions: 'book', transcript: 'prompts', timeline: 'clock',
  turns: 'table', tools: 'tools', errors: 'warn', convergence: 'refresh', investigation: 'search', changes: 'changes', artifacts: 'file', commits: 'commit',
  events: 'events', team: 'agents', procs: 'resources', integrations: 'sources', evidence: 'check', v2: 'search', otel: 'effect',
  native: 'terminal', kql: 'command',
}

const pending = () => <PanelState state="loading" />

/** The part of the agent detail each tab shows (session_details.DETAIL_PARTS): a tab reads its own part when it opens,
 * and waits for no other tab's reads. A tab with routes of its own reads none; the header reads its own part. */
export const DETAIL_PART: Partial<Record<TabId, string>> = {
  context: 'context', overview: 'overview', instructions: 'record', turns: 'turns', tools: 'tools', errors: 'errors',
  changes: 'changes', artifacts: 'record', commits: 'record', team: 'team', procs: 'processes', integrations: 'integrations',
  otel: 'otel', kql: 'scope',
}

/** The tabs whose first read is a route of their own: the header waits for its first answer (TabProps.onAnswer). */
export const OWN_ROUTE: ReadonlySet<TabId> = new Set<TabId>(['flow', 'timeline', 'transcript'])

/** The tabs that show a count: their badge keeps its room from the start, so the bar does not wrap again when it arrives. */
export const COUNTED: ReadonlySet<TabId> = new Set<TabId>(['context', 'instructions', 'turns', 'tools', 'errors', 'changes', 'artifacts', 'commits'])

/** Why a tab cannot show anything in this scope: it is shown disabled, with this as its hover. */
export function tabUnavailable(id: TabId, scope: 'local' | 'node' | 'fleet') {
  return id === 'native' && scope !== 'local'
    ? 'Native output is the live tail of a session this node runs: it is not recorded, so it is read only in This node scope.' : undefined
}

function detailCounts(data: DetailAgent): Partial<Record<TabId, number>> {
  const loaded = new Set(data.context_files?.loaded?.map(row => row.path).filter(path => typeof path === 'string' && path))
  // The lists stop at 200 rows: their tabs count the session's totals (tabCounts.ts).
  const lists = listCounts(data)
  return {
    context: data.checkpoints?.length,
    instructions: loaded.size || undefined,
    turns: lists.turns,
    tools: data.tool_calls?.length,
    errors: lists.errors,
    changes: lists.changes,
    artifacts: data.artifacts_total,
    commits: data.commits?.length,
  }
}

export function evidenceSessionId(agent?: BoardAgentRow, runtime?: TopicRuntimeAgent) {
  if (agent?.native_session_id || runtime?.native_session_id) return agent?.native_session_id || runtime?.native_session_id || undefined
  if (agent?.placeholder || !agent || runtime?.native_session_id === null) return undefined
  return agent.session_id || agent.parent_id || agent.native_id || agent.id
}

function AgentDrawer(props: { shell: DrawerProps; entry: AgentEntry }) {
  const ctx = untrack(() => props.shell.ctx)
  // The window records what it reads from the start: Save offline makes the copy from these answers and reads only
  // what is missing, without opening the window again.
  onCleanup(captureAnswers())
  const tab = () => (props.entry.tab ?? 'flow') as TabId
  // All nodes holds none of the processes part's fields (process, resources): the Processes tab says they are on the node.
  const part = () => tab() === 'procs' && ctx.scope() === 'fleet' ? undefined : DETAIL_PART[tab()]
  const endpoint = createMemo(() => part() ? path(ctx, '/api/board/agent', { id: props.entry.id, part: part() }) : undefined)
  // A session that has ended is read once: a tab opened again shows what it showed (Refresh reads again).
  // The status is remembered: while a tab switch moves the detail from one read to the other, the session is
  // not known for a moment, and that moment is when the next read asks whether it has ended.
  const [ended, rememberEnded] = createSignal(false)
  const detail = watchedDetail(ctx, 'detail', createMemo(() => props.entry.id),
    createMemo(() => agentView(props.entry.tab) === 'detail' ? endpoint() : undefined),
    createMemo(() => agentView(props.entry.tab) === 'detail' && !!part()), createMemo(() => ended()))
  // What the reader looks at is read first: the open tab's read (its part, or its own route's first answer), then the
  // header, then the numbers on the tabs. Queries that run at once slow each other on the store; until the header
  // arrives it shows the agent's row on the board.
  const [stage, setStage] = createSignal(0)
  const [answered, setAnswered] = createSignal(false)
  const settledRead = (read: { status: string } | undefined) => !!read && read.status !== 'loading'
  createEffect(() => part() ? settledRead(detail()) : OWN_ROUTE.has(tab()) ? answered() : true,
    ready => { if (ready && stage() < 1) setStage(1) })
  const header = ctx.detail<DetailAgent>(createMemo(() => stage() >= 1
    ? path(ctx, '/api/board/agent', { id: props.entry.id, part: 'header' }) : undefined), undefined, { settled: () => ended() })
  createEffect(() => settledRead(header()), ready => { if (ready && stage() < 2) setStage(2) })
  // A page opened at this drawer held the board's sections back: they read once the drawer has its first answers.
  createEffect(() => stage() >= 2, ready => { if (ready) ctx.releaseBoard?.() })
  onCleanup(() => ctx.releaseBoard?.())
  const agent = createMemo(() => header()?.data?.agent ?? detail()?.data?.agent ?? ctx.board('agents')?.find(row => row.id === props.entry.id))
  // Until the first answer about the session arrives, the header says it is being read: nothing is known to be missing yet.
  const reading = () => !agent() && ((header() ?? detail())?.status === 'loading' || stage() < 2)
  // The numbers on the tabs, read beside the tab: a part read later gives the same numbers for its own tab.
  const tabCounts = ctx.detail<{ counts: ReturnType<typeof detailCounts> }>(createMemo(() => stage() >= 2
    ? path(ctx, '/api/board/agent', { id: props.entry.id, part: 'counts' }) : undefined), undefined, { settled: () => ended() })
  const [counts, rememberCounts] = createSignal<ReturnType<typeof detailCounts>>({})
  createEffect(() => tabCounts()?.data?.counts, known => {
    if (!known) return
    // The counts part leaves the loop out of Failures: the header has it.
    rememberCounts(before => ({ ...known, ...before, errors: before.errors ?? (known.errors ?? 0) + Number(!!header()?.data?.loop) }))
  })
  // Each part read adds the counts it knows; the drawer keeps them while other tabs open.
  createEffect(() => detail()?.data, data => {
    if (!data) return
    const known = Object.entries(detailCounts(data)).filter(([, n]) => n !== undefined)
    if (known.length) rememberCounts(before => ({ ...before, ...Object.fromEntries(known) }))
  })
  const storedId = () => agent()?.native_id ?? props.entry.id
  const runtime = createMemo(() => {
    if (ctx.scope() !== 'local' || agent()?.parent_id) return
    for (const entity of ctx.client.store.topic('runtime.agent')?.values() ?? []) {
      const current = entity.data as TopicRuntimeAgent
      if (current.id === storedId() || current.native_session_id === storedId()) return current
    }
  })
  createEffect(() => agent() ? sessionEnded({ agent, runtime }) : undefined, value => { if (value !== undefined) rememberEnded(value) })
  // Outside This node the drawer's id is already the node and session pair the session routes take: those tabs read at
  // once, without waiting for the session's row.
  const session = () => (ctx.scope() !== 'local' ? sessionOfEntry(props.entry.id) : undefined) ?? evidenceSessionId(agent(), runtime())
  // Lineage links carry a node even when opened from This node. Keep that identity for v2 reads.
  const forensicSession = () => sessionOfEntry(props.entry.id) ?? session() ?? (!reading() ? props.entry.id : undefined)
  const loaded = createMemo(() => {
    if (ctx.scope() !== 'local') return
    const id = session() ?? runtime()?.session_id
    if (!id) return
    for (const entity of ctx.client.store.topic('configuration.loaded')?.values() ?? []) {
      const actual = entity.data as TopicConfigurationLoaded
      if (actual.native_session_id === id || actual.session_id === id) return actual
    }
  })
  const status = () => ctx.stopped(props.entry.id) ? 'stopped' : runtime()?.status ?? agent()?.status
  const evidence = () => ctx.stopped(props.entry.id) ? undefined : runtime()?.status_evidence ?? agent()?.status_evidence
  // The span is the session's own first and last recorded activity: the runtime process starts again at every resume.
  const span = createMemo(() => sessionSpan(agent()))
  // The node of the session: its row's, else the node its id names (a fleet row may not carry it).
  const node = () => agent()?.node_id || recordNode(props.entry.id)
  // A title made from a channel-driven prompt reads its words, on one line, never the harness markup around them.
  const titleOf = (value: string | null | undefined) => promptPreview(value).split('\n')[0]
  const name = () => agent()?.parent_id ? `${agent()?.role || titleOf(agent()?.title)} (subagent)`
    : titleOf(agent()?.title) || titleOf(runtime()?.title) || untitled(props.entry.id)
  const options = items.map(([id, label, Tab]) => ({
    id, label, glyph: glyphs[id], counted: COUNTED.has(id),
    unavailable: () => tabUnavailable(id, ctx.scope()),
    count: () => (id === 'tools' ? agent()?.tool_calls : undefined) ?? counts()[id],
    // An offline copy holds the tabs of the layers chosen when it was saved; another tab says which layer it needs. It
    // holds one session's window: a subagent or another session opened from it says why it is not there.
    content: () => offlineCopy() && offlineCopy()!.session !== props.entry.id
      ? <p class={offlineStyles.excluded} data-not-included>{OTHER_WINDOW}</p>
      : !tabIncluded(id, offlineCopy()?.layers) ? <p class={offlineStyles.excluded} data-not-included>{notIncluded(id)}</p>
      : <Loading fallback={pending()}>
      <div class={styles.body}><SessionReading value={reading}>
        <Tab shell={props.shell} entry={props.entry} detail={detail} agent={agent} runtime={runtime}
          session={id === 'v2' || id === 'thinking' || id === 'process' ? forensicSession : session} ended={ended} counts={counts}
          onAnswer={() => setAnswered(true)} />
      </SessionReading></div>
    </Loading>,
  }))
  return <Drawer id="drawer" open title={name()} onClose={props.shell.close} onEscape={props.shell.back} resizable
    actions={<>
      <Show when={props.shell.stack.length > 1}><button type="button" class={styles.button} onClick={props.shell.back}>
        <Icon glyph="back" />Back</button></Show>
      <Show when={ctx.scope() === 'local' && !agent()?.parent_id && (isLive(status()) || runtime()?.running) && status() !== 'stopped'}>
        <button type="button" class={styles.danger}
          onClick={() => ctx.stopAgent({ id: props.entry.id, title: name(), pids: runtime()?.pids ?? agent()?.pids })}>
          <Icon glyph="stop" />Stop</button>
      </Show>
      <SaveOffline class={styles.iconButton} target={() => ({
        session: props.entry.id, title: name(), node: node() ?? null, scope: ctx.scope(), startedAt: ctx.startedAt,
        tabs: items.filter(([id]) => !tabUnavailable(id, ctx.scope())).map(([id, label]) => ({ id, label })),
        tab: tab(), ctx, sessionId: session(), tool: agent()?.tool || runtime()?.tool || undefined,
        counts: { tools: agent()?.tool_calls ?? counts().tools, errors: counts().errors ?? agent()?.failures, turns: counts().turns,
          changes: counts().changes, prompts: agent()?.msgs?.user, replies: agent()?.msgs?.assistant, checkpoints: counts().context },
      })} />
      <Tooltip class={styles.iconButton} label={`Copy session ID ${props.entry.id}`} text="Copy session ID"
        onClick={() => ctx.copy(session() ?? props.entry.id)}><Icon glyph="copy" /></Tooltip>
    </>}
    metadata={<div class={styles.meta}>
      <span class={styles.statusWord} data-status={status()} data-reading={reading() ? 'true' : undefined} title={evidence() ?? undefined}>{reading() ? 'Reading the session…'
        : runtime()?.running && status() === 'unknown' ? 'Running · native activity unknown'
          : statusText(status(), runtime() ? undefined : agent()?.end_reason) ?? NA}</span>
      <Show when={evidence()}>{words => <span class={styles.statusEvidence} title="Why the status is what it is">{words()}</span>}</Show>
      <Show when={!reading()}>
        <span title="From the first to the last activity the session recorded">
          {span().start != null ? stamp(span().start, true) : 'start not recorded'} → {span().end != null ? stamp(span().end, true) : 'end not recorded'} · {spanLabel(span())}
        </span>
      </Show>
      <Show when={agent()?.parent_id}>{parent =>
        <button type="button" class={styles.nameLink} data-parent-session title="Open the session that started this subagent"
          onClick={() => props.shell.open({ type: 'agent', id: parent(), tab: 'flow' })}>Parent session</button>}</Show>
      <Show when={agent()?.tool || runtime()?.tool}>{tool =>
        <span><ToolLink tool={tool()} label={ctx.board('tool_labels')?.[tool()] ?? tool()} /></span>}</Show>
      <Show when={agent()?.project || runtime()?.project}>{project => <span><ProjectLink project={project()} /></span>}</Show>
      <Show when={agent()?.models?.length}><span data-models><For each={agent()?.models}>{(model, index) =>
        <>{index() ? ', ' : ''}<ModelLink model={model} /></>}</For></span></Show>
      <Show when={node()}>{id => <span><NodeLink node={nodeName(id())} title={`Node ${nodeTitle(id())}`} label="Node: " /></span>}</Show>
    </div>}>
    <Show when={loaded()}>{evidence =>
      <details class={styles.section}>
        <summary>Effective runtime settings · {evidence().evidence.length} {evidence().evidence.length === 1 ? 'observation' : 'observations'}</summary>
        <Show when={evidence().effective_known} fallback={<p>{NA}</p>}>
          <dl><For each={evidence().evidence}>{item => <>
            <dt>{item.key} · {item.source}</dt>
            <dd>{JSON.stringify(item.value)} · {stamp(item.observed_at, true)}</dd>
          </>}</For></dl>
        </Show>
        <Show when={evidence().unknown.length}><p>Not observed: {evidence().unknown.join(', ')}</p></Show>
      </details>}
    </Show>
    <DrawerLineageNavigation value={(sid, nodeId, tab) => props.shell.open({ type: 'agent', id: qualifySessionId(sid, nodeId), tab })}>
      <SessionTabs items={options} value={options.some(item => item.id === props.entry.tab && !item.unavailable()) ? props.entry.tab : 'flow'}
        onChange={props.shell.changeTab} />
    </DrawerLineageNavigation>
  </Drawer>
}

type Candidate = { node_id: string; id: string }

/**
 * A drawer link that names a session by its bare id outside This node (a link copied from This node, an id typed into
 * the address): the node that holds it opens in its place; when several nodes hold the id, the reader chooses one.
 * Never a raw "node-qualified identity" error with a Retry that can only fail again.
 */
function ResolveSession(props: { shell: DrawerProps; entry: AgentEntry }) {
  const ctx = untrack(() => props.shell.ctx)
  const read = ctx.detail<{ id: string; candidates: Candidate[] }>(createMemo(() => path(ctx, '/api/board/agent/resolve', { id: props.entry.id })))
  const show = (candidate: Candidate) => {
    const next = { ...props.entry, id: candidate.id }
    if (props.shell.replace) props.shell.replace(next)
    else props.shell.open(next, true)
  }
  createEffect(() => read()?.data?.candidates, list => { if (list?.length === 1) show(list[0]) })
  const where = () => ctx.scope() === 'node' ? 'on this node' : 'on any node'
  return <Drawer id="drawer" open title={`Session ${shortSessionId(props.entry.id)}`} onClose={props.shell.close} onEscape={props.shell.back} resizable>
    <div class={styles.body} data-resolve-session>
      <Show when={read()?.data} fallback={<Show when={read()?.status === 'error'} fallback={<PanelState state="loading" message="Finding the node of this session…" />}>
        <PanelState state="error" message={`Could not find the node of session ${props.entry.id}: ${String(read()?.error ?? '').replace(/^Error: /, '')}`} onRetry={read.retry} />
      </Show>}>{data => <Show when={data().candidates.length !== 1}>
        <Show when={data().candidates.length} fallback={<PanelState state="empty"
          message={`No session or agent ${props.entry.id} is recorded ${where()}. The link names a session without its node, and no node holds it.`} />}>
          <section class={styles.section}>
            <h3>Session {props.entry.id} is recorded on {data().candidates.length} nodes</h3>
            <p class={styles.muted}>The link names the session without its node. Choose the node to open it on:</p>
            <ul class={styles.stack}><For each={data().candidates}>{candidate =>
              <li><button type="button" class={styles.button} data-candidate={candidate.node_id} title={`Node ${nodeTitle(candidate.node_id)}`}
                onClick={() => show(candidate)}>{nodeName(candidate.node_id)}</button></li>}</For></ul>
          </section>
        </Show>
      </Show>}</Show>
    </div>
  </Drawer>
}

// A copy being saved offline never opens the session window again: the window keeps what it shows (offline/capture.ts).
export const identity = (entry: DrawerEntry | undefined, scope: string, node: string | null) => entry == null ? undefined
  : entry.type === 'agent' ? JSON.stringify([scope, node, entry.type, entry.id])
    : JSON.stringify([scope, node, entry.type, entry.path, entry.name, entry.key, entry.ts, entry.session_id, entry.record, entry.line])

/** The heading of a session with no stored title (or not read yet): its short id and its node's name, never the raw id
 * pair or the node's list number. */
export function untitled(id: string) {
  const { node } = sessionParts(id)
  return `Session ${shortSessionId(id)}${node ? ` on ${nodeName(node)}` : ''}`
}

export default function DrawerView(shell: DrawerProps) {
  const current = () => shell.stack.at(-1)
  // Outside This node a session is named with its node; a bare id is resolved to its node first.
  const bare = () => current()?.type === 'agent' && shell.ctx.scope() !== 'local' && !recordNode((current() as AgentEntry).id)
  // A copy being saved stops when the session window closes, and writes what it read (exporter.ts dismissSave).
  onCleanup(dismissSave)
  return <><SaveOfflineDialog /><Show keyed when={identity(current(), shell.ctx.scope(), shell.ctx.nodeId())}>
    {(key: string) => <Show when={key && current()?.type === 'agent'} fallback={<Loading fallback={pending()}>
      <OtherDetail shell={shell} entry={current() as Exclude<DrawerEntry, AgentEntry>} />
    </Loading>}>
      <Show when={!bare()} fallback={<ResolveSession shell={shell} entry={current() as AgentEntry} />}>
        <AgentDrawer shell={shell} entry={current() as AgentEntry} />
      </Show>
    </Show>}
  </Show></>
}
