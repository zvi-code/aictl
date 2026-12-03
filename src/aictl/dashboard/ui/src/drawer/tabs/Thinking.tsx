import { createEffect, createMemo, createSignal, For, onCleanup, Show } from 'solid-js'
import { fetchV2, parseDrawerSessionIdentity, parseJsonMaybe, qualifySessionId, V2ReadError, type V2ThinkingTraceRow } from '../../data/v2'
import { fmtNum, stampSec } from '../../design/format'
import { offlineCopy } from '../../offline/mode'
import { flowTarget } from '../../panels/thinking/thinkingSearchModel'
import { formatBytes, formatMs, hasThinkingText, V2SegmentedBar, V2StateBanner, V2ThinkingBlockCard } from '../../panels/v2/V2Visuals'
import s from '../../panels/v2/v2Panels.module.css'
import { NoSession, openAgent, type TabProps } from '../shared'

const LIMIT = 120
const classes = [
  ['visible', 'Visible', 'var(--color-success)'], ['encrypted', 'Encrypted', 'var(--color-chart-5)'],
  ['redacted', 'Redacted', 'var(--color-warning)'], ['empty', 'Empty', 'var(--color-muted)'],
  ['dropped_request', 'Dropped', 'var(--color-danger)'],
] as const
type Block = V2ThinkingTraceRow
type Class = typeof classes[number][0]
type Filter = Class | 'all'
const category = (r: Block) => r.row_type === 'dropped_request' ? r.row_type : r.visibility_class
const printable = (v: unknown) => typeof v === 'string' ? v : JSON.stringify(v)
function reasonChips(raw: unknown): string[] {
  const v = parseJsonMaybe(raw)
  if (Array.isArray(v)) return v.map(printable)
  if (v && typeof v === 'object') return Object.entries(v).map(([k, value]) => `${k}: ${printable(value)}`)
  return v && v !== 'null' ? [String(v)] : []
}

function TraceCard(props: { row: Block; expanded: boolean; toggle: (expanded: boolean) => void; open: () => void }) {
  const row = () => props.row
  const chips = createMemo(() => reasonChips(row().thinking_dropped_reasons))
  return <div class={s.section} style={{ gap: '.35rem' }}>
    <div class={s.pills}>
      <strong class={s.v2Eyebrow}>{row().row_type === 'block' ? `Turn ${row().turn_index ?? '—'} / Block ${row().block_index ?? '—'}` : 'Dropped request'}</strong>
      <time class={s.mono}>{stampSec(row().ts)}</time>
      <Show when={row().effort}><span class={s.pill}>{row().effort} effort</span></Show>
      <Show when={row().ttft_ms != null}><span class={s.pill}>TTFT {formatMs(row().ttft_ms)}</span></Show>
      <Show when={row().request_duration_ms != null}><span class={s.pill}>Call {formatMs(row().request_duration_ms)}</span></Show>
      <Show when={row().visibility_class === 'encrypted' && row().encrypted_bytes != null}>
        <span class={s.pill}>{formatBytes(row().encrypted_bytes)} ciphertext</span>
      </Show>
      <Show when={row().visibility_class === 'visible' && row().text_state === 'reassembled'}>
        <span class={`${s.pill} ${s.ok}`}>Full blob reassembled</span>
      </Show>
    </div>
    <V2ThinkingBlockCard block={row()} expanded={props.expanded} onToggle={props.toggle} />
    <div class={s.pills}>
      <Show when={row().row_type === 'dropped_request'}><For each={chips()}>{chip => <span class={`${s.v2KeyChip} ${s.warn}`}>{chip}</span>}</For></Show>
      <button type="button" class={s.v2TextButton} onClick={() => props.open()}>
        {row().row_type === 'dropped_request' ? 'Jump to call in Flow' : 'Open in Flow'} →
      </button>
    </div>
  </div>
}

function Trace(props: { tab: TabProps; id: string }) {
  const [rows, setRows] = createSignal<Block[]>([])
  const [filter, setFilter] = createSignal<Filter>('all'), [query, setQuery] = createSignal('')
  const [expand, setExpand] = createSignal<'initial' | 'all' | 'none'>('initial'), [more, setMore] = createSignal(false)
  const [overrides, setOverrides] = createSignal(new Map<Block, boolean>())
  const first = createMemo(() => rows().filter(hasThinkingText).slice(0, 2))
  const expanded = (r: Block) => overrides().get(r) ?? (expand() === 'all' || expand() === 'initial' && first().includes(r))
  const [state, setState] = createSignal<'loading' | 'ready' | 'offline' | 'error'>('loading')
  const [message, setMessage] = createSignal('')
  const controller = new AbortController()
  onCleanup(() => controller.abort())
  let cursor: string | undefined, busy = false
  async function load() {
    if (busy) return
    busy = true
    setState('loading')
    try {
      const { sessionId, nodeId } = parseDrawerSessionIdentity(props.id)
      const page = await fetchV2<Block>('/api/v2/session/thinking',
        { session_id: sessionId, node: nodeId, include_text: true, limit: LIMIT, after: cursor }, controller.signal)
      if (controller.signal.aborted) return
      const next = page.rows.at(-1)?.cursor
      if (page.rows.length >= LIMIT && (!next || next === cursor)) throw new Error('The server did not return an advancing page cursor.')
      setRows(before => [...before, ...page.rows])
      cursor = next
      setMore(page.rows.length >= LIMIT)
      setState('ready')
    } catch (e) {
      if (controller.signal.aborted) return
      const offline = e instanceof V2ReadError && e.offline
      setMessage(offline ? (rows().length ? 'The next trace page was not saved in this offline copy.' : 'Thinking trace was not saved in this offline copy')
        : e instanceof Error ? e.message : String(e))
      setState(offline ? 'offline' : 'error')
    } finally {
      busy = false
      if (!controller.signal.aborted) props.tab.onAnswer?.()
    }
  }
  createEffect(() => props.id, () => { void load() })
  const summary = createMemo(() => {
    const counts = new Map<string, number>(), drops = new Map<string, number>()
    let chars = 0, bytes = 0, signed = 0
    for (const r of rows()) {
      const cls = category(r)
      counts.set(cls, (counts.get(cls) ?? 0) + 1)
      if (cls === 'visible') chars += r.chars ?? 0
      bytes += r.encrypted_bytes ?? 0
      if (r.has_signature) signed++
      // The request-level drop count repeats on each surviving block of that request.
      if (r.thinking_dropped_blocks != null)
        drops.set(JSON.stringify([r.node_id, r.request_key || r.api_call_id || r.cursor]), r.thinking_dropped_blocks)
    }
    return { counts, chars, bytes, signed, dropped: [...drops.values()].reduce((a, b) => a + b, 0) }
  })
  const telemetry = () => `${fmtNum(summary().chars)} visible chars · ${formatBytes(summary().bytes)} ciphertext · ${fmtNum(summary().signed)} signed blocks · ${fmtNum(summary().dropped)} reported dropped blocks`
  const segments = createMemo(() => classes.map(([id, label, color]) => ({
    id, label: id === 'dropped_request' ? 'Dropped requests' : label, color, value: summary().counts.get(id) ?? 0,
    detail: telemetry(), onClick: () => setFilter(id),
  })))
  const filtered = createMemo(() => {
    const find = query().trim().toLowerCase(), cls = filter()
    return rows().filter(r => (cls === 'all' || cls === category(r)) && (!find ||
      [category(r) === 'visible' && r.text_state !== 'withheld' ? r.text : '', r.text_state !== 'withheld' ? r.block_title : '', r.model, r.provider,
        r.block_kind, r.effort, r.request_key, ...reasonChips(r.thinking_dropped_reasons)].some(v => v?.toLowerCase().includes(find))))
  })
  const open = (r: Block) => {
    const target = flowTarget({ session_id: props.tab.session() ?? props.id, call_ts: r.ts }, r.request_key)
    if (target.extra) openAgent(props.tab, target.id, 'flow', target.extra)
    else props.tab.shell.changeTab('flow')
  }
  const expandable = createMemo(() => filtered().filter(hasThinkingText))
  const allExpanded = () => expandable().length > 0 && expandable().every(expanded)
  return <section class={s.wrap} aria-label="Session thinking trace">
    <header class={`${s.v2Card} ${s.section}`}>
      <div class={s.sectionHead}><div><span class={s.v2Eyebrow}>Session trace</span><h3 class={s.sectionTitle}>Recorded thinking</h3></div>
        <span class={s.muted}>{fmtNum(rows().length)} rows loaded</span></div>
      <Show when={rows().length > 0}><V2SegmentedBar segments={segments()} /><small class={s.muted}>{telemetry()}</small>
        <div class={s.pills} role="group" aria-label="Filter trace by visibility">
          <For each={[['all', 'All'], ...classes] as const}>{([id, label]) =>
            <button type="button" class={s.v2NodePill} aria-pressed={filter() === id ? 'true' : 'false'} onClick={() => setFilter(id)}>
              {label} · {id === 'all' ? rows().length : summary().counts.get(id) ?? 0}</button>}</For>
        </div>
        <div class={s.pills}>
          <input type="search" class={s.v2Button} aria-label="Search loaded trace" placeholder="Search loaded trace…"
            value={query()} onInput={e => setQuery(e.currentTarget.value)} />
          <button type="button" class={s.v2NodePill} disabled={!expandable().length} onClick={() => {
            setExpand(allExpanded() ? 'none' : 'all'); setOverrides(new Map())
          }}>{allExpanded() ? 'Collapse all' : 'Expand all visible'}</button>
          <span class={s.muted} role="status">{fmtNum(filtered().length)} matching</span>
        </div>
      </Show>
    </header>
    <For each={filtered()}>{r => <TraceCard row={r} expanded={expanded(r)}
      toggle={value => setOverrides(prev => new Map(prev).set(r, value))} open={() => open(r)} />}</For>
    <Show when={state() === 'ready' && !filtered().length}><V2StateBanner state="empty"
      message={rows().length ? 'No loaded rows match these filters.' : 'No thinking blocks recorded in this session'} /></Show>
    <Show when={state() !== 'ready'}><V2StateBanner state={state() as 'loading' | 'offline' | 'error'}
      message={state() === 'loading' ? 'Reading the thinking trace…' : message()} onRetry={state() === 'error' ? load : undefined} /></Show>
    <Show when={more() && state() === 'ready'}><button type="button" class={s.v2Button} onClick={() => void load()}>Load more</button></Show>
  </section>
}

export default function Thinking(props: TabProps) {
  const key = createMemo(() => {
    const raw = props.session()
    return raw && qualifySessionId(raw, props.agent()?.node_id ?? offlineCopy()?.node ?? undefined)
  })
  return <Show keyed when={key()} fallback={<NoSession message="No session identity for the thinking trace." />}>
    {id => <Trace id={id} tab={props} />}
  </Show>
}
