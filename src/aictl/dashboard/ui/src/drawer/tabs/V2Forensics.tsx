import { createEffect, createMemo, createSignal, For, Show, type Accessor } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { fetchV2, fmtCredits, parseDrawerSessionIdentity, parseJsonMaybe, qualifySessionId, V2ReadError,
  type V2LineageRow, type V2QueryParams, type V2SessionPart } from '../../data/v2'
import { fmtMoney, fmtMs, fmtNum, fmtPct, stampSec } from '../../design/format'
import { offlineCopy } from '../../offline/mode'
import { formatDropReasons, formatElapsedAxis, V2HoverCard, V2LineageGraph, V2SegmentedBar, V2StateBanner } from '../../panels/v2/V2Visuals'
import s from '../../panels/v2/v2Panels.module.css'
import { Stat } from '../../ui/Stat'
import { factLabel, InfoFacts, InfoMetricGrid, InfoSection, type InfoMetric } from '../../ui/InfoCard'
import { NoSession, openAgent, type TabProps } from '../shared'

type Row = Record<string, unknown>
type Part<T = Row> = {
  state: Accessor<'loading' | 'ready' | 'error' | 'offline'>; rows: Accessor<T[]>; error: Accessor<string>; retry: () => void
}
const str = (v: unknown) => v == null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v)
const num = (v: unknown) => typeof v === 'number' && Number.isFinite(v) ? v : null
const time = (v: unknown) => num(v) ?? (typeof v === 'string' ? num(Date.parse(v) / 1000) : null)
const bag = (v: unknown): Row => { const r = parseJsonMaybe(v); return r && typeof r === 'object' && !Array.isArray(r) ? r as Row : {} }
const list = (v: unknown): Row[] => { const a = parseJsonMaybe(v); return Array.isArray(a) ? a.filter(r => r && typeof r === 'object') : [] }
const ratio = (a: number | null, b: number | null) => a != null && b != null && b > 0 ? 100 * a / b : null
const nonempty = (v: unknown) => v != null && !['', '{}', '[]', 'null'].includes(str(v))
const color = { read: 'var(--color-success)', write: 'var(--color-warning)', input: 'var(--color-muted)',
  fail: 'var(--color-danger)', purple: 'var(--color-chart-5)', blue: 'var(--color-accent)' }

function usePart<T extends object = Row>(route: string, params: Accessor<V2QueryParams>, answered?: () => void): Part<T> {
  const [revision, refresh] = createSignal(0)
  const [rows, setRows] = createSignal<T[]>([]), [error, setError] = createSignal('')
  const [state, setState] = createSignal<'loading' | 'ready' | 'error' | 'offline'>('loading')
  createEffect(() => [params(), revision()] as const, ([query]) => {
    const controller = new AbortController()
    setState('loading')
    setRows([])
    void fetchV2<T>(route, query, controller.signal).then(result => {
      if (controller.signal.aborted) return
      // Some legacy session views return a node column but do not accept a node filter.
      setRows(route.startsWith('/api/v2/session/') && query.node
        ? result.rows.filter(r => !('node_id' in r) || !r.node_id || r.node_id === query.node) : result.rows)
      setState('ready')
    }).catch((e: unknown) => {
      if (controller.signal.aborted) return
      setError(e instanceof Error ? e.message : String(e))
      setState(e instanceof V2ReadError && e.offline ? 'offline' : 'error')
    }).finally(() => { if (!controller.signal.aborted) answered?.() })
    return () => controller.abort()
  })
  return { rows, state, error, retry: () => refresh(v => v + 1) }
}

function Gate<T>(p: { part: Part<T>; name: string; empty?: string; children: JSX.Element }) {
  return <Show when={p.part.state() === 'ready'} fallback={<V2StateBanner state={p.part.state() as 'loading' | 'error' | 'offline'}
    message={p.part.state() === 'loading' ? `Reading ${p.name}…` : p.part.state() === 'offline' ? `${p.name} was not saved in this offline copy.` : `${p.name}: ${p.part.error()}`}
    onRetry={p.part.state() === 'error' ? p.part.retry : undefined} />}>
    <Show when={p.part.rows().length > 0} fallback={<V2StateBanner state="empty" message={p.empty ?? `No ${p.name.toLowerCase()} recorded.`} />}>{p.children}</Show>
  </Show>
}
function Module(p: { seq: string; title: string; subtitle: string; children: JSX.Element; action?: JSX.Element }) {
  return <section class={`${s.v2Card} ${s.section}`} aria-label={p.title}>
    <header class={s.sectionHead}><div><span class={s.v2Eyebrow}>{p.seq} / Session X-Ray</span><h3 class={s.sectionTitle}>{p.title}</h3></div>{p.action}</header>
    <small class={s.muted}>{p.subtitle}</small>{p.children}
  </section>
}
function factValue(key: string, value: unknown): string {
  if (key === 'thinking_dropped_reasons') return formatDropReasons(value) || '—'
  if (num(value) != null && key.endsWith('_ms')) return fmtMs(num(value))
  if (num(value) != null && key.endsWith('_tokens')) return fmtNum(num(value))
  if (key === 'ts' && time(value) != null) return stampSec(time(value))
  const text = value && typeof value === 'object'
    ? JSON.stringify(value, (k, v) => k === 'thinking_dropped_reasons' ? formatDropReasons(v) : v) : str(value)
  return text.length > 260 ? `${text.slice(0, 257)}…` : text || '—'
}
function Facts(p: { row: Row; fields?: readonly string[]; all?: boolean }) {
  const entries = () => (p.fields ?? Object.keys(p.row)).filter(k => p.all || nonempty(p.row[k]))
  return <InfoFacts rows={entries().map(k => ({ label: factLabel(k.replace(/_ms$/, '')), value: factValue(k, p.row[k]), mono: true }))} />
}
const laneNames = { waterfall: 'Model Calls', fusion: 'Fusion Phases', hooks: 'Hooks', permissions: 'Permissions', compactions: 'Compactions' } as const
type Lane = keyof typeof laneNames
const lanes = Object.keys(laneNames) as Lane[]
const laneColor: Record<Lane, string> = { waterfall: color.blue, fusion: color.purple, hooks: color.read,
  permissions: color.write, compactions: 'var(--color-series-7)' }
type Step = { key: string; lane: Lane | 'cache'; row: Row; label: string; ts: number | null; start: number | null; end: number | null; anchor?: string }
type Selection = { step: Step; source: 'waterfall' | 'cache' | 'controls' }
function asStep(lane: Step['lane'], row: Row, index: string | number, anchor?: string): Step {
  const label = str(lane === 'waterfall' ? row.model : lane === 'fusion' ? row.phase_kind || row.synthetic_model :
    lane === 'hooks' ? row.hook_type : lane === 'permissions' ? row.kind || row.decision : row.kind) || lane
  const ts = time(row.ts), ms = num(lane === 'permissions' ? row.wait_ms : row.duration_ms)
  // A usage_record is stamped when accounting reports the completed request; VS Code chat stamps its start.
  const start = time(row.started_at) ?? (ts != null && !anchor && lane === 'waterfall' && row.source === 'usage_record' && ms != null ? ts - ms / 1000 : ts)
  const end = anchor ? start : time(row.completed_at ?? row.ended_at) ?? (start != null ? start + Math.max(0, ms ?? 0) / 1000 : null)
  return { key: `${lane}:${index}`, lane, row, label, ts, start, end, anchor }
}
function fusionSteps(runs: Row[]): Step[] {
  return runs.flatMap((run, i) => {
    const phases = list(run.phases)
    if (!phases.length) return [asStep('fusion', run, i)]
    const context = { ...run }
    delete context.phases
      return phases.map((p, j) => {
      const ts = p.ts ?? p.started_at
      // Older views pack phase durations but not timestamps. Anchor a marker at the run;
      // laying durations end-to-end would invent both ordering and non-overlap.
      return asStep('fusion', { ...p, fusion_id: run.fusion_id, interaction_id: run.interaction_id, turn_id: run.turn_id,
        run: context, ts: ts ?? run.ts }, `${i}/${j}`, ts == null ? 'Run timestamp; phase start not reported' : undefined)
    })
  })
}
const warning = (r: Row) => [r.is_error === true ? 'Error' : '', nonempty(r.websocket_fallback_reason) ? 'WS fallback' : '',
  (num(r.thinking_dropped_blocks) ?? 0) > 0 ? `${r.thinking_dropped_blocks} dropped` :
    nonempty(r.thinking_dropped_reasons) ? 'Thinking drop' : ''].filter(Boolean).join(' · ')
const tipFields = ['request_key', 'api_call_id', 'phase_id', 'fusion_id', 'hook_call_id', 'tool_call_id', 'request_id', 'agent_id',
  'window_id', 'model', 'effort', 'kind', 'trigger', 'tool', 'tool_name', 'ts', 'ttft_ms', 'duration_ms', 'wait_ms', 'input_tokens',
  'cache_read_tokens', 'cache_creation_tokens', 'output_tokens', 'thinking_tokens', 'thinking_dropped_blocks', 'thinking_dropped_reasons', 'websocket_fallback_reason',
  'is_error', 'http_status', 'status', 'outcome', 'success', 'decision', 'request_sandbox_bypass', 'sandbox_bypass_reason',
  'assisted_approval_status', 'assisted_approval_reason', 'reason', 'intention', 'hook_type', 'exit_code', 'error_message', 'error', 'before_tokens', 'after_tokens', 'break_state']
function StepTip(p: { step: Step }) {
  const content = createMemo(() => {
    const r = p.step.row, items: InfoMetric[] = [], shown = new Set(['ts'])
    const add = (key: string, label: string, value: string, tone?: InfoMetric['tone']) => {
      if (nonempty(r[key])) { shown.add(key); items.push({ label, value, tone }) }
    }
    add('model', 'Model', str(r.model), 'accent')
    add('duration_ms', 'Duration', fmtMs(num(r.duration_ms)))
    add('ttft_ms', 'TTFT', fmtMs(num(r.ttft_ms)))
    const total = ['total_tokens', 'tokens'].find(k => num(r[k]) != null)
    if (total) add(total, 'Tokens', fmtNum(num(r[total])))
    else {
      const io = [['input_tokens', 'in'], ['output_tokens', 'out']].flatMap(([k, unit]) => {
        if (num(r[k]) == null) return []
        shown.add(k)
        return [`${fmtNum(num(r[k]))} ${unit}`]
      })
      if (io.length) items.push({ label: 'Tokens', value: io.join(' · ') })
    }
    const statusKey = ['status', 'outcome', 'decision', 'success', 'is_error', 'http_status'].find(k => nonempty(r[k]))
    if (statusKey) {
      const raw = r[statusKey], status = statusKey === 'success' ? raw === true ? 'Succeeded' : 'Failed'
        : statusKey === 'is_error' ? raw === true ? 'Failed' : 'No error' : statusKey === 'http_status' ? `HTTP ${raw}` : factLabel(str(raw))
      const bad = r.is_error === true || r.success === false || (num(r.http_status) ?? 0) >= 400 ||
        (status !== 'No error' && /fail|error|denied|reject/i.test(status))
      add(statusKey, 'Status', status, bad ? 'bad' : /success|approved|completed|no error/i.test(status) ? 'ok' : undefined)
    }
    return { items, fields: tipFields.filter(k => !shown.has(k) && nonempty(r[k])) }
  })
  return <><Show when={p.step.anchor}><small>{p.step.anchor}</small></Show>
    <InfoMetricGrid items={content().items} />
    <Show when={content().fields.length > 0}><InfoSection title="Metadata"><Facts row={p.step.row} fields={content().fields} /></InfoSection></Show></>
}
function Inspector(p: { selection: Selection | null; source: Selection['source']; open: (s: Step) => void; clear: () => void }) {
  const step = () => p.selection?.source === p.source ? p.selection.step : null
  return <Show when={step()}>{selected => <aside class={`${s.v2Glass} ${s.section}`} aria-label="Pinned event inspector">
    <div class={s.sectionHead}><div><span class={s.v2Eyebrow}>Pinned inspector</span><h4 class={s.sectionTitle}>{selected().label}</h4></div>
      <button type="button" class={s.v2TextButton} onClick={p.clear}>Unpin</button></div>
    <div class={s.pills}><span class={s.pill}>{stampSec(selected().ts)}</span>
      <Show when={selected().anchor}><span class={s.pill}>{selected().anchor}</span></Show>
      <button type="button" class={s.v2Button} onClick={() => p.open(selected())}>Open this step in Flow →</button></div>
    <details open><summary>Recorded metadata</summary><div style={{ 'max-height': '15rem', overflow: 'auto' }}><Facts row={selected().row} all /></div></details>
  </aside>}</Show>
}

type LaneParts = Record<Lane, Part>
type Interactions = { selected: Selection | null; pin: (step: Step, source: Selection['source']) => void; open: (step: Step) => void;
  clear: () => void; selectedCall?: string }
const MAX_SUBLANES = 6
function place(steps: Step[], origin: number, width: number, pixels: number) {
  const occupied: number[] = []
  const marks = [...steps].sort((a, b) => (a.start ?? Infinity) - (b.start ?? Infinity)).flatMap(step => {
    if (step.start == null || step.end == null || step.end < origin || step.start > origin + width) return []
    const visualWidth = Math.min(100, Math.max(100 * (Math.min(step.end, origin + width) - Math.max(origin, step.start)) / width, 800 / pixels))
    const left = Math.min(100 - visualWidth, Math.max(0, (step.start - origin) / width * 100))
    let track = occupied.findIndex(x => x <= left)
    if (track < 0) track = occupied.length < MAX_SUBLANES ? occupied.length : occupied.indexOf(Math.min(...occupied))
    // A short mark layered over a long span must not release its track early.
    occupied[track] = Math.max(occupied[track] ?? 0, left + visualWidth + 100 / pixels)
    return [{ step, left, width: visualWidth, track }]
  })
  return { marks, tracks: Math.max(1, occupied.length) }
}
function WaterfallLane(p: { lane: Lane; steps: Step[]; origin: number; width: number; interactions: Interactions }) {
  const [pixels, setPixels] = createSignal(800)
  const bounds = (el: HTMLDivElement) => {
    createEffect(() => el, div => {
      const ro = new ResizeObserver(() => setPixels(Math.max(1, div.clientWidth)))
      ro.observe(div)
      return () => ro.disconnect()
    })
  }
  const layout = createMemo(() => place(p.steps, p.origin, p.width, pixels()))
  return <div ref={bounds} class={s.v2WfLane} style={{ height: `${layout().tracks * 1.65}rem` }}>
    <For each={layout().marks}>{mark => {
      const r = mark.step.row, alert = warning(r)
      const lead = num(r.ttft_ms), start = mark.step.start!, end = mark.step.end!
      const l = Math.max(start, p.origin), h = Math.min(end, p.origin + p.width)
      const ttft = mark.step.lane === 'waterfall' && lead != null && h > l ? Math.max(0, Math.min(100, (start + lead / 1000 - l) / (h - l) * 100)) : 0
      const chosen = () => [p.interactions.selected?.step.key, p.interactions.selectedCall].includes(mark.step.key)
      return <V2HoverCard title={`${mark.step.label}${alert ? ` · ${alert}` : ''}`} time={mark.step.ts != null ? stampSec(mark.step.ts) : undefined}
        tone={r.is_error === true ? 'error' : alert ? 'warning' : p.lane === 'waterfall' ? 'model' : 'neutral'} class={s.v2WfBar} detail={<StepTip step={mark.step} />}
        onClick={() => p.interactions.pin(mark.step, 'waterfall')} style={{
          left: `${mark.left}%`, width: `${mark.width}%`, top: `${mark.track * 1.65 + .22}rem`, '--wf': laneColor[p.lane],
          background: `linear-gradient(90deg, ${color.write} ${ttft}%, ${laneColor[p.lane]} ${ttft}%)`,
          outline: chosen() ? '2px solid var(--color-text)' : undefined, 'border-color': alert ? color.fail : laneColor[p.lane],
        }}>
        <Show when={alert || mark.width * pixels() / 100 > 46}><span style={{ 'font-size': 'inherit', padding: '0 2px',
          color: 'var(--color-on-accent)', 'text-shadow': '0 1px 2px #151923' }}>{alert ? `⚠ ${alert} · ` : ''}{mark.step.label}</span></Show>
      </V2HoverCard>
    }}</For>
  </div>
}
function Waterfall(p: { parts: LaneParts; groups: Record<Lane, Step[]>; detail?: Row; interactions: Interactions }) {
  const [chosenWindow, setWindow] = createSignal<string>(), [offset, setOffset] = createSignal(0)
  const range = createMemo(() => {
    let lo = time(p.detail?.started_at) ?? Infinity, hi = time(p.detail?.ended_at ?? p.detail?.last_activity_at) ?? -Infinity
    let lastCall = -Infinity, lastEvent = -Infinity
    for (const events of Object.values(p.groups)) for (const e of events) {
      if (e.start != null) lo = Math.min(lo, e.start)
      if (e.end != null) {
        hi = Math.max(hi, e.end); lastEvent = Math.max(lastEvent, e.end)
        if (e.lane === 'waterfall') lastCall = Math.max(lastCall, e.end)
      }
    }
    if (!Number.isFinite(lo) || !Number.isFinite(hi)) return null
    // Anchor on calls, not on a later session-close timestamp. Trim idle time before the burst.
    const end = Number.isFinite(lastCall) ? lastCall : Number.isFinite(lastEvent) ? lastEvent : hi
    const cutoff = Math.max(lo, end - 2 * 3600)
    let start = end
    const activity = Number.isFinite(lastCall) ? [p.groups.waterfall] : Object.values(p.groups)
    for (const events of activity) for (const e of events)
      if (e.start != null && e.end != null && e.end >= cutoff) start = Math.min(start, Math.max(cutoff, e.start))
    return { start: lo, span: Math.max(0, hi - lo), burstStart: Math.max(cutoff, Math.min(start, end - 1)), burstEnd: end }
  })
  const windowMode = () => chosenWindow() ?? ((range()?.span ?? 0) > 24 * 3600 ? 'burst' : '1')
  const burst = () => windowMode() === 'burst'
  const width = () => {
    const r = range()
    return !r ? 0 : burst() ? r.burstEnd - r.burstStart : r.span / Number(windowMode())
  }
  const shift = () => {
    const r = range()
    return !r ? 0 : burst() ? r.burstStart - r.start : (r.span - width()) * offset() / 100
  }
  return <Module seq="02" title="Causal execution waterfall" subtitle="One elapsed-time axis. Amber leads show time to first token; the remaining model span is generation. A marker has no known interval.">
    <Show when={range()}><div class={s.pills}><label>Time window <select value={windowMode()} onChange={e => setWindow(e.currentTarget.value)}>
      <option value="1">Full session</option><option value="burst">Latest burst</option>
      <option value="4">¼ session</option><option value="16">¹⁄₁₆ session</option></select></label>
      <Show when={!burst() && windowMode() !== '1'}><label>Pan <input type="range" min="0" max="100" step=".1" value={offset()} onInput={e => setOffset(e.currentTarget.valueAsNumber)} /></label></Show>
      <span class={s.muted}>Origin {stampSec(burst() ? range()?.burstStart : range()?.start)}</span></div></Show>
    <div class={s.v2Waterfall} role="region" aria-label="Waterfall swimlanes" tabindex={0}><Show when={range()}><div class={s.v2WfAxis}>
      <For each={[0, .25, .5, .75, 1]}>{f => <span>{formatElapsedAxis((burst() ? 0 : shift()) + f * width())}</span>}</For></div></Show>
      <For each={lanes}>{lane => <div><strong class={s.v2Eyebrow}>{laneNames[lane]}</strong>
        <div class={s.v2WfBody}><Gate part={p.parts[lane]} name={laneNames[lane]}>
          <WaterfallLane lane={lane} steps={p.groups[lane]} origin={(range()?.start ?? 0) + shift()}
            width={width() || .001} interactions={p.interactions} />
          <Show when={p.groups[lane].some(step => step.start == null)}><small class={s.muted}>Events without timestamps:</small>
            <div class={s.pills}><For each={p.groups[lane].filter(step => step.start == null)}>{step => <button type="button" class={s.v2Button}
              onClick={() => p.interactions.pin(step, 'waterfall')}>{step.label}</button>}</For></div></Show>
        </Gate></div></div>}</For>
    </div>
    <Inspector selection={p.interactions.selected} source="waterfall" open={p.interactions.open} clear={p.interactions.clear} />
  </Module>
}

function requestIndex(calls: Step[]) {
  const index = new Map<string, Step | null>()
  const keys = (r: Row) => [
    r.request_key && ['request', r.request_key], r.api_call_id && ['api', r.api_call_id],
    r.fusion_phase_id && ['phase', r.fusion_phase_id], r.tool_call_id && ['tool', r.tool_call_id],
    r.interaction_id && r.phase_kind && ['interaction phase', r.interaction_id, r.phase_kind],
    time(r.ts) != null && ['time', time(r.ts), r.agent_id || '', r.model || ''],
  ].filter(Boolean).map(k => JSON.stringify(k))
  for (const step of calls) for (const k of keys(step.row)) index.set(k, index.has(k) ? null : step)
  return (step: Step) => {
    if (step.lane === 'waterfall') return step
    const r = step.row
    for (const key of keys({ ...r, fusion_phase_id: r.fusion_phase_id ?? r.phase_id,
      ts: step.lane === 'cache' && r.kind === 'request' ? r.ts : null })) {
      const call = index.get(key)
      if (call) return call
    }
    return undefined
  }
}
type CacheBar = { step: Step; call?: Step; marker: boolean }
const inputFields = ['cache_read_tokens', 'cache_creation_tokens', 'input_tokens'] as const
const inputColors = [color.read, color.write, color.input]
const inputLabels = ['Cache read', 'Cache creation', 'Uncached input']
function cacheAmounts(r: Row) {
  const amounts = inputFields.map(k => num(r[k]))
  const measured = amounts.filter((v): v is number => v != null)
  const sum = measured.reduce((a, b) => a + b, 0)
  return { amounts, sum, complete: measured.length === 3, hit: num(r.cache_hit_pct) ?? (measured.length === 3 ? ratio(amounts[0], sum) : null) }
}
function Cache(p: { cache: Part; calls: Step[]; requestsPart: Part; compactions: Step[]; eventsPart: Part; interactions: Interactions;
  resolve: (step: Step) => Step | undefined }) {
  const splits = createMemo(() => p.cache.rows().filter(r => r.kind === 'system_prompt_split'))
  const bars = createMemo(() => {
    const entries: CacheBar[] = []
    let hasRequests = false
    p.cache.rows().forEach((r, i) => {
      const detail = bag(r.detail), request = r.kind === 'request'
      if (!request && !nonempty(detail.break_state ?? r.break_state) && !/cache_break/.test(str(r.kind))) return
      hasRequests ||= request
      const step = asStep('cache', { ...detail, ...r }, i)
      entries.push({ step, call: request ? p.resolve(step) : undefined, marker: !request })
    })
    if (!hasRequests) entries.push(...p.calls.map(step => ({ step, call: step, marker: false })))
    entries.push(...p.compactions.map(step => ({ step, marker: true })))
    return entries.sort((a, b) => (a.step.ts ?? Infinity) - (b.step.ts ?? Infinity))
  })
  const max = createMemo(() => bars().reduce((m, e) => e.marker ? m : Math.max(m, cacheAmounts(e.step.row).sum), 1))
  const selected = (e: CacheBar) => e.step.key === p.interactions.selected?.step.key || (!!e.call && e.call.key === p.interactions.selectedCall)
  return <Module seq="03" title="Prompt Cache Anatomy" subtitle="Compare reusable prompt bytes with the input tokens actually read from cache on each request.">
    <h4 class={s.sectionTitle}>Static prefix vs dynamic suffix</h4>
    <Gate name="Prompt cache diagnostics" part={p.cache}><Show when={splits().length} fallback={<span class={s.muted}>No system prompt split recorded.</span>}>
      <div class={s.v2CacheSplit}><For each={splits()}>{r => {
        const detail = bag(r.detail), prefix = num(detail.static_prefix_bytes ?? r.static_prefix_bytes), suffix = num(detail.dynamic_suffix_bytes ?? r.dynamic_suffix_bytes)
        const share = ratio(prefix, prefix != null && suffix != null ? prefix + suffix : null)
        return <article class={`${s.v2Glass} ${s.section}`}><div class={s.pills}><strong>{r.model ? str(r.model) : 'System prompt'}</strong>
          <span class={s.muted}>{stampSec(time(r.ts))}</span><span class={`${s.pill} ${share != null && share < 25 ? s.warn : ''}`}>
            {fmtPct(share)} prefix{share != null && share < 25 ? ' · Low prefix (<25%)' : ''}</span></div>
          <Show when={prefix != null && suffix != null} fallback={<span>Static {fmtNum(prefix)} B · dynamic {fmtNum(suffix)} B</span>}>
            <V2SegmentedBar segments={[
              { id: 'static', label: `Static · ${fmtNum(prefix)} B`, value: prefix!, color: color.read },
              { id: 'dynamic', label: `Dynamic · ${fmtNum(suffix)} B`, value: suffix!, color: color.write },
            ]} />
          </Show></article>
      }}</For></div></Show></Gate>
    <h4 class={s.sectionTitle}>Per-request cache timeline</h4>
    <div class={s.pills}><For each={inputLabels}>{(label, i) => <span class={s.v2LegendPill}><i style={{ background: inputColors[i()] }} />{label}</span>}</For>
      <span class={s.v2LegendPill} style={{ color: color.purple }}>◆ Compaction</span><span class={s.v2LegendPill} style={{ color: color.fail }}>◆ Cache break</span></div>
    <small class={s.muted}>Oldest first; one column per observation. Height shows reported input tokens on a common scale. Diamonds mark diagnostics, not requests.</small>
    <Show when={bars().length > 0} fallback={<Show when={p.cache.state() === 'ready' && p.requestsPart.state() === 'ready'}>
      <V2StateBanner state="empty" message="No request cache observations." /></Show>}>
      <div style={{ overflow: 'auto', padding: '.45rem' }}><div class={s.v2CacheTimeline} style={{ gap: '2px', height: '6.5rem',
        'align-items': 'stretch', 'min-width': `${bars().length * 9}px`, background: 'var(--color-page)', 'border-bottom': '1px solid var(--color-border)' }}>
        <For each={bars()}>{item => {
          const r = item.step.row, a = cacheAmounts(r), compaction = item.step.lane === 'compactions'
          const marker = compaction ? 'Compaction' : 'Cache break', pigment = compaction ? color.purple : color.fail
          const title = item.marker ? marker : `${str(r.model) || 'Request'} · ${fmtPct(a.hit)} hit`
          return <V2HoverCard title={title} time={item.step.ts != null ? stampSec(item.step.ts) : undefined} label={`${title}, ${stampSec(item.step.ts)}`}
            onClick={() => p.interactions.pin(item.step, 'cache')}
            style={{ position: 'relative', flex: '1 0 7px', 'min-width': '7px', 'max-width': '2.5rem', display: 'flex',
              'flex-direction': 'column-reverse', outline: selected(item) ? '2px solid var(--color-focus)' : undefined }}
            detail={item.marker ? <StepTip step={item.step} /> : <>
              <dl class={s.v2Facts}><For each={inputLabels}>{(label, i) => <><dt>{label}</dt><dd>{fmtNum(a.amounts[i()])}</dd></>}</For>
                <dt>Token hit rate</dt><dd>{fmtPct(a.hit)}</dd></dl>
              <Show when={!a.complete}><small>Some token counts were not reported.</small></Show>
              <span>{str(item.call?.row.request_key)}</span></>}>
            <Show when={item.marker} fallback={<>
              <For each={a.amounts}>{(count, i) => <i style={{ height: `${100 * (count ?? 0) / max()}%`, background: inputColors[i()] }} />}</For>
              <Show when={a.sum === 0}><span class={s.muted} aria-label={a.complete ? 'Zero input tokens' : 'Input not fully reported'}>{a.complete ? '0' : '?'}</span></Show>
            </>}><i style={{ position: 'absolute', inset: '0 50%', 'border-left': `1px dashed ${pigment}` }} />
              <i class={s.v2CacheMarker} style={{ left: '50%', top: '.2rem', background: pigment }} /></Show>
          </V2HoverCard>
        }}</For>
      </div></div>
    </Show>
    <Show when={p.eventsPart.state() !== 'ready'}><small class={s.muted}>Compaction markers: {p.eventsPart.state()} (see waterfall).</small></Show>
    <Inspector selection={p.interactions.selected} source="cache" open={p.interactions.open} clear={p.interactions.clear} />
  </Module>
}

function Lineage(p: { graph: Part<V2LineageRow>; aliases: Part; id: string; visit: (id: string, node?: string) => void }) {
  const [picked, pick] = createSignal<Row | null>(null)
  return <Module seq="04" title="Session lineage & cross-surface aliases" subtitle="Two hops from this session. Follow a vertex to inspect its session; Back returns here.">
    <Gate part={p.graph} name="Session lineage"><V2LineageGraph mode="session" rows={p.graph.rows()} focusSessionId={p.id} onOpenSession={p.visit} /></Gate>
    <strong class={s.v2Eyebrow}>Alias provenance</strong><Gate part={p.aliases} name="Cross-surface aliases">
      <div class={s.pills}><For each={p.aliases.rows()}>{a => <V2HoverCard class={s.v2LegendPill} title={str(a.alias_type)}
        onClick={() => pick(a)} detail={<Facts row={{ ...a, ...bag(a.detail), detail: undefined }} />}>
        <b>{str(a.alias_type)}</b> {str(a.alias_id)}</V2HoverCard>}</For></div>
      <Show when={picked()}>{get => {
        const target = () => str(bag(get().detail).parent_session_id || get().session_id)
        return <aside class={s.v2Glass}><strong>{str(get().alias_type)} provenance</strong><Facts row={{ ...bag(get().detail), alias_id: get().alias_id }} />
          <div class={s.pills}><Show when={target()}><button type="button" class={s.v2Button}
            onClick={() => p.visit(target(), str(get().node_id) || parseDrawerSessionIdentity(p.id).nodeId)}>Open linked session</button></Show>
            <button type="button" class={s.v2TextButton} onClick={() => pick(null)}>Unpin</button></div></aside>
      }}</Show>
    </Gate>
  </Module>
}

function eventColor(step: Step) {
  const r = step.row
  if (step.lane === 'hooks') return r.success === false ? color.fail : r.success === true ? color.read : color.input
  return r.request_sandbox_bypass === true ? color.purple : /denied|reject|refus/i.test(str(r.decision)) ? color.fail :
    nonempty(r.assisted_approval_status) || /assist/i.test(str(r.decision_source)) ? color.blue :
    /approv|allow|auto/i.test(`${str(r.decision)} ${str(r.decision_source)}`) ? color.read : color.input
}
function Heatstrip(p: { name: string; events: Step[]; part: Part; hooks?: boolean; interactions: Interactions }) {
  const ordered = createMemo(() => [...p.events].sort((a, b) => (a.ts ?? Infinity) - (b.ts ?? Infinity)))
  const peak = createMemo(() => ordered().reduce((m, e) => Math.max(m, num(e.row.duration_ms) ?? 0), 0))
  return <div class={s.section}><strong class={s.sectionTitle}>{p.name}</strong><Gate part={p.part} name={p.name}>
    <small class={s.muted}>{p.hooks ? 'OK: green · Failed: coral · Unknown: gray. Stronger color indicates longer measured duration.'
      : 'Approved / auto: green · Assisted: blue · Denied: coral · Sandbox bypass requested: purple · Other: gray.'} Oldest first.</small>
    <div class={s.v2Heatstrip} style={{ 'flex-wrap': 'wrap' }}><For each={ordered()}>{step => {
      const ms = num(step.row.duration_ms)
      const intensity = p.hooks ? 40 + (peak() && ms != null ? 60 * ms / peak() : 0) : 90
      return <V2HoverCard class={s.v2HeatCell} title={step.label} time={step.ts != null ? stampSec(step.ts) : undefined}
        detail={<StepTip step={step} />} onClick={() => p.interactions.pin(step, 'controls')}
        style={{ flex: '1 0 .75rem', 'max-width': '2rem', height: '1.45rem',
          outline: p.interactions.selected?.step.key === step.key ? '2px solid var(--color-focus)' : undefined,
          background: `color-mix(in srgb, ${eventColor(step)} ${intensity}%, var(--color-raised))` }}><span class={s.v2SrOnly}>{step.label}</span></V2HoverCard>
    }}</For></div></Gate></div>
}
function RunCard(p: { row: Row; objective?: boolean }) {
  const r = () => p.row
  const status = () => str(r().cancelled ? 'cancelled' : r().status || r().workflow_status) || 'Status not reported'
  const badges = () => [
    ['Turns', r().turns ?? r().turn_count], ['Continuations', r().continuation_count ?? r().continuations], ['Requests', r().request_count],
    ['Tool calls', r().tool_call_count], ['Depth', r().spawn_depth], ['Model', r().model || r().requested_model], ['Effort', r().resolved_effort],
    ['Credits', fmtCredits(num(r().ai_credits), num(r().nano_aiu ?? r().credit_count_nano_aiu))],
    ['Charged', r().charged_nano_aiu != null ? fmtCredits(null, num(r().charged_nano_aiu)) : null],
  ].filter(([, v]) => nonempty(v))
  return <article class={s.v2PatternCard}><div class={s.sectionHead}><strong>
    {str(p.objective ? r().objective_preview || r().objective_id || r().id || 'Objective' : r().agent_name || r().agent_id || r().workflow_name || 'Workflow run')}
  </strong><span class={`${s.pill} ${/fail|cancel/i.test(status()) ? s.bad : /complet|success/i.test(status()) ? s.ok : s.muted}`}>{status()}</span></div>
    <div class={s.pills}><For each={badges()}>{([label, v]) => <span class={s.pill}>{label}: {str(v)}</span>}</For></div>
    <Show when={r().pause_reason}><p class={s.warn}>Paused: {str(r().pause_reason)}</p></Show>
    <Show when={r().completion_summary_preview || r().completion_summary || r().error}>{v => <p>{str(v()).slice(0, 360)}</p>}</Show>
    <details><summary>Recorded fields</summary><Facts row={r()} /></details>
  </article>
}
function Controls(p: { permissions: Part; hooks: Part; groups: Record<Lane, Step[]>; workflows: Part; detailPart: Part; interactions: Interactions }) {
  const objectives = createMemo(() => list(p.detailPart.rows()[0]?.objectives))
  const runs = createMemo(() => {
    const groups = new Map<string, Row[]>()
    for (const r of p.workflows.rows()) {
      const id = str(r.workflow_run_id || r.run_id)
      const group = groups.get(id) ?? []
      group.push(r); groups.set(id, group)
    }
    return [...groups]
  })
  return <Module seq="05" title="Permissions, hooks & autonomous work" subtitle="Inspect individual control decisions and hook executions alongside the objectives and workflow runs recorded for the session.">
    <div class={s.v2CacheSplit}><Heatstrip name="Permission heatstrip" part={p.permissions} events={p.groups.permissions} interactions={p.interactions} />
      <Heatstrip name="Hook execution heatstrip" part={p.hooks} events={p.groups.hooks} hooks interactions={p.interactions} /></div>
    <Inspector selection={p.interactions.selected} source="controls" open={p.interactions.open} clear={p.interactions.clear} />
    <h4 class={s.sectionTitle}>Autopilot objectives</h4><Gate part={p.detailPart} name="Session objectives">
      <Show when={objectives().length} fallback={<span class={s.muted}>No objectives returned in the session record.</span>}>
        <div class={s.v2PatternGrid}><For each={objectives()}>{r => <RunCard objective row={r} />}</For></div></Show></Gate>
    <h4 class={s.sectionTitle}>Workflow runs & agents</h4><Gate part={p.workflows} name="Workflow runs">
      <For each={runs()}>{([id, agents]) => <div class={s.section}><div class={s.pills}><strong>{id ? str(agents[0].workflow_name) || 'Workflow run' : 'Agents without a workflow run'}</strong>
        <Show when={id}><span class={s.v2KeyChip}>{id}</span></Show><Show when={agents[0].workflow_status}><span class={s.pill}>{str(agents[0].workflow_status)}</span></Show></div>
        <div class={s.v2PatternGrid}><For each={agents}>{r => <RunCard row={r} />}</For></div></div>}</For></Gate>
  </Module>
}

function Hero(p: { record: Part; requests: Part; reasoning: Part; id: string; thinking: () => void; process: () => void }) {
  const record = () => p.record.rows()[0] ?? {}
  const cache = () => cacheAmounts(record())
  const models = createMemo(() => [...new Set([record().initial_model, record().model, record().final_model, ...p.requests.rows().map(r => r.model)].filter(nonempty).map(str))])
  const diagnostics = createMemo(() => {
    if (p.requests.state() !== 'ready') return
    const calls = [...new Map(p.requests.rows().map((r, i) => [r.request_key || r.api_call_id || i, r])).values()]
    return {
      count: calls.length,
      ws: calls.every(r => 'websocket_fallback_reason' in r) ? calls.filter(r => nonempty(r.websocket_fallback_reason)).length : null,
      drops: calls.every(r => 'thinking_dropped_blocks' in r && (num(r.thinking_dropped_blocks) != null || !nonempty(r.thinking_dropped_reasons)))
        ? calls.reduce((sum, r) => sum + (num(r.thinking_dropped_blocks) ?? 0), 0) : null,
    }
  })
  const breakdown = createMemo(() => {
    const groups = new Map<string, { provider: string; kind: string; blocks: number; rows: Row[] }>()
    for (const r of p.reasoning.rows()) {
      const provider = str(r.provider) || 'Unreported provider', kind = str(r.block_kind) || 'Unknown kind'
      const key = JSON.stringify([provider, kind]), group = groups.get(key) ?? { provider, kind, blocks: 0, rows: [] }
      group.blocks += num(r.blocks) ?? 0
      group.rows.push(r); groups.set(key, group)
    }
    return [...groups.values()].sort((a, b) => b.blocks - a.blocks)
  })
  return <Module seq="01" title="Session telemetry" subtitle="Billing, token economics and transport diagnostics for this session."
    action={<div class={s.pills}>
      <button type="button" class={s.v2Button} onClick={p.process}>Plan &amp; Todos →</button>
      <button type="button" class={s.v2Button} style={{ 'border-color': color.blue }} onClick={p.thinking}>Open Thinking Trace →</button>
    </div>}>
    <div class={s.pills}><span class={s.v2KeyChip}>Session · {parseDrawerSessionIdentity(p.id).sessionId}</span>
      <Show when={record().node_id || parseDrawerSessionIdentity(p.id).nodeId}>{v => <span class={s.pill}>Node · {str(v())}</span>}</Show>
      <Show when={record().surface || record().client_name || record().tool}>{v => <span class={s.pill}>Surface · {str(v())}</span>}</Show>
      <For each={models()}>{m => <span class={s.v2ClientChip}>{m}</span>}</For></div>
    <Gate name="Session telemetry" part={p.record}><div class={s.grid}>
      <Stat label="AI credits" value={fmtCredits(num(record().ai_credits), num(record().nano_aiu))} />
      <Stat label="Billed USD" value={fmtMoney(num(record().billed_cost_usd))} detail={`List estimate: ${fmtMoney(num(record().estimated_list_usd))}`} />
      <Stat label="Prompt cache hit" value={fmtPct(num(record().cache_hit_pct) ?? cache().hit)} detail="Read / (read + creation + uncached)" />
      <Stat label="Thinking share" value={fmtPct(num(record().thinking_share_pct) ?? ratio(num(record().thinking_tokens), num(record().output_tokens)))}
        detail="Thinking / output tokens" />
    </div></Gate>
    <div class={s.pills}><span class={s.pill} title="Waterfall requests with a recorded WebSocket fallback reason.">WS fallbacks · {fmtNum(diagnostics()?.ws)}</span>
      <span class={s.pill} title="Reported dropped blocks, counted once per waterfall request.">Thinking drops · {fmtNum(diagnostics()?.drops)}</span>
      <Show when={diagnostics()?.count === 600}><small class={s.muted}>Latest 600 requests</small></Show></div>
    <Gate name="Reasoning breakdown" part={p.reasoning}><div class={s.pills}><For each={breakdown()}>{g => <V2HoverCard
      title={`${g.provider} / ${g.kind}`} detail={<dl class={s.v2Facts}><For each={g.rows}>{r =>
        <><dt>{str(r.model) || 'Unreported model'} · {str(r.tool) || 'Unreported tool'}</dt><dd>{fmtNum(num(r.blocks))} blocks</dd></>}</For></dl>} class={s.v2LegendPill}>
      {g.provider} / {g.kind} · {fmtNum(g.blocks)}</V2HoverCard>}</For></div></Gate>
  </Module>
}

function XRay(p: { tab: TabProps; id: string }) {
  const identity = createMemo(() => parseDrawerSessionIdentity(p.id))
  const node = createMemo(() => identity().nodeId ?? p.tab.agent()?.node_id ?? offlineCopy()?.node)
  const params = createMemo(() => ({ session_id: identity().sessionId, node: node() }))
  const part = (name: V2SessionPart) => usePart(`/api/v2/session/${name}`, params, name === 'detail' ? p.tab.onAnswer : undefined)
  const record = part('detail'), reasoning = part('reasoning'), workflows = part('workflows'), cache = part('cache'), aliases = part('aliases')
  const parts: LaneParts = { waterfall: part('waterfall'), fusion: part('fusion'), hooks: part('hooks'), permissions: part('permissions'), compactions: part('compactions') }
  const graph = usePart<V2LineageRow>('/api/v2/graph/lineage', params)
  const calls = createMemo(() => parts.waterfall.rows().map((r, i) => asStep('waterfall', r, i)))
  const groups = createMemo(() => ({
    waterfall: calls(), fusion: fusionSteps(parts.fusion.rows()), hooks: parts.hooks.rows().map((r, i) => asStep('hooks', r, i)),
    permissions: parts.permissions.rows().map((r, i) => asStep('permissions', r, i)),
    compactions: parts.compactions.rows().map((r, i) => asStep('compactions', r, i)),
  }))
  const resolve = createMemo(() => requestIndex(calls()))
  const [selected, select] = createSignal<Selection | null>(null)
  const open = (step: Step) => {
    const call = resolve()(step), tool = str(step.row.tool_call_id), turn = str(step.row.turn_id)
    const extra = tool ? { flowRef: { field: 'tool_call_id' as const, id: tool } } :
      call?.ts != null ? { callAt: call.ts } : turn ? { flowRef: { field: 'turn_id' as const, id: turn } } :
      step.ts != null && step.lane === 'cache' && step.row.kind === 'request' ? { callAt: step.ts } :
      step.start != null ? { window: { since: step.start - 1, until: (step.end ?? step.start) + 1 } } : undefined
    if (extra) openAgent(p.tab, p.id, 'flow', extra)
    else p.tab.shell.changeTab('flow')
  }
  const interactions: Interactions = {
    get selected() { return selected() }, get selectedCall() { const hit = selected(); return hit ? resolve()(hit.step)?.key : undefined },
    pin: (step, source) => select({ step, source }), clear: () => select(null), open,
  }
  return <div class={s.wrap}>
    <Hero id={p.id} record={record} requests={parts.waterfall} reasoning={reasoning}
      thinking={() => p.tab.shell.changeTab('thinking')} process={() => p.tab.shell.changeTab('process')} />
    <Waterfall parts={parts} groups={groups()} detail={record.rows()[0]} interactions={interactions} />
    <Cache cache={cache} calls={calls()} requestsPart={parts.waterfall} compactions={groups().compactions} eventsPart={parts.compactions}
      resolve={resolve()} interactions={interactions} />
    <Lineage graph={graph} aliases={aliases} id={qualifySessionId(p.id, node() ?? undefined)} visit={(sid, nodeId) => openAgent(p.tab, qualifySessionId(sid, nodeId), 'v2')} />
    <Controls permissions={parts.permissions} hooks={parts.hooks} groups={groups()} workflows={workflows} detailPart={record} interactions={interactions} />
  </div>
}

export default function V2Forensics(props: TabProps) {
  return <Show keyed when={props.session()} fallback={<NoSession message="No session identity for the X-Ray." />}>
    {id => <XRay id={id} tab={props} />}
  </Show>
}
