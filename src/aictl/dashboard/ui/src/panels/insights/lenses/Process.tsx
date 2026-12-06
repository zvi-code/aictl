import { createMemo, createSignal, For, Show } from 'solid-js'
import type { ProcessProjectRow, ProcessSessionRow, ProcessSummaryRow } from '../../../data/v2'
import { projectName, stampSec } from '../../../design/format'
import { nodeName } from '../../../data/nodeNames'
import { InfoBadge } from '../../../ui/InfoCard'
import { Stat } from '../../../ui/Stat'
import { V2SegmentedBar } from '../../v2/V2Visuals'
import { Choices, color, insightRead, known, Mark, num, openSession, Panel, pct, Results, Rows, share, Takeaway, Track, type Detail, type LensProps } from './studio'
import s from './Studio.module.css'

const short = (path: string) => path && path !== '(unassigned)' ? projectName(path) : 'Unassigned repository'

function sessionDetail(p: LensProps, r: ProcessSessionRow): Detail {
  const open = Math.max(0, r.todos_total - r.todos_done)
  const rate = r.todos_total > 0 ? 100 * r.todos_done / r.todos_total : null
  return {
    name: r.title || r.session_id,
    badge: r.todos_blocked > 0 ? `${r.todos_blocked} blocked` : r.todos_in_progress > 0 ? `${r.todos_in_progress} active` : r.todos_total > 0 ? `${r.todos_done}/${r.todos_total} done` : 'Plan / milestones',
    tab: 'process',
    sessions: [r],
    metrics: [
      ['Todos done', r.todos_total > 0 ? `${num(r.todos_done)} / ${num(r.todos_total)}` : '—'],
      ['Completion', pct(rate)],
      ['In progress', num(r.todos_in_progress)],
      ['Blocked', num(r.todos_blocked)],
      ['Pending', num(r.todos_pending)],
      ['Dependencies', num(r.deps_count)],
    ],
    facts: [
      ['Repository', r.repository || '—'],
      ['Node', nodeName(r.node_id)],
      ['Tool', r.tool || '—'],
      ...(r.current_todo ? [['Active todo', r.current_todo]] as const : []),
      ...(r.blocked_todo ? [['Blocked todo', r.blocked_todo]] as const : []),
      ['Open items', num(open)],
      ['Session plan', r.has_plan ? 'plan.md recorded' : 'None'],
      ['Task complete', r.task_complete ? 'Yes' : 'No'],
      ['Checkpoints / Objectives', `${num(r.checkpoints)} / ${num(r.objectives)}`],
      ['Last activity', stampSec(r.last_activity_at)],
    ],
    actions: [
      { label: 'Open Plan & Todos', run: () => openSession(p, r, 'process') },
      { label: 'Open Flow', run: () => openSession(p, r, 'flow') },
    ],
  }
}

function projectDetail(p: LensProps, r: ProcessProjectRow): Detail {
  return {
    name: short(r.repository),
    badge: `${num(r.sessions_with_todos)} todo sessions`,
    tab: 'process',
    sessions: r.top_sessions,
    metrics: [
      ['Completion', pct(r.completion_pct)],
      ['Todos done', `${num(r.todos_done)} / ${num(r.todos_total)}`],
      ['In progress', num(r.todos_in_progress)],
      ['Blocked', num(r.todos_blocked)],
      ['Plans', num(r.sessions_with_plan)],
      ['Task completions', num(r.sessions_task_complete)],
    ],
    facts: [
      ['Repository', r.repository],
      ['Sessions in scope', num(r.sessions)],
      ['Sessions with open todos', num(r.sessions_open_todos)],
      ['Sessions with blockers', num(r.sessions_blocked_todos)],
      ['Pending todos', num(r.todos_pending)],
    ],
    actions: r.repository !== '(unassigned)' ? [{ label: 'Filter this project', run: () => p.ctx.navigate({ project: [r.repository], repo: null }) }] : undefined,
  }
}

export default function Process(p: LensProps) {
  const data = insightRead(p, 'process')
  const [filter, setFilter] = createSignal<'All' | 'Blocked' | 'In progress' | 'Open' | 'With plan'>('All')

  const summary = createMemo(() => data.rows().find((r): r is ProcessSummaryRow => r.row_type === 'summary'))
  const projects = createMemo(() => data.rows().filter((r): r is ProcessProjectRow => r.row_type === 'by_project'))
  const allSessions = createMemo(() => data.rows().filter((r): r is ProcessSessionRow => r.row_type === 'session'))
  const sessions = createMemo(() => {
    const f = filter()
    return allSessions().filter(r =>
      f === 'All' ? true
      : f === 'Blocked' ? r.todos_blocked > 0
      : f === 'In progress' ? r.todos_in_progress > 0
      : f === 'Open' ? (r.todos_total > 0 && r.todos_done < r.todos_total)
      : r.has_plan,
    )
  })

  const takeaway = createMemo(() => {
    const sum = summary()
    if (!sum) return { value: '', detail: '' }
    if (!sum.todos_total && !sum.sessions_with_plan && !sum.sessions_task_complete) {
      return { value: 'No process records', detail: 'No structured todo lists, plans, or task completion records were captured in this scope.' }
    }
    const headline = sum.todos_total > 0
      ? `${pct(sum.completion_pct)} todos done (${num(sum.todos_done)} / ${num(sum.todos_total)})`
      : `${num(sum.sessions_task_complete)} task completions`
    const bits: string[] = []
    if (sum.sessions_with_todos > 0) bits.push(`${num(sum.sessions_with_todos)} sessions with todos`)
    if (sum.sessions_blocked_todos > 0) {
      bits.push(`${num(sum.sessions_blocked_todos)} blocked (${num(sum.todos_blocked)} items)`)
    }
    if (sum.sessions_active_todos > 0) bits.push(`${num(sum.sessions_active_todos)} active in progress`)
    if (sum.sessions_with_plan > 0) bits.push(`${num(sum.sessions_with_plan)} with plan.md`)
    return { value: headline, detail: bits.join(' · ') }
  })

  const maxTodos = createMemo(() => Math.max(1, ...projects().map(r => r.todos_total)))

  return <>
    <Panel title="Fleet process & todo health" note="Tracks SQLite todos, dependency graphs, session plans, checkpoints, and task completions across all reporting agents.">
      <Results name="Process summary" read={data}>
        <Show when={summary()}>{sum => <>
          <Takeaway label="Summary" value={takeaway().value} detail={takeaway().detail}
            tone={sum().todos_blocked > 0 ? 'warning' : 'success'} />
          <div class={s.cards} style={{ 'grid-template-columns': 'repeat(auto-fit, minmax(10.5rem, 1fr))' }}>
            <Stat label="Todo completion" value={pct(sum().completion_pct)}
              detail={`${num(sum().todos_done)} / ${num(sum().todos_total)} items`}
              tone={known(sum().completion_pct) && sum().completion_pct! >= 85 ? 'positive' : undefined} />
            <Stat label="Sessions with todos" value={num(sum().sessions_with_todos)}
              detail={`${num(sum().sessions_open_todos)} with open items`} />
            <Stat label="Blocked" value={num(sum().todos_blocked)}
              detail={`${num(sum().sessions_blocked_todos)} sessions`}
              tone={sum().todos_blocked > 0 ? 'warning' : undefined} />
            <Stat label="In progress" value={num(sum().todos_in_progress)}
              detail={`${num(sum().sessions_active_todos)} sessions`} />
            <Stat label="Pending" value={num(sum().todos_pending)}
              detail={`${num(sum().deps_total)} dependency edges`} />
            <Stat label="Plans & handoffs" value={num(sum().sessions_with_plan)}
              detail={`${num(sum().sessions_task_complete)} task completes · ${num(sum().sessions_with_checkpoints)} checkpoints`} />
          </div>
          <Show when={sum().todos_total > 0}>
            <V2SegmentedBar height={14} segments={[
              { id: 'done', label: 'Done', value: sum().todos_done, color: 'var(--color-success)' },
              { id: 'in_progress', label: 'In progress', value: sum().todos_in_progress, color: 'var(--color-accent)' },
              { id: 'blocked', label: 'Blocked', value: sum().todos_blocked, color: 'var(--color-danger)' },
              { id: 'pending', label: 'Pending', value: sum().todos_pending, color: 'var(--color-muted)' },
            ]} />
          </Show>
        </>}</Show>
      </Results>
    </Panel>

    <Panel title="Sessions with todos, blockers & plans" note="Blocked and active sessions surface first. Select any session to open its Plan & Todos view directly.">
      <Results name="Process sessions" read={data}>
        <Choices label="Filter process sessions" options={['All', 'Blocked', 'In progress', 'Open', 'With plan']} value={filter()} pick={setFilter} />
        <Show when={sessions().length > 0} fallback={<p class={s.note}>No sessions match the selected process filter.</p>}>
          <div class={s.stack}>
            <Rows rows={sessions()}>{r => {
              const rate = r.todos_total > 0 ? share(r.todos_done, r.todos_total) : null
              const statusTone = r.todos_blocked > 0 ? 'bad' : r.todos_in_progress > 0 ? 'accent'
                : r.todos_total > 0 && r.todos_done >= r.todos_total ? 'ok' : 'neutral'
              const statusText = r.todos_blocked > 0 ? `${r.todos_blocked} blocked`
                : r.todos_in_progress > 0 ? `${r.todos_in_progress} active`
                : r.todos_total > 0 ? `${r.todos_done}/${r.todos_total} done`
                : r.has_plan ? 'plan.md' : `${r.checkpoints} ckpt`
              return <Mark class={s.feed} label={`Open Plan & Todos for ${r.title || r.session_id}`}
                run={() => openSession(p, r, 'process')} detail={() => sessionDetail(p, r)}>
                <small>{stampSec(r.last_activity_at)}</small>
                <span class={s.feedSubject}>
                  <span style={{ 'flex-shrink': '0', 'white-space': 'nowrap' }}><InfoBadge tone={statusTone}>{statusText}</InfoBadge></span>
                  <span>
                    <b>{r.title || r.session_id}</b>
                    <small>
                      {short(r.repository)} · {nodeName(r.node_id)}
                      <Show when={r.blocked_todo}> · Blocked: {r.blocked_todo}</Show>
                      <Show when={!r.blocked_todo && r.current_todo}> · Working on: {r.current_todo}</Show>
                    </small>
                  </span>
                </span>
                <span class={s.key}>
                  <Show when={r.todos_total > 0}><span class={s.pill}>{r.todos_done}/{r.todos_total} ({pct(rate)})</span></Show>
                  <Show when={r.deps_count > 0}><span class={s.pill}>{num(r.deps_count)} deps</span></Show>
                  <Show when={r.has_plan}><span class={s.pill}>plan.md</span></Show>
                  <Show when={r.task_complete}><span class={s.pill}>done</span></Show>
                </span>
              </Mark>
            }}</Rows>
          </div>
        </Show>
      </Results>
    </Panel>

    <Panel title="Todo completion by repository" note="Compare structured todo execution, open items, plans, and task completions across projects.">
      <Results name="Process by repository" read={data}>
        <Show when={projects().length > 0} fallback={<p class={s.note}>No project-level process records in this window.</p>}>
          <div class={`${s.cards} ${s.projectCards}`}>
            <Rows rows={projects()}>{r =>
              <Mark class={s.project} label={`Inspect process metrics for ${r.repository}`}
                run={() => r.top_sessions.length ? openSession(p, r.top_sessions[0], 'process') : undefined}
                detail={() => projectDetail(p, r)}>
                <small>{num(r.sessions_with_todos)} todo sessions · {num(r.sessions)} total</small>
                <strong>{short(r.repository)}</strong>
                <b>{r.todos_total > 0 ? `${num(r.todos_done)} / ${num(r.todos_total)} done` : `${num(r.sessions_task_complete)} completed`}</b>
                <Track value={r.todos_total} max={maxTodos()} ink={r.todos_blocked > 0 ? 'var(--color-danger)' : color(2)} />
                <small>{r.todos_total > 0 ? `${pct(r.completion_pct)} completion` : 'No SQLite todo list'}</small>
                <div class={s.key}>
                  <Show when={r.todos_blocked > 0}><InfoBadge tone="bad">{num(r.todos_blocked)} blocked</InfoBadge></Show>
                  <Show when={r.todos_in_progress > 0}><InfoBadge tone="accent">{num(r.todos_in_progress)} active</InfoBadge></Show>
                  <Show when={r.sessions_with_plan > 0}><span class={s.pill}>{num(r.sessions_with_plan)} plans</span></Show>
                  <span class={s.pill}>{num(r.sessions_task_complete)} task completes</span>
                </div>
              </Mark>
            }</Rows>
          </div>
        </Show>
      </Results>
    </Panel>
  </>
}
