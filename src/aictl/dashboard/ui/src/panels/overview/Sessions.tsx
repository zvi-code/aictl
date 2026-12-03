import { createEffect, createMemo, createSignal, For, onCleanup, Show, untrack } from 'solid-js'
import type { DetailSessions } from '../../data/contract.gen'
import { writeUrl } from '../../data/urlState'
import { fmtDur, fmtN, fmtUsd, projectName, stamp } from '../../design/format'
import { detailPath, detailRead, scopeConfirmed } from '../data'
import { nodeName } from '../../data/nodeNames'
import { InfoBadge, InfoFacts } from '../../ui/InfoCard'
import { Table } from '../../ui/Table'
import { VendorIcon } from '../../ui/VendorIcon'
import type { Field } from '../../ui/tableModel'
import { V2HoverCard } from '../v2/V2Visuals'
import { exact } from '../kinds/Stats'
import rail from '../kinds/kinds.module.css'
import { States } from '../kinds/States'
import { Freshness } from '../../ui/PanelState'
import type { PanelProps, Read } from '../types'
import {
  clearAll, emptyReason, FIND_EVENT, finderChips, finderRequest, finderToParams, NAME_LABELS, parseFinder, RANGE_LABELS, readAtOf, rowState,
  SORT_COLUMNS, SORT_LABELS, sortByColumn, STATUS_LABELS, summaryItems,
  type FinderRange, type FinderRow, type FinderSort, type FinderState, type FinderStatus, type NameSource,
} from './sessionFinder'
import css from './overviewA.module.css'
import styles from './sessionFinder.module.css'

const pageSize = 50
const matchLabels: Record<string, string> = {
  title: 'Title', prompt: 'Prompt', artifact: 'Artifact', file: 'Written file', commit: 'Commit', project: 'Project',
  id: 'Session id', source: 'Session file',
}
const namedBy: Record<string, string> = { user: 'You', tool: 'The tool', prompt: 'First prompt' }
const sortable: ReadonlySet<string> = new Set(Object.keys(SORT_COLUMNS))
const columnOf = Object.fromEntries(Object.entries(SORT_COLUMNS).map(([column, sort]) => [sort, column])) as Record<FinderSort, string>

/** The first characters of a session id, enough to tell two sessions of one name apart. */
export const shortId = (id: string) => id.length > 12 ? id.slice(0, 8) : id
const counted = (value: number | undefined) => typeof value === 'number' ? value.toLocaleString() : '…'
const fullTime = (ts: number | null) => ts == null ? 'Not reported' : new Date(ts * 1000).toISOString()
const titleOf = (row: FinderRow) => row.title || row.session_id || row.id
const activity = (row: FinderRow) => `${row.prompts == null ? '—' : fmtN(row.prompts)}p · ${row.tool_calls == null ? '—' : fmtN(row.tool_calls)}t`
const when = (row: FinderRow) => row.last_activity_at ?? row.ended_at ?? row.started_at
const match = (row: FinderRow) => row.match && row.match_text ? `${matchLabels[row.match] ?? row.match}: ${row.match_text}` : undefined
const moreFields: Field<FinderRow>[] = [
  { id: 'named_by', label: 'Named by', read: r => namedBy[r.title_source] ?? r.title_source },
  { id: 'session_id', label: 'Session ID', read: r => r.session_id || r.id },
  { id: 'history', label: 'History', read: r => rowState(r).history },
  { id: 'source', label: 'Source file', read: r => r.import?.source_file },
  { id: 'node_id', label: 'Node', read: r => r.node_id ? nodeName(r.node_id) : undefined },
  { id: 'started_at', label: 'Started', read: r => r.started_at, format: v => stamp(Number(v), true) },
  { id: 'ended_at', label: 'Ended', read: r => r.ended_at, format: v => stamp(Number(v), true) },
  { id: 'duration', label: 'Duration', read: r => r.duration, format: v => fmtDur(Number(v)) },
  ...(['prompts', 'artifacts', 'commits', 'errors'] as const).map(key =>
    ({ id: key, label: key[0].toUpperCase() + key.slice(1), read: (r: FinderRow) => r[key] })),
]

function SessionCell(props: { row: FinderRow; open: (id: string) => void; searching: boolean }) {
  const r = () => props.row
  return <V2HoverCard title={titleOf(r())} tone="agent" tabIndex={r().openable === false ? 0 : -1}
    detail={<InfoFacts rows={[
      { label: 'Session ID', value: r().session_id || r().id }, { label: 'Title basis', value: namedBy[r().title_source] ?? r().title_source },
      { label: 'Project', value: r().project || 'Not reported' }, { label: 'Model', value: r().model || 'Not reported' },
      { label: 'Source', value: r().import?.source_file || r().import_evidence || 'Not reported' },
      { label: 'History', value: rowState(r()).history }, { label: 'Status evidence', value: r().status_evidence || r().status_basis || r().status },
      ...(r().status === 'inferred' ? [{ label: 'End status', value: 'Inferred, not a recorded end' }] : []),
      { label: 'Started', value: fullTime(r().started_at) }, { label: 'Ended', value: fullTime(r().ended_at) },
      { label: 'Last active', value: fullTime(r().last_activity_at) },
      { label: 'Tokens', value: r().tokens == null ? 'Not reported' : exact(r().tokens!) },
      ...(r().closed_reason ? [{ label: 'Cannot open', value: r().closed_reason }] : []),
    ]} />}>
    <Show when={r().openable !== false} fallback={titleOf(r())}>
      <button type="button" class={rail.textLink} aria-label={`Open ${titleOf(r())}`} onClick={() => props.open(r().id)}>{titleOf(r())}</button>
    </Show>
    <small class={rail.subline}>{shortId(r().session_id || r().id)}{r().node_id ? ` · ${nodeName(r().node_id!)}` : ''}</small>
    <Show when={props.searching && match(r())}>{found => <small class={rail.subline}>{found()}</small>}</Show>
  </V2HoverCard>
}

export default function Sessions(props: PanelProps) {
  const ctx = untrack(() => props.ctx)
  const fromUrl = () => parseFinder(location.search, { filters: untrack(ctx.filters), tools: untrack(ctx.tools) })
  const [state, setState] = createSignal<FinderState>(fromUrl())
  const [text, setText] = createSignal(untrack(state).q)
  const apply = (next: FinderState) => {
    setState(next)
    setText(next.q)
    writeUrl(finderToParams(next))
  }
  const change = (patch: Partial<FinderState>) => apply({ ...state(), ...patch })
  createEffect(text, value => {
    if (value === untrack(state).q) return
    const timer = setTimeout(() => change({ q: value }), 250)
    return () => clearTimeout(timer)
  })
  const onPop = () => { const next = fromUrl(); setState(next); setText(next.q) }
  const onFind = (event: Event) => {
    const q = (event as CustomEvent<{ q?: string }>).detail?.q
    if (typeof q === 'string') apply({ ...clearAll(state()), q })
  }
  window.addEventListener('popstate', onPop)
  document.addEventListener(FIND_EVENT, onFind)
  onCleanup(() => { window.removeEventListener('popstate', onPop); document.removeEventListener(FIND_EVENT, onFind) })

  const noTools = () => state().tools?.length === 0
  // The time of a preset range is taken when the filters change, so later pages read the same window.
  const asked = createMemo(() => ({ state: state(), now: Date.now() / 1000 }))
  const path = (offset: number) => detailPath(ctx, '/api/board/sessions', finderRequest(asked().state, asked().now, offset, pageSize))
  const key = () => noTools() ? undefined : path(0)
  const first = untrack(() => ctx.detail<DetailSessions>(key))
  const [more, setMore] = createSignal<{ key: string; offset: number }>()
  const request = () => more()?.key === key() ? more() : undefined
  const pagePath = createMemo(() => request() ? path(request()!.offset) : undefined)
  const next = untrack(() => ctx.detail<DetailSessions>(pagePath))
  const [extra, setExtra] = createSignal<{ key: string; rows: DetailSessions['rows']; total: number | undefined }>()
  const valid = (data: DetailSessions | undefined) => data && scopeConfirmed(ctx, data.node_scope) ? data : undefined
  const initial = () => valid(first()?.data)
  const readAt = () => readAtOf(initial()?.generated_at, Date.now() / 1000)
  const appended = () => extra()?.key === key() ? extra() : undefined
  createEffect(() => key(), () => { setMore(undefined); setExtra(undefined) })
  createEffect(() => ({ active: request(), page: valid(next()?.data), status: next()?.status }), ({ active, page, status }) => {
    if (!active || !page || status !== 'ready' || !Array.isArray(page.rows)) return
    setExtra(previous => ({
      key: active.key,
      rows: [...(previous?.key === active.key ? previous.rows : []), ...page.rows],
      total: page.rows.length ? page.total : active.offset,
    }))
    setMore(undefined)
  })
  const loaded = createMemo(() => [
    ...(Array.isArray(initial()?.rows) ? initial()!.rows : []), ...(appended()?.rows ?? []),
  ])
  const toolLabel = (id: string) => ctx.board('tool_labels')?.[id] ?? id
  const rows = createMemo(() => [...new Map(loaded().map(row => [row.id, row])).values()])
  const fields = ([
    { id: 'title', label: 'Session', read: titleOf, render: row => <SessionCell row={row}
      searching={Boolean(state().q)} open={id => ctx.openAgent(id, 'flow')} /> },
    { id: 'status', label: 'Status', read: row => rowState(row).label, hint: row => row.status_evidence,
      render: row => <InfoBadge tone={row.status === 'failed' ? 'bad' : row.status === 'running' ? 'ok'
        : row.status === 'waiting' || row.status === 'looping' ? 'warn' : row.status === 'idle' ? 'accent' : 'neutral'}>{rowState(row).label}</InfoBadge> },
    { id: 'project', label: 'Project', read: row => row.project || undefined, format: projectName,
      render: row => <V2HoverCard title="Project" detail={<InfoFacts rows={[{ label: 'Full path', value: row.project }]} />}>{projectName(row.project)}</V2HoverCard> },
    { id: 'model', label: 'Model & tool', read: row => row.model || row.tool || undefined,
      render: row => <><span><Show when={row.model}><VendorIcon model={row.model} /></Show>{row.model || '—'}</span>
        <Show when={row.tool}><small class={rail.subline}><InfoBadge><VendorIcon tool={row.tool} />{toolLabel(row.tool)}</InfoBadge></small></Show></> },
    { id: 'tokens', label: 'Tokens', read: row => row.tokens, format: v => fmtN(Number(v)),
      render: row => <V2HoverCard title="Tokens" detail={<InfoFacts rows={[{ label: 'Exact count', value: exact(row.tokens!) }]} />}>{fmtN(row.tokens)}</V2HoverCard> },
    { id: 'cost_usd', label: 'Cost', read: row => row.cost_usd, format: v => fmtUsd(Number(v)) },
    { id: 'tool_calls', label: 'Activity', read: activity, hint: row => `Prompts: ${row.prompts ?? 'not reported'} · Tool calls: ${row.tool_calls ?? 'not reported'}` },
    { id: 'last_activity_at', label: 'When / duration', read: row => when(row) ?? row.duration,
      render: row => <>{when(row) != null ? stamp(when(row)!) : '—'}<small class={rail.subline}>{fmtDur(row.duration)}</small></> },
    ...moreFields,
  ] satisfies Field<FinderRow>[]).map(f => ({ ...f, sortable: sortable.has(f.id) }))
  const total = () => appended()?.total ?? initial()?.total
  const busy = () => request() && (!next() || next()?.status === 'loading' || next()?.status === 'refreshing')
  const pageError = () => request() && (next()?.status === 'error' || next()?.status === 'stale' ||
    (next()?.status === 'ready' && !Array.isArray(valid(next()?.data)?.rows)))
  const chips = createMemo(() => finderChips(state(), toolLabel))
  const result = (): Read => {
    if (noTools()) return { state: 'empty', message: 'No tools are selected in the Tool filter of this finder.' }
    if (first()?.data && !initial()) return { state: 'error', message: 'The server did not confirm the requested node scope.' }
    const read = detailRead(first(), initial()?.rows, ctx.paused(), { reading: 'sessions' })
    return read.state === 'error' ? { ...read, message: `Could not load sessions: ${read.message ?? 'The request failed.'}` } : read
  }
  const loadMore = () => {
    const current = key()
    if (!current) return
    if (pageError()) next.retry()
    else setMore({ key: current, offset: loaded().length })
  }
  const onSort = (column: string) => { const sorted = sortByColumn(state(), column); if (sorted) apply(sorted) }
  const tools = () => ctx.board('options')?.tools ?? []
  const toolValue = () => {
    const chosen = state().tools
    return chosen === null ? '' : chosen.length === 1 ? chosen[0] : '__several'
  }
  return <>
    <div class={styles.summary} role="group" aria-label="Sessions by status">
      <For each={summaryItems(initial()?.facets)} keyed={item => item.status}>{(item, index) => <>
        <Show when={index() > 0}><span aria-hidden="true">·</span></Show>
        <button type="button" class={styles.count} aria-pressed={state().status === item().status ? 'true' : 'false'}
          title={item().status ? `Show only sessions that are ${STATUS_LABELS[item().status as Exclude<FinderStatus, ''>].toLowerCase()}`
            : 'Show sessions of every status'}
          onClick={() => change({ status: state().status === item().status ? '' : item().status })}>
          <strong>{fmtN(item().count)}</strong> {item().label}
        </button>
      </>}</For>
    </div>
    <div class={styles.search}>
      <input type="search" class={css.input} aria-label="Search all past sessions" value={text()}
        placeholder="Name, id, project, prompt, file path or commit"
        title="Searches every stored session and every session file found on disk."
        onInput={event => setText(event.currentTarget.value)} />
      <label>
        <span class={styles.shown}>Sort </span>
        <select class={styles.field} aria-label="Sort sessions by" value={state().sort}
          onChange={event => change({ sort: event.currentTarget.value as FinderSort })}>
          <For each={Object.entries(SORT_LABELS)}>{entry => <option value={entry[0]}>{entry[1]}</option>}</For>
        </select>
      </label>
      <button type="button" class={css.button}
        title={state().order === 'desc' ? 'Largest or newest first. Select to reverse.' : 'Smallest or oldest first. Select to reverse.'}
        onClick={() => change({ order: state().order === 'desc' ? 'asc' : 'desc' })}>
        <span aria-hidden="true">{state().order === 'desc' ? '↓ ' : '↑ '}</span>{state().order === 'desc' ? 'Descending' : 'Ascending'}
      </button>
    </div>
    <details class={styles.filters}>
      <summary>Filters{chips().length ? ` (${chips().length} in use)` : ''}</summary>
      <div class={styles.grid}>
        <label>Status
          <select class={styles.field} value={state().status} onChange={event => change({ status: event.currentTarget.value as FinderStatus })}>
            <option value="">Any status</option>
            <For each={Object.entries(STATUS_LABELS)}>{entry => <option value={entry[0]}>{entry[1]}</option>}</For>
          </select>
        </label>
        <label>Active in
          <select class={styles.field} value={state().range}
            onChange={event => change({ range: event.currentTarget.value as FinderRange, since: undefined, until: undefined })}>
            <For each={Object.entries(RANGE_LABELS).filter(([id]) => id !== 'custom' || state().range === 'custom')}>{entry =>
              <option value={entry[0]}>{entry[1]}</option>}</For>
          </select>
        </label>
        <label>Tool
          <select class={styles.field} value={toolValue()}
            onChange={event => { const value = event.currentTarget.value; if (value !== '__several') change({ tools: value ? [value] : null }) }}>
            <option value="">All tools</option>
            <Show when={toolValue() === '__several'}><option value="__several">{`${state().tools?.length ?? 0} tools`}</option></Show>
            <For each={tools()}>{tool => <option value={tool.id}>{tool.label || tool.id}</option>}</For>
          </select>
        </label>
        <label>Name
          <select class={styles.field} value={state().name} onChange={event => change({ name: event.currentTarget.value as NameSource })}>
            <option value="">Any name</option>
            <For each={Object.entries(NAME_LABELS)}>{entry => <option value={entry[0]}>{entry[1]}</option>}</For>
          </select>
        </label>
        <label>Model
          <input class={styles.field} value={state().model} list="finder-models"
            onChange={event => change({ model: event.currentTarget.value.trim() })} />
          <datalist id="finder-models">
            <For each={ctx.board('options')?.models ?? []}>{model => <option value={model.id} />}</For>
          </datalist>
        </label>
        <label>At least tokens
          <input class={styles.field} type="number" min="0" step="1000" value={state().minTokens || ''}
            onChange={event => change({ minTokens: Math.max(0, Math.floor(Number(event.currentTarget.value) || 0)) })} />
        </label>
        <label>At least cost (USD)
          <input class={styles.field} type="number" min="0" step="0.1" value={state().minCost || ''}
            onChange={event => change({ minCost: Math.max(0, Number(event.currentTarget.value) || 0) })} />
        </label>
        <label data-check>
          <input type="checkbox" checked={state().errors} onChange={event => change({ errors: event.currentTarget.checked })} />
          Has errors
        </label>
      </div>
    </details>
    <Show when={chips().length}>
      <div class={styles.chips} role="group" aria-label="Filters in use">
        <For each={chips()} keyed={chip => chip.key}>{chip =>
          <button type="button" class={styles.chip} aria-label={`Remove filter ${chip().label}: ${chip().value}`}
            onClick={() => change(chip().clear)}>{chip().label}: {chip().value} <span aria-hidden="true">×</span></button>
        }</For>
        <button type="button" class={css.button} onClick={() => apply(clearAll(state()))}>Clear all</button>
      </div>
    </Show>
    <States result={result} empty={emptyReason(state(), initial(), chips())} retry={first.retry} reserveStaleSpace>
      <p class={styles.shown} role="status">
        Showing {loaded().length.toLocaleString()} of {counted(total())} sessions · sorted by {SORT_LABELS[state().sort].toLowerCase()},
        {' '}{state().order === 'desc' ? 'descending' : 'ascending'}
        {state().sort === 'last_activity' && state().order === 'desc' ? ' (running first)' : ''}
        {/* A fleet answer is reused while fresh and stands in, older, while it is read again: say when it was read. */}
        <Show when={readAt()}>{at => <> · read <Freshness updatedAt={at()} /></>}</Show>
      </p>
      <Show when={rows().length}>
        <div class={rail.finderTable}><Table label={props.def.title} rows={rows()} rowId={row => row.id}
          fields={fields} pageSize={10} tableId="overview-session-finder" defaultHidden={moreFields.map(f => f.id)}
          sorted={{ sort: { id: columnOf[state().sort], desc: state().order === 'desc' }, onSort: f => onSort(f.id) }} /></div>
      </Show>
      <Show when={pageError()}><p role="alert">Could not load more sessions: {next()?.error instanceof Error
        ? (next()?.error as Error).message : 'The response did not contain a session page.'}</p></Show>
      <Show when={total() != null && loaded().length < total()!}>
        <button type="button" class={css.button} disabled={Boolean(busy())} onClick={loadMore}>
          {busy() ? 'Loading more sessions…' : `Show ${Math.min(pageSize, total()! - loaded().length)} more`}
        </button>
      </Show>
    </States>
  </>
}
