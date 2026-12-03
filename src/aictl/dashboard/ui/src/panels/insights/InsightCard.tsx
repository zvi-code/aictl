import { createEffect, createMemo, Show, untrack } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { fmtNum, stamp } from '../../design/format'
import { kustoLink } from '../../drawer/kqlLink'
import { CodeView } from '../../ui/CodeView'
import { Freshness } from '../../ui/PanelState'
import { Table } from '../../ui/Table'
import type { Field } from '../../ui/tableModel'
import { detailPath, detailRead } from '../data'
import { States } from '../kinds/States'
import type { PanelContext, Read } from '../types'
import { learnToolLabels, plural, rangeText, toolLabel, type CardId, type Hero, type InsightBody, type InsightSession, type QueryBlock } from './insightsModel'
import { evidenceNote, fewText, withEvidence } from './evidence'
import { failureText } from './failure'
import { sessionBranch, sessionHover, sessionName } from './sessionName'
import { insightView } from './views'
import styles from './Insights.module.css'
import { opens, OpensContext } from './charts/Open'

export type CardProps = { ctx: PanelContext; since: number; until: number }

/** "Show KQL": the view's text with the values the card used, and a link that opens it unrun. */
export function KqlDisclosure(props: { query: QueryBlock; copy: (text: string) => void }) {
  return <Show when={props.query}>{query => <details class={styles.disclosure}>
    <summary>Show KQL ({query().view})</summary>
    <CodeView label={`KQL of the ${query().view} view`} text={query().kql} wrap />
    <div class={styles.actions}>
      <button type="button" onClick={() => props.copy(query().kql)}>Copy KQL</button>
      <Show when={kustoLink(query().kusto_url, query().kql)}>{href =>
        <a href={href()} target="_blank" rel="noopener noreferrer">Open in Kusto</a>}</Show>
      <span>Opening the link does not run the query.</span>
    </div>
  </details>}</Show>
}

/** The period a card covers, as the server stated it (when the answer was read follows it, as its age). */
export function periodText(body: InsightBody) {
  const since = rangeText(body.range)
  const data = body.data_range.first_ts != null && body.data_range.last_ts != null
    ? `, data from ${stamp(body.data_range.first_ts, true)} to ${stamp(body.data_range.last_ts, true)}` : ', no data'
  return `Period: ${since}${data}`
}

/** One analysis as a view of its own: its request, its loading and error state, its chart and its details. */
export function InsightCard<T extends InsightBody>(props: CardProps & {
  card: CardId; tab: string
  finding: (body: T) => string
  hero?: (body: T) => Hero | undefined
  visual: (body: T) => JSX.Element
  note: string
  table: { label: string; fields: Field<Record<string, unknown>>[]; rows: (body: T) => Record<string, unknown>[] }
  sessionFields: Field<InsightSession>[]
  /** How the server ranks the sessions it lists ("by cost"), for the line that names them. */
  sessionsBy?: string
}) {
  const ctx = untrack(() => props.ctx)
  const title = untrack(() => insightView(props.card).title)
  const path = createMemo(() => {
    const query = new URLSearchParams({ since: String(props.since), until: String(props.until) })
    // Every view takes the page's coding tool and model filters: they choose sessions (scopeText).
    const tools = ctx.tools()
    if (tools) query.set('tool', tools.length ? tools.join(',') : '-')
    if (ctx.filters().model !== 'all') query.set('model', ctx.filters().model)
    return detailPath(ctx, `/api/board/insights/${props.card}`, query)
  })
  // The period of an Insights view is fixed when the page loads, so its answer is settled until Refresh or a new
  // selection: a view opened again shows what it showed and runs no query again.
  const read = untrack(() => ctx.detail<T>(path, undefined, { settled: true }))
  const data = () => {
    const value = read()?.data
    if (!value || ctx.scope() === 'local') return value
    return value.node_scope?.kind === ctx.scope() && (ctx.scope() !== 'node' || value.node_scope?.node_id === ctx.nodeId()) ? value : undefined
  }
  // The server reuses an answer for a short time while it refreshes it (reused_answers.py): when this one was read.
  const readAt = () => {
    const value = data() as (InsightBody & { generated_at?: number }) | undefined
    return value ? value.generated_at ?? value.computed_at : undefined
  }
  // A failure in plain words; the store's own text (endpoint, request id) is kept for the disclosure under it.
  const failure = createMemo(() => {
    if (read()?.data && !data()) return { plain: 'The server did not confirm the requested node scope.', raw: undefined }
    const value = detailRead(read(), data(), false, `the ${title} query`)
    return value.state === 'error' ? { plain: failureText(value.message), raw: value.message } : undefined
  })
  const result = (): Read => {
    const failed = failure()
    if (failed) return { state: 'error', message: `Could not load ${title}: ${failed.plain}` }
    const value = detailRead(read(), data(), false, `the ${title} query`)
    return value.state === 'stale' ? { ...value, updatedAt: readAt() } : value
  }
  createEffect(() => data()?.tool_labels, labels => { learnToolLabels(labels) })
  const body = () => data()!
  // What the headline, the visual and its coloured cells may use: groups below the card's minimum are taken out.
  const shown = createMemo(() => data() ? withEvidence(data()!) : undefined)
  const open = opens(ctx)
  const sessionFields = createMemo((): Field<InsightSession>[] => [{
    id: 'session_id', label: 'Session', read: row => sessionName(row), hint: row => sessionHover(row),
    action: { label: row => `Open session ${sessionName(row)}`, run: row => ctx.openAgent(row.session_id, props.tab) },
  }, { id: 'git_branch', label: 'Branch', read: row => sessionBranch(row) || undefined }, ...props.sessionFields])
  return <section class={styles.view} id={`insight-${props.card}`} aria-labelledby={`insight-${props.card}-title`}>
    <h1 id={`insight-${props.card}-title`} data-insight={props.card}>{title}</h1>
    <States result={result} retry={read.retry} reserveStaleSpace>
      <p class={styles.meta} data-period>{periodText(body())}<span data-read> · read <Freshness updatedAt={readAt()} /></span></p>
      <Show when={scopeText(ctx.tools(), ctx.filters().model, toolLabel, ctx.filters().projects, ctx.filters().repos)}>{text => <p class={styles.meta} data-scope>{text()}</p>}</Show>
      <OpensContext value={open}>{props.visual(shown()!.body)}</OpensContext>
      <Show when={props.hero?.(shown()!.body)}>{hero => <p class={styles.hero} data-hero>
        <strong>{hero().value}</strong><span>{hero().label}</span></p>}</Show>
      <p class={styles.finding} data-finding>{props.finding(shown()!.body)}</p>
      <Show when={shown()!.few.length}>
        <p class={styles.note} data-few>{fewText(shown()!.few, toolLabel)}</p>
      </Show>
      <details class={styles.more} data-more>
        <summary>Details: {sessionsText(body(), props.sessionsBy, false)}, data table, KQL, how this is measured</summary>
      <details class={styles.disclosure} data-method>
        <summary>How this is measured</summary>
        <p class={styles.note}>{props.note}{evidenceNote(props.card)}</p>
      </details>
      <details class={styles.disclosure} data-sessions>
        <summary>Open sessions: {sessionsText(body(), props.sessionsBy)}</summary>
        <Show when={body().sessions.length} fallback={<p class={styles.note}>No session in this period.</p>}>
          <Table label={`${title}: sessions`} fields={sessionFields()} rows={body().sessions} pageSize={10}
            rowId={row => `${row.node_id ?? ''}\u0000${row.session_id}`} />
        </Show>
      </details>
      <details class={styles.disclosure}>
        <summary>Show data table</summary>
        <Table label={props.table.label} fields={props.table.fields} rows={props.table.rows(body())} pageSize={25}
          rowId={row => String(row.id)} />
      </details>
      <KqlDisclosure query={body().query} copy={ctx.copy} />
      </details>
    </States>
    <Show when={failure()?.raw}>{raw => <details class={styles.disclosure} data-error-detail>
      <summary>Full error</summary>
      <CodeView label={`The error of the ${title} query`} text={raw()} wrap />
    </details>}</Show>
  </section>
}

/**
 * The sessions a view lists, said with what they are of: "Top 10 of 118 sessions, by cost" when the view covers more
 * sessions than it lists (its summary's sessions), else "3 sessions". `by`: how the server ranks them.
 */
export function sessionsText(body: { sessions: readonly unknown[]; summary?: unknown }, by?: string, capital = true) {
  const shown = body.sessions.length
  const summary = body.summary as { sessions?: unknown } | undefined
  const total = typeof summary?.sessions === 'number' ? summary.sessions : null
  const text = total != null && total > shown ? `${capital ? 'Top' : 'top'} ${fmtNum(shown)} of ${plural(total, 'session')}` : plural(shown, 'session')
  return by && shown > 1 ? `${text}, ${by}` : text
}

/**
 * What the coding tool and model filters narrow a view to, for the line under its period: they choose sessions, so a
 * view narrowed to a model still shows the other models those sessions used. '' when neither is set.
 */
export function scopeText(tools: readonly string[] | null, model: string, label: (tool: string) => string,
  projects: readonly string[] = [], repos: readonly string[] = []) {
  const parts = [
    tools == null ? '' : tools.length ? `the sessions of ${tools.map(label).join(', ')}` : 'no coding tool (none is chosen)',
    model && model !== 'all' ? `sessions that made a request with ${model} in the period` : '',
  ].filter(Boolean)
  return [parts.length ? `Narrowed to ${parts.join(', and to ')}.` : '',
    projects.length ? `Project: ${projects.join(', ')}` : '', repos.length ? `Repository: ${repos.join(', ')}` : ''].filter(Boolean).join(' · ')
}

/** A numeric table column that shows a value the source does not report as not reported. */
export function numberField<T extends Record<string, unknown>>(id: string, label: string, format: (value: number) => string): Field<T> {
  return {
    id, label, numeric: true,
    read: row => typeof row[id] === 'number' ? row[id] as number : undefined,
    format: value => typeof value === 'number' ? format(value) : String(value),
  }
}

export function textField<T extends Record<string, unknown>>(id: string, label: string, read?: (row: T) => string): Field<T> {
  return { id, label, read: row => read ? read(row) : String(row[id] ?? '') }
}
