import { createMemo, createSignal, For, Show, untrack } from 'solid-js'
import type { DetailEvents, DetailEventsCount, DetailSessionRecords } from '../../data/contract.gen'
import { fmtN } from '../../design/format'
import { json } from '../../panels/data'
import { CodeView } from '../../ui/CodeView'
import { PanelState } from '../../ui/PanelState'
import { eventDetail, eventKey, eventSequence, mergePage } from '../eventsModel'
import { Resource, Rows, Section, sessionPath, Stats, type TabProps } from '../shared'
import styles from '../drawer.module.css'

const limit = 500
type EventsPage = Extract<DetailSessionRecords, { rows: unknown }>
type EventRow = DetailEvents[number] | EventsPage['rows'][number]

export { calledTool } from '../eventsModel'

/**
 * The session's events, newest first, a page at a time. The kind chips count every event of the session (from the
 * server, in All nodes scope) and choosing one reads that kind's events; Load older reads the page before the oldest
 * row. A row's Called tool and its details read the event's detail, an object or (in All nodes scope) JSON text.
 */
function EventsList(props: { first: readonly EventRow[]; total?: number; kinds?: EventsPage['kinds']; more?: boolean
  read: (until: number | undefined, kind: string) => Promise<{ rows: readonly EventRow[]; more: boolean }> }) {
  const [kind, setKind] = createSignal('')
  const [selected, select] = createSignal('')
  const [pages, setPages] = createSignal<{ kind: string; rows: readonly EventRow[]; more: boolean }>()
  const [reading, setReading] = createSignal(false)
  const [problem, setProblem] = createSignal('')
  const shown = () => pages()?.kind === kind() ? pages()!.rows : kind() ? [] : props.first
  const more = () => pages()?.kind === kind() ? pages()!.more : !kind() && (props.more ?? props.first.length >= limit)
  // The server's count of every kind; without it (This node), the rows loaded, said to be so.
  const counts = createMemo(() => props.kinds?.map(item => [item.kind, item.count] as const) ?? (() => {
    const counts = new Map<string, number>()
    for (const row of shown()) counts.set(row.kind, (counts.get(row.kind) ?? 0) + 1)
    return [...counts]
  })())
  const load = async (value: string, older: boolean) => {
    setReading(true); setProblem('')
    try {
      const before = older ? shown().at(-1)?.ts : undefined
      const page = await props.read(before, value)
      setPages({ kind: value, rows: older ? mergePage(shown(), page.rows) : page.rows,
        more: page.more && (!older || page.rows.some(row => !shown().some(old => eventKey(old) === eventKey(row)))) })
    } catch (error) {
      setProblem(error instanceof Error ? error.message : String(error))
    } finally {
      setReading(false)
    }
  }
  const choose = (value: string) => {
    const next = kind() === value ? '' : value
    setKind(next); select('')
    if (next && pages()?.kind !== next) void load(next, false)
  }
  const details = () => shown().find(row => eventKey(row) === selected())?.detail
  const rows = createMemo(() => shown().map(row => ({ ...row, ...eventDetail(row), sequence: eventSequence(row) })))
  // A column no row fills is not shown; an event about no tool leaves its called tool empty.
  const sequenced = () => rows().some(row => row.sequence != null)
  return <Section title={`OTel events (${fmtN(props.total ?? shown().length)})`}>
    <Stats items={[{ label: 'Shown', value: shown().length }, { label: 'Total events', value: props.total }]} />
    <div class={styles.bar} role="group" aria-label={props.kinds ? 'Events by kind, all of the session' : 'Events by kind, of the rows loaded'}>
      <For each={counts()}>{([value, count]) =>
        <button type="button" class={styles.button} aria-pressed={kind() === value ? 'true' : 'false'}
          title={props.kinds ? `${fmtN(count)} ${value} events in the session` : `${fmtN(count)} ${value} events among the rows loaded`}
          onClick={() => choose(value)}>{value} · {fmtN(count)}</button>
      }</For>
      <Show when={!props.kinds && counts().length}><span class={styles.muted}>Counts of the rows loaded.</span></Show>
    </div>
    <Rows label="OTel events" rows={rows()}
      identity={['seq', 'ts', 'kind', 'tool']}
      columns={[['ts', 'Time', 'timeSec'], 'kind', ['called_tool', 'Called tool'], ['tool', 'Product'],
        ...(sequenced() ? [['sequence', 'Sequence', 'id']] as const : [])]}
      action={{ label: row => `Inspect ${row.kind}`, run: row => select(eventKey(row)) }} />
    <div class={styles.bar}>
      <span class={styles.muted}>{`${fmtN(shown().length)} ${kind() ? `${kind()} ` : ''}events shown, newest first`}</span>
      <button type="button" class={styles.button} disabled={!more() || reading()} onClick={() => void load(kind(), true)}>
        {reading() ? 'Reading…' : 'Load older'}</button>
      <Show when={problem()}><span class={styles.muted} role="alert">Could not read events: {problem()}</span></Show>
    </div>
    <Show when={selected()}><Show when={details() != null} fallback={<PanelState state="unavailable" />}>
      <CodeView label="Event details" text={eventDetail({ detail: details() }).text} wrap />
    </Show></Show>
  </Section>
}

export default function Events(props: TabProps) {
  const local = () => props.shell.ctx.scope() === 'local'
  const range = () => ({ since: props.agent()?.started_at, until: props.agent()?.ended_at })
  const ctx = untrack(() => props.shell.ctx)
  const read = ctx.detail<DetailEvents>(createMemo(() => local() ? sessionPath(props, '/api/events', { ...range(), limit }) : undefined))
  const count = ctx.detail<DetailEventsCount>(createMemo(() => local() ? sessionPath(props, '/api/events/count', range()) : undefined))
  const scoped = ctx.detail<EventsPage>(createMemo(() => local() ? undefined : sessionPath(props, '/api/board/session/records', { part: 'events', limit })))
  const readLocal = async (until: number | undefined, kind: string) => {
    const rows = await json<DetailEvents>(sessionPath(props, '/api/events', { ...range(), until: until ?? range().until, kind: kind || undefined, limit })!)
    return { rows, more: rows.length >= limit }
  }
  const readScoped = async (until: number | undefined, kind: string) => {
    const page = await json<EventsPage>(sessionPath(props, '/api/board/session/records', { part: 'events', until, kind: kind || undefined, limit })!)
    return { rows: page.rows, more: page.more ?? page.rows.length >= limit }
  }
  return <Show when={local()} fallback={<Resource read={scoped}>{data =>
    <EventsList first={data().rows} total={data().total} kinds={data().kinds} more={data().more} read={readScoped} />}</Resource>}>
    <Resource read={read}>{data => <EventsList first={data()} total={count()?.data?.count} read={readLocal} />}</Resource>
  </Show>
}
