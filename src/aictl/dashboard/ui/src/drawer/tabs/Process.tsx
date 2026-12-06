import { createEffect, createMemo, createSignal, For, Show } from 'solid-js'
import {
  fetchV2, fmtCredits, parseDrawerSessionIdentity, V2ReadError,
  type V2ProcessMilestone, type V2SessionProcess, type V2TodoItem,
} from '../../data/v2'
import { fmtBytes, fmtNum, fmtPct, stampSec } from '../../design/format'
import { offlineCopy } from '../../offline/mode'
import { V2SegmentedBar, V2StateBanner } from '../../panels/v2/V2Visuals'
import { InfoBadge } from '../../ui/InfoCard'
import { Markdown } from '../../ui/Markdown'
import { Stat } from '../../ui/Stat'
import {
  DAG_AUTO_FOCUS_LIMIT, filterTodoItems, formatTodoTiming, layoutTodoDag,
  relatedTodoIds, statusMeta,
} from '../processModel'
import { NoSession, openAgent, type TabProps } from '../shared'
import s from './Process.module.css'

const STATUS_FILTERS = [
  ['all', 'All'],
  ['in_progress', 'In progress'],
  ['blocked', 'Blocked'],
  ['pending', 'Pending'],
  ['done', 'Done'],
] as const

const MILESTONE_TONE: Record<string, 'ok' | 'accent' | 'warn' | 'bad' | 'neutral'> = {
  todo: 'accent',
  plan: 'accent',
  task_complete: 'ok',
  mode: 'neutral',
  objective: 'warn',
}

function clipText(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

function TodoDag(props: {
  items: readonly V2TodoItem[]
  deps: readonly [string, string][]
  selected: string | null
  onSelect: (id: string | null) => void
}) {
  const [showAll, setShowAll] = createSignal(false)
  const layout = createMemo(() => layoutTodoDag(props.items, props.deps, showAll()))
  const related = createMemo(() => relatedTodoIds(props.selected, props.deps))

  return <section class={s.card} aria-label="Todo dependency graph">
    <header class={s.head}>
      <div>
        <span class={s.eyebrow}>02 / Dependency graph</span>
        <h3 class={s.title}>Task dependencies ({props.deps.length} edges)</h3>
      </div>
      <div class={s.pills}>
        <Show when={props.selected}>
          <button type="button" class={s.actionBtn} onClick={() => props.onSelect(null)}>Clear selection</button>
        </Show>
        <Show when={props.items.length > DAG_AUTO_FOCUS_LIMIT}>
          <button type="button" class={s.actionBtn} onClick={() => setShowAll(v => !v)}>
            {showAll() ? 'Focus open & neighbors' : `Show all ${props.items.length} tasks`}
          </button>
        </Show>
      </div>
    </header>
    <p class={s.sub}>
      Left-to-right topological order from prerequisites to downstream tasks. Select a task to highlight upstream blockers and downstream dependents.
      <Show when={layout().hiddenNodes > 0}> Showing {layout().nodes.length} of {layout().totalNodes} tasks.</Show>
    </p>
    <div class={s.dagScroll} role="region" aria-label="Dependency graph canvas" tabindex={0}>
      <svg class={s.dagSvg} width={layout().width} height={layout().height} viewBox={`0 0 ${layout().width} ${layout().height}`}
        role="img" aria-label={`Dependency graph of ${layout().nodes.length} tasks and ${layout().edges.length} dependencies`}>
        <defs>
          <marker id="todo-dag-arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto">
            <path d="M1 1.5L7 4L1 6.5" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" />
          </marker>
        </defs>
        <g style={{ color: 'var(--color-border)' }}>
          <For each={layout().edges}>{edge => {
            const hl = () => !!props.selected && related().all.has(edge.from) && related().all.has(edge.to)
            const dim = () => !!props.selected && !hl()
            return <path d={edge.path} class={s.dagEdge} data-highlight={hl() ? 'true' : undefined}
              data-dim={dim() ? 'true' : undefined} marker-end="url(#todo-dag-arrow)" />
          }}</For>
        </g>
        <g>
          <For each={layout().nodes}>{node => {
            const meta = () => statusMeta(node.item.status)
            const selected = () => props.selected === node.item.id
            const dim = () => !!props.selected && !related().all.has(node.item.id)
            return <g class={s.dagNode} transform={`translate(${node.x},${node.y})`}
              role="button" tabindex={0}
              aria-label={`${node.item.title}, status ${meta().label}`}
              aria-pressed={selected() ? 'true' : 'false'}
              data-selected={selected() ? 'true' : undefined}
              data-dim={dim() ? 'true' : undefined}
              onClick={() => props.onSelect(selected() ? null : node.item.id)}
              onKeyDown={e => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault()
                  props.onSelect(selected() ? null : node.item.id)
                }
              }}>
              <rect class={s.dagBox} width={node.w} height={node.h} rx={6} />
              <rect width={4} height={node.h} rx={2} fill={meta().color} />
              <text x={14} y={20} class={s.dagLabel}>{meta().symbol} {clipText(node.item.title, 24)}</text>
              <text x={14} y={36} class={s.dagMeta}>{clipText(node.item.id, 24)} · {meta().label}</text>
            </g>
          }}</For>
        </g>
      </svg>
    </div>
  </section>
}

function ProcessView(props: { tab: TabProps; id: string }) {
  const identity = createMemo(() => parseDrawerSessionIdentity(props.id))
  const node = createMemo(() => identity().nodeId ?? props.tab.agent()?.node_id ?? offlineCopy()?.node)
  const [revision, refresh] = createSignal(0)
  const [state, setState] = createSignal<'loading' | 'ready' | 'error' | 'offline'>('loading')
  const [doc, setDoc] = createSignal<V2SessionProcess | null>(null)
  const [error, setError] = createSignal('')
  const [statusFilter, setStatusFilter] = createSignal('all')
  const [query, setQuery] = createSignal('')
  const [selectedId, setSelectedId] = createSignal<string | null>(null)

  createEffect(() => [identity().sessionId, node(), revision()] as const, ([sessionId, nodeId]) => {
    const controller = new AbortController()
    setState('loading')
    setDoc(null)
    void fetchV2<V2SessionProcess>('/api/v2/session/process', { session_id: sessionId, node: nodeId }, controller.signal)
      .then(res => {
        if (controller.signal.aborted) return
        setDoc(res.rows[0] ?? null)
        setState('ready')
      })
      .catch((e: unknown) => {
        if (controller.signal.aborted) return
        setError(e instanceof Error ? e.message : String(e))
        setState(e instanceof V2ReadError && e.offline ? 'offline' : 'error')
      })
      .finally(() => { if (!controller.signal.aborted) props.tab.onAnswer?.() })
    return () => controller.abort()
  })

  const todos = () => doc()?.todos ?? null
  const items = () => todos()?.items ?? []
  const deps = () => todos()?.deps ?? []
  const related = createMemo(() => relatedTodoIds(selectedId(), deps()))
  const visibleItems = createMemo(() => filterTodoItems(items(), statusFilter(), query(), selectedId() ? related().all : null))
  const spotlightItems = createMemo(() => items().filter(it => it.status === 'in_progress' || it.status === 'blocked'))
  const hasAnything = createMemo(() => {
    const d = doc()
    if (!d) return false
    return Boolean(
      (d.todos?.total ?? 0) > 0 || d.plan || d.task_completions?.length
      || d.checkpoints?.length || d.objectives?.length || d.milestones?.length,
    )
  })

  const jumpToFlow = (m: V2ProcessMilestone) => {
    if (m.tool_call_id) {
      openAgent(props.tab, props.id, 'flow', { flowRef: { field: 'tool_call_id', id: m.tool_call_id } })
    } else if (m.ts != null) {
      openAgent(props.tab, props.id, 'flow', { window: { since: m.ts - 2, until: m.ts + 2 } })
    } else {
      props.tab.shell.changeTab('flow')
    }
  }

  return <Show when={state() === 'ready'} fallback={
    <V2StateBanner state={state() as 'loading' | 'error' | 'offline'}
      message={state() === 'loading' ? 'Reading todos, plans, and status milestones…'
        : state() === 'offline' ? 'Plan & Todos data was not saved in this offline copy.'
        : `Could not read session process: ${error()}`}
      onRetry={state() === 'error' ? () => refresh(v => v + 1) : undefined} />
  }>
    <Show when={hasAnything()} fallback={
      <V2StateBanner state="empty" message="No todos, plan.md, checkpoints, objectives, or task completion records were stored for this session." />
    }>
      <div class={s.wrap}>
        {/* 01 · Progress Summary */}
        <section class={s.card} aria-label="Process progress summary">
          <header class={s.head}>
            <div>
              <span class={s.eyebrow}>01 / Process &amp; Todos</span>
              <h3 class={s.title}>Execution progress &amp; status</h3>
            </div>
            <div class={s.pills}>
              <Show when={todos()?.source}>{src => <InfoBadge>Source: {src()}</InfoBadge>}</Show>
              <Show when={doc()?.last_mode}>{mode => <InfoBadge>Mode: {mode()}</InfoBadge>}</Show>
              <Show when={doc()?.task_complete}><InfoBadge tone="ok">Task complete</InfoBadge></Show>
              <Show when={doc()?.plan}><InfoBadge tone="accent">plan.md</InfoBadge></Show>
            </div>
          </header>

          <div class={s.stats}>
            <Stat label="Completed" value={todos() ? `${todos()!.completed} / ${todos()!.total}` : undefined}
              detail={todos() && todos()!.total > 0 ? fmtPct(100 * todos()!.completed / todos()!.total) : undefined}
              tone={todos() && todos()!.total > 0 && todos()!.completed >= todos()!.total ? 'positive' : undefined} />
            <Stat label="In progress" value={todos()?.in_progress} />
            <Stat label="Blocked" value={todos()?.blocked} tone={(todos()?.blocked ?? 0) > 0 ? 'warning' : undefined} />
            <Stat label="Pending" value={todos()?.pending} />
            <Stat label="Dependencies" value={deps().length} />
            <Stat label="Status updates" value={doc()?.milestones?.length ?? 0} />
          </div>

          <Show when={todos() && todos()!.total > 0}>
            <V2SegmentedBar height={14} segments={[
              { id: 'done', label: 'Done', value: todos()!.completed, color: 'var(--color-success)' },
              { id: 'in_progress', label: 'In progress', value: todos()!.in_progress, color: 'var(--color-accent)' },
              { id: 'blocked', label: 'Blocked', value: todos()!.blocked, color: 'var(--color-danger)' },
              { id: 'pending', label: 'Pending', value: todos()!.pending, color: 'var(--color-muted)' },
            ]} />
          </Show>

          <Show when={spotlightItems().length > 0}>
            <div class={s.spotlightGrid} role="region" aria-label="Active and blocked tasks">
              <For each={spotlightItems()}>{item => {
                const meta = () => statusMeta(item.status)
                return <article class={s.spotlight} data-tone={meta().tone}>
                  <div class={s.spotlightHead}>
                    <span class={s.spotlightTitle}>{meta().symbol} {item.title}</span>
                    <InfoBadge tone={meta().tone}>{meta().label}</InfoBadge>
                  </div>
                  <Show when={item.description}><p class={s.spotlightDesc}>{item.description}</p></Show>
                  <span class={s.todoId}>{item.id}</span>
                </article>
              }}</For>
            </div>
          </Show>
        </section>

        {/* 02 · Interactive Dependency DAG */}
        <Show when={deps().length > 0}>
          <TodoDag items={items()} deps={deps()} selected={selectedId()} onSelect={setSelectedId} />
        </Show>

        {/* 03 · Filterable Todo Checklist */}
        <Show when={items().length > 0}>
          <section class={s.card} aria-label="Todo checklist">
            <header class={s.head}>
              <div>
                <span class={s.eyebrow}>03 / Todo checklist</span>
                <h3 class={s.title}>Tasks ({visibleItems().length} shown of {items().length})</h3>
              </div>
              <Show when={selectedId()}>
                <button type="button" class={s.actionBtn} onClick={() => setSelectedId(null)}>
                  Showing dependency chain for {selectedId()} · Show all
                </button>
              </Show>
            </header>

            <div class={s.toolbar}>
              <div class={s.filterGroup} role="group" aria-label="Filter tasks by status">
                <For each={STATUS_FILTERS}>{([key, label]) => {
                  const count = () => key === 'all' ? items().length
                    : items().filter(it => (it.status || 'pending').toLowerCase() === key).length
                  return <button type="button" class={s.chipBtn} aria-pressed={statusFilter() === key ? 'true' : 'false'}
                    onClick={() => setStatusFilter(key)}>{label} ({count()})</button>
                }}</For>
              </div>
              <input type="search" class={s.search} aria-label="Filter todos" placeholder="Search title, id, or description…"
                value={query()} onInput={e => setQuery(e.currentTarget.value)} />
            </div>

            <Show when={visibleItems().length > 0} fallback={
              <p class={s.sub}>No tasks match the current filter.</p>
            }>
              <ol class={s.todoList}>
                <For each={visibleItems()}>{item => {
                  const meta = () => statusMeta(item.status)
                  const timing = () => formatTodoTiming(item)
                  return <li class={s.todoItem} data-status={item.status} data-selected={selectedId() === item.id ? 'true' : undefined}>
                    <div class={s.todoRow}>
                      <div class={s.todoLead}>
                        <InfoBadge tone={meta().tone}>{meta().symbol} {meta().label}</InfoBadge>
                        <span class={s.todoTitle}>{item.title}</span>
                        <span class={s.todoId}>{item.id}</span>
                      </div>
                      <div class={s.pills}>
                        <Show when={timing()}>{t => <InfoBadge>{t()}</InfoBadge>}</Show>
                        <Show when={item.updated_at != null}><span class={s.timeCol}>{stampSec(item.updated_at)}</span></Show>
                      </div>
                    </div>
                    <Show when={item.description}><p class={s.todoDesc}>{item.description}</p></Show>
                    <Show when={(item.depends_on?.length ?? 0) > 0 || (item.blocks?.length ?? 0) > 0}>
                      <div class={s.depRow}>
                        <Show when={(item.depends_on?.length ?? 0) > 0}>
                          <span>Depends on:</span>
                          <For each={item.depends_on}>{dep =>
                            <button type="button" class={s.depLink} onClick={() => setSelectedId(dep)}>{dep}</button>
                          }</For>
                        </Show>
                        <Show when={(item.blocks?.length ?? 0) > 0}>
                          <span>Blocks:</span>
                          <For each={item.blocks}>{ds =>
                            <button type="button" class={s.depLink} onClick={() => setSelectedId(ds)}>{ds}</button>
                          }</For>
                        </Show>
                      </div>
                    </Show>
                  </li>
                }}</For>
              </ol>
            </Show>
          </section>
        </Show>

        {/* 04 · Status Update & Milestone Timeline */}
        <Show when={(doc()?.milestones?.length ?? 0) > 0}>
          <section class={s.card} aria-label="Status and milestone timeline">
            <header class={s.head}>
              <div>
                <span class={s.eyebrow}>04 / Status timeline</span>
                <h3 class={s.title}>Todo transitions, plan changes &amp; milestones ({doc()!.milestones.length})</h3>
              </div>
            </header>
            <ol class={s.timeline} tabindex={0} aria-label="Chronological process milestones">
              <For each={doc()!.milestones}>{m => {
                const tone = MILESTONE_TONE[m.kind] ?? 'neutral'
                return <li class={s.milestone}>
                  <span class={s.timeCol}>{m.ts != null ? stampSec(m.ts) : '—'}</span>
                  <div class={s.milestoneBody}>
                    <div class={s.milestoneHead}>
                      <InfoBadge tone={tone}>{m.kind.replace('_', ' ')}</InfoBadge>
                      <Show when={m.status}><InfoBadge tone={statusMeta(m.status).tone}>{m.status}</InfoBadge></Show>
                      <Show when={m.counts}>{c =>
                        <InfoBadge>{c().done}/{c().total} done{c().blocked ? ` · ${c().blocked} blocked` : ''}</InfoBadge>
                      }</Show>
                      <Show when={m.turn_index != null}><span class={s.todoId}>Turn {m.turn_index}</span></Show>
                    </div>
                    <span class={s.milestoneText}>{m.name}</span>
                    <Show when={m.preview && m.preview !== m.name}><p class={s.spotlightDesc}>{m.preview}</p></Show>
                  </div>
                  <button type="button" class={s.actionBtn} onClick={() => jumpToFlow(m)}>Flow →</button>
                </li>
              }}</For>
            </ol>
          </section>
        </Show>

        {/* 05 · Plan, Task Completions, Checkpoints & Objectives */}
        <Show when={doc()?.plan || (doc()?.task_completions?.length ?? 0) > 0 || (doc()?.checkpoints?.length ?? 0) > 0 || (doc()?.objectives?.length ?? 0) > 0}>
          <section class={s.card} aria-label="Plans, completions, checkpoints, and objectives">
            <header class={s.head}>
              <div>
                <span class={s.eyebrow}>05 / Plans &amp; handoffs</span>
                <h3 class={s.title}>Plan documents, completion summaries &amp; objectives</h3>
              </div>
            </header>

            <Show when={doc()?.plan}>{plan =>
              <details class={s.docDetails} open>
                <summary>
                  <span>{plan().title}</span>
                  <span class={s.pills}>
                    <Show when={plan().size_bytes != null}><InfoBadge>{fmtBytes(plan().size_bytes!)}</InfoBadge></Show>
                    <Show when={plan().ts != null}><span class={s.timeCol}>{stampSec(plan().ts)}</span></Show>
                  </span>
                </summary>
                <div class={s.docBody} tabindex={0} aria-label="Session plan content">
                  <Show when={plan().content} fallback={<p class={s.sub}>Plan text not retained in this store.</p>}>
                    {text => <Markdown text={text()} headingOffset={3} />}
                  </Show>
                </div>
              </details>
            }</Show>

            <For each={doc()?.task_completions ?? []}>{(tc, idx) =>
              <details class={s.docDetails} open={idx() === (doc()?.task_completions?.length ?? 1) - 1}>
                <summary>
                  <span>{tc.title}{tc.agent_id ? ` · subagent ${tc.agent_id.slice(0, 8)}` : ''}</span>
                  <span class={s.pills}>
                    <InfoBadge tone={tc.success === false ? 'bad' : 'ok'}>{tc.success === false ? 'Failed' : 'Completed'}</InfoBadge>
                    <Show when={tc.ts != null}><span class={s.timeCol}>{stampSec(tc.ts)}</span></Show>
                  </span>
                </summary>
                <div class={s.docBody} tabindex={0} aria-label="Task completion summary">
                  <Show when={tc.content} fallback={<p class={s.sub}>Summary text not retained.</p>}>
                    {text => <Markdown text={text()} headingOffset={3} />}
                  </Show>
                </div>
              </details>
            }</For>

            <For each={doc()?.objectives ?? []}>{obj =>
              <details class={s.docDetails} open={obj.status === 'active' || obj.status === 'paused'}>
                <summary>
                  <span>Autopilot objective #{obj.objective_id ?? '—'}{obj.preview ? ` · ${clipText(obj.preview, 90)}` : ''}</span>
                  <span class={s.pills}>
                    <InfoBadge tone={obj.status === 'completed' ? 'ok' : obj.status === 'paused' ? 'warn' : 'accent'}>{obj.status}</InfoBadge>
                    <Show when={obj.turn_count != null}><InfoBadge>{fmtNum(obj.turn_count)} turns</InfoBadge></Show>
                    <Show when={obj.credit_count_nano_aiu != null}><InfoBadge>{fmtCredits(null, obj.credit_count_nano_aiu)}</InfoBadge></Show>
                  </span>
                </summary>
                <div class={s.docBody} tabindex={0} aria-label="Autopilot objective details">
                  <Show when={obj.pause_reason}><p class={s.spotlightDesc}>Pause reason: {obj.pause_reason}</p></Show>
                  <Show when={obj.completion_summary}>{text => <Markdown text={text()} headingOffset={3} />}</Show>
                </div>
              </details>
            }</For>

            <For each={doc()?.checkpoints ?? []}>{cp =>
              <details class={s.docDetails}>
                <summary>
                  <span>{cp.title}</span>
                  <span class={s.pills}>
                    <InfoBadge>{cp.kind === 'recovery_checkpoint' ? 'Recovery' : 'Checkpoint'}</InfoBadge>
                    <Show when={cp.size_bytes != null}><InfoBadge>{fmtBytes(cp.size_bytes!)}</InfoBadge></Show>
                    <Show when={cp.ts != null}><span class={s.timeCol}>{stampSec(cp.ts)}</span></Show>
                  </span>
                </summary>
                <div class={s.docBody} tabindex={0} aria-label={`Checkpoint ${cp.title}`}>
                  <Show when={cp.content} fallback={<p class={s.sub}>Checkpoint text not retained.</p>}>
                    {text => <Markdown text={text()} headingOffset={3} />}
                  </Show>
                </div>
              </details>
            }</For>
          </section>
        </Show>
      </div>
    </Show>
  </Show>
}

export default function Process(props: TabProps) {
  return <Show keyed when={props.session()} fallback={<NoSession message="No session identity for Plan & Todos." />}>
    {id => <ProcessView id={id} tab={props} />}
  </Show>
}
