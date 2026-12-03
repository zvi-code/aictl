import { createMemo, createSignal, For, Show } from 'solid-js'
import type { DeliveryRow, V2RepoActivityRow } from '../../../data/v2'
import { projectName, stampSec, tailPath } from '../../../design/format'
import { VendorIcon } from '../../../ui/VendorIcon'
import { aiu, Choices, color, insightRead, iso, known, Mark, num, openSession, Panel, pct, Results, Rows, createScopedRead, share, Track, usd,
  type Detail, type LensProps } from './studio'
import s from './Studio.module.css'

const short = (path: string) => path ? projectName(path) : 'Unreported repository'
type Diff = Pick<DeliveryRow, 'lines_added' | 'lines_removed'>
const churn = (r: Diff) => [known(r.lines_added) && `+${num(r.lines_added)}`, known(r.lines_removed) && `−${num(r.lines_removed)}`].filter(Boolean).join(' ')
function DiffStat(p: { row: Diff }) {
  const addedShare = () => known(p.row.lines_added) && known(p.row.lines_removed) ? share(p.row.lines_added, p.row.lines_added + p.row.lines_removed) : null
  return <Show when={churn(p.row)}><span class={s.diffStat} title="Reported lines added and removed">
    <Show when={known(p.row.lines_added)}><span class={s.added}>+{num(p.row.lines_added)}</span></Show>
    <Show when={known(p.row.lines_removed)}><span class={s.removed}>−{num(p.row.lines_removed)}</span></Show>
    <Show when={known(addedShare())}><i aria-hidden="true" style={{ '--added-share': `${addedShare()}%` }} /></Show>
  </span></Show>
}
const project = (p: LensProps, r: DeliveryRow) => p.ctx.navigate({ project: [r.repository], repo: null })
function detail(p: LensProps, r: DeliveryRow): Detail {
  return { name: short(r.repository), badge: `${num(r.active_sessions)} active sessions`, sessions: r.top_sessions, tab: 'changes',
    metrics: [['AI credits', aiu(r.ai_credits)], ['List USD', usd(r.list_usd)], ['Distinct commits', num(r.commits)], ['HEAD moves', num(r.head_moves)],
      ['Credits / commit', aiu(r.credits_per_commit)], ['Test pass', pct(r.test_pass_pct)], ['Cache hit', pct(r.cache_hit_pct)], ['Tool error', pct(r.tool_error_pct)]],
    facts: [['Project root', r.repository], ['Active / all sessions', `${num(r.active_sessions)} / ${num(r.sessions)}`], ['Requests / tool calls', `${num(r.calls)} / ${num(r.tool_calls)}`],
      ['Edits', num(r.edits)], ...(churn(r) ? [['Added / removed lines', churn(r)]] as const : []), ['Passed / total tests', `${num(r.test_runs - r.test_failures)} / ${num(r.test_runs)}`],
      ['Top models', r.top_models.join(', ') || '—'], ['Coding tools', r.tools.join(', ') || '—'], ['Last activity', iso(r.last_ts)]],
    actions: [{ label: 'Filter this project', run: () => project(p, r) }] }
}
function Feed(p: LensProps & { rows: V2RepoActivityRow[] }) {
  const [mode, setMode] = createSignal<'Recent events' | 'Session totals'>('Recent events')
  const rows = createMemo(() => p.rows.filter(r => r.row_type === (mode() === 'Recent events' ? 'event' : 'summary'))
    .sort((a, b) => (b.ts ?? b.last_ts ?? 0) - (a.ts ?? a.last_ts ?? 0)))
  return <><Choices label="Repository feed mode" options={['Recent events', 'Session totals']} value={mode()} pick={setMode} />
    <div class={s.stack}><Rows rows={rows()}>{r => {
      const head = r.event_kind === 'head', summary = r.row_type === 'summary'
      const action = summary ? 'Session' : head ? 'HEAD' : (r.action || r.event_kind || 'File').replace(/[-_]+/g, ' ')
      const name = summary ? r.title || r.session_id : head ? `${r.old_sha?.slice(0, 7) || '—'} → ${r.new_sha?.slice(0, 7) || '—'}` :
        tailPath(r.path, 2) || 'Unreported file'
      return <Mark class={s.feed} label={`${action} ${name} · ${short(r.repo)}`} run={() => openSession(p, r, 'changes')}
        detail={() => ({ name, badge: `${action} · ${r.tool}`, metrics: [...(churn(r) ? [['Added / removed lines', churn(r)]] as const : []), ...(summary ? [['Files changed', num(r.files_changed)], ['HEAD moves', num(r.head_moves)]] as const : [])],
          facts: [['Repository', r.repo || '—'], ['Branch', r.git_branch || '—'], ['Time', iso(r.ts ?? r.last_ts)],
            ...(summary ? [] : [['Path', r.path || '—'], ['Attribution', r.attribution_confidence || '—'], ...(head ? [['Commit message', r.message || '—']] as const : [])] as const)],
          sessions: r.session_id ? [r] : [], tab: 'changes', note: !r.session_id ? 'Not attributed to a session.' : undefined })}>
        <small>{stampSec(r.ts ?? r.last_ts)}</small><span class={s.feedSubject}><span class={s.actionBadge} data-action={action.toLowerCase()}>{action}</span>
          <span><b>{name}</b><small>{short(r.repo)}{summary ? ` · ${num(r.files_changed)} files` : ''}</small></span></span><DiffStat row={r} />
      </Mark>
    }}</Rows></div></>
}
export default function Delivery(p: LensProps) {
  const data = insightRead(p, 'delivery')
  const [internal, setInternal] = createSignal(false), [measure, setMeasure] = createSignal<'AI credits' | 'List USD'>('AI credits')
  const feedParams = createMemo(() => ({ include_internal: internal() }))
  const feed = createScopedRead<V2RepoActivityRow>(p, '/api/v2/repo-activity', feedParams)
  const value = (r: DeliveryRow) => measure() === 'AI credits' ? r.ai_credits : r.list_usd
  const sorted = createMemo(() => {
    const field = measure() === 'AI credits' ? 'ai_credits' : 'list_usd'
    return [...data.rows()].sort((a, b) => (b[field] ?? -1) - (a[field] ?? -1))
  })
  const total = createMemo(() => {
    const field = measure() === 'AI credits' ? 'ai_credits' : 'list_usd'
    return data.rows().reduce((n, r) => n + (r[field] ?? 0), 0)
  })
  const credits = createMemo(() => data.rows().reduce((n, r) => n + (r.ai_credits ?? 0), 0))
  const [order, setOrder] = createSignal<'Commits' | 'HEAD moves' | 'Tool error %' | 'Test pass %'>('Commits')
  const fields = { Commits: 'commits', 'HEAD moves': 'head_moves', 'Tool error %': 'tool_error_pct', 'Test pass %': 'test_pass_pct' } as const
  const matrix = createMemo(() => {
    const field = fields[order()]
    return [...data.rows()].sort((a, b) => (b[field] ?? -1) - (a[field] ?? -1))
  })
  return <><Panel title="Activity & spend by repository" note="Compare activity and measured spend across returned repositories. Select a project to filter this view.">
    <Results name="Project delivery" read={data}><Choices label="Rank projects by spend" options={['AI credits', 'List USD']} value={measure()} pick={setMeasure} />
      <div class={`${s.cards} ${s.projectCards}`}><Rows rows={sorted()}>{r => <Mark class={s.project} label={`Filter project ${r.repository}`} run={() => project(p, r)} detail={() => detail(p, r)}>
        <small>{num(r.active_sessions)} active / {num(r.sessions)} sessions</small><strong>{short(r.repository)}</strong>
        <b>{measure() === 'AI credits' ? aiu(value(r)) : usd(value(r))}</b>
        <Track value={value(r)} max={total()} ink={color(2)} /><small>{pct(share(value(r), total()))} of reported {measure().toLowerCase()}</small>
        <div class={s.key}><DiffStat row={r} /><span class={s.pill}>{num(r.edits)} edits</span><span class={s.pill}>{num(r.commits)} commits</span></div>
        <div class={s.key}><For each={r.top_models}>{m => <span class={s.pill}><VendorIcon model={m} />{m}</span>}</For></div>
      </Mark>}</Rows></div></Results></Panel>
    <Panel title="Delivery matrix" note="Distinct commit SHAs and observed HEAD moves are separate measures. Credits per commit is unavailable when no commits are recorded.">
      <Results name="Delivery matrix" read={data}><Choices label="Sort delivery matrix" options={Object.keys(fields) as (keyof typeof fields)[]} value={order()} pick={setOrder} />
        <div class={`${s.matrix} ${s.deliveryMatrix}`}><div aria-hidden="true" class={s.matrixHead}><b>Repository / lines</b><span>Credits</span><span>Commits</span><span>HEAD moves</span>
          <span>AIU / commit</span><span>Test pass</span><span>Cache hit</span><span>Tool error</span></div>
          <Rows rows={matrix()}>{r => <Mark class={s.matrixRow} label={`Inspect delivery for ${r.repository}`}
            detail={() => detail(p, r)} run={() => r.top_sessions.length ? openSession(p, r.top_sessions[0], 'changes') : project(p, r)}>
            <span class={s.repoCell}><b>{short(r.repository)}</b><DiffStat row={r} /></span>
            <span title={`${pct(share(r.ai_credits, credits()))} of reported credits`}><small>Credits</small>{aiu(r.ai_credits)}
              <Track value={r.ai_credits} max={credits()} ink={color(2)} /></span>
            <span><small>Commits</small>{num(r.commits)}</span><span><small>HEAD moves</small>{num(r.head_moves)}</span>
            <span><small>AIU / commit</small>{num(r.credits_per_commit)}</span>
            <span><small>Test pass</small>{pct(r.test_pass_pct)}<Show when={known(r.test_pass_pct)}><Track value={r.test_pass_pct} ink="var(--color-success)" /></Show></span>
            <span><small>Cache hit</small><Show when={known(r.cache_hit_pct)} fallback="—"><span class={s.cacheBadge}
              style={{ '--cache-fill': `${.3 * Math.min(100, Math.max(0, r.cache_hit_pct!))}%` }}>{pct(r.cache_hit_pct)}</span></Show></span>
            <span><small>Tool error</small>{pct(r.tool_error_pct)}</span></Mark>}</Rows></div></Results>
    </Panel><Panel title="Repository activity feed" note="Attributed workspace changes and HEAD moves within the selected scope.">
      <label class={s.toggle}><input type="checkbox" checked={internal()} onChange={e => setInternal(e.currentTarget.checked)} /> Include internal tool files</label>
      <Show when={internal()}><small class={s.note}>Diagnostic feed includes internal tool files. Delivery metrics above do not change.</small></Show>
      <Results name="Repository activity" read={feed}><Feed {...p} rows={feed.rows()} /></Results></Panel></>
}
