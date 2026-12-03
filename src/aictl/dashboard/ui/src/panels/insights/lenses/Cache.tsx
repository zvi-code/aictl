import { createMemo, createSignal, For, Show } from 'solid-js'
import type { CacheExpiryRow, CompactionRow } from '../../../data/v2'
import { aiu, bytes, categoryColor, Choices, color, compact, createPlotWidth, Dot, insightRead, iso, known, Mark, num, openSession, Panel, pct, Results, Rows,
  share, Track, usd, type Detail, type LensProps, type Measure } from './studio'
import s from './Studio.module.css'

const ratioBins = ['<0.25×', '0.25–0.5×', '0.5–0.85×', '0.85–1×', '1–1.5×', '1.5–3×', '>3×']
const gapBins = ['<30s', '30s–2m', '2–5m', '5–15m', '15–30m', '30–60m', '1–4h']
const order = (r: CacheExpiryRow) => r.row_type === 'by_ratio' ? r.ratio_order : r.bucket_order
const label = (r: CacheExpiryRow) => r.row_type === 'by_ratio' ? r.ttl_ratio_bucket : r.gap_bucket
const ttl = (id: string) => id === 'unknown' ? 'Unknown TTL' : `${id} (${num(Number(id.slice(0, -1)) * 60)}s)`
const y = (v: number) => 202 - 1.53 * v
function curveDetail(r: CacheExpiryRow): Detail {
  return { name: `${ttl(r.ttl_group)} · ${label(r)}`, badge: 'Cache expiry', sessions: r.top_sessions,
    metrics: [['Weighted cache hit', pct(r.cache_hit_pct)], ['Requests', num(r.requests)], ['Sessions', num(r.sessions)], ['Same model', pct(r.same_model_pct)],
      ['Mean cache creation tokens', num(r.avg_cache_creation)], ['Mean cache read tokens', num(r.avg_cache_read)], ['Mean input tokens', num(r.avg_input)], ['List USD', usd(r.list_usd)]],
    note: 'Cache hit is read tokens / (input + cache read + cache creation). Same-model coverage is not reported.' }
}
function Curve(p: LensProps & { rows: CacheExpiryRow[] }) {
  const [mode, setMode] = createSignal<'By TTL ratio' | 'By idle gap'>('By TTL ratio')
  const ratio = () => mode() === 'By TTL ratio'
  const rows = createMemo(() => p.rows.filter(r => r.row_type === (ratio() ? 'by_ratio' : 'by_gap')))
  const groups = createMemo(() => [...new Set(p.rows.map(r => r.ttl_group))].sort((a, b) => a === 'unknown' ? 1 : b === 'unknown' ? -1 : parseFloat(a) - parseFloat(b)))
  const size = createPlotWidth(), x = (n: number) => 48 + n * (size.width() - 84) / 6
  const series = createMemo(() => groups().map(id => {
    const points = rows().filter(r => r.ttl_group === id && known(r.cache_hit_pct)).sort((a, b) => order(a) - order(b))
    return { id, points, path: points.map((r, i) => `${i && order(points[i - 1]) === order(r) - 1 ? 'L' : 'M'}${x(order(r))},${y(r.cache_hit_pct!)}`).join(' ') }
  }))
  return <><Choices label="Expiry curve buckets" value={mode()} pick={setMode} options={['By TTL ratio', 'By idle gap']} />
    <figure class={s.figure} ref={size.observe}><div class={s.axisLabel}>Weighted cache hit % ↑</div><svg viewBox={`0 0 ${size.width()} 250`} role="group" aria-label="Weighted cache hit by prior TTL and request gap">
      <For each={[0, 25, 50, 75, 100]}>{v => <><line class={s.gridLine} x1={x(0)} x2={x(6)} y1={y(v)} y2={y(v)} />
        <text x="38" y={y(v) + 4} text-anchor="end">{v}%</text></>}</For>
      <For each={ratio() ? ratioBins : gapBins}>{(bin, i) => <text x={x(i())} y={size.width() < 520 && i() % 2 ? 243 : 227} text-anchor="middle">{bin}</text>}</For>
      <Show when={ratio()}><line class={s.boundary} x1={x(3.5)} x2={x(3.5)} y1="31" y2={y(0)} />
        <text x={x(3.5)} y="23" text-anchor="middle">1.0× TTL</text></Show>
      <For each={series()}>{g => <><path d={g.path} stroke={categoryColor(g.id)} stroke-width="2.5" fill="none" />
        <For each={g.points}>{r => <Dot x={x(order(r))} y={y(r.cache_hit_pct!)} r={5} ink={categoryColor(g.id)}
          label={`${ttl(g.id)} · ${label(r)} · ${pct(r.cache_hit_pct)}`} detail={() => curveDetail(r)} run={() => openSession(p, r.top_sessions[0])} />}</For></>}</For>
    </svg><figcaption>{ratio() ? 'Request gap / previous request TTL' : 'Time between request starts'} · ordered buckets, not equal durations</figcaption></figure>
    <div class={s.key}><For each={series().filter(g => g.points.length)}>{g => <span><i style={{ background: categoryColor(g.id) }} />{ttl(g.id)}</span>}</For></div>
    <small class={s.note}>{ratio() ? 'Requests without a reported positive TTL cannot be normalized. Use idle gap to inspect them.' :
      'Includes unknown TTLs. Only positive gaps up to four hours within the same session and agent qualify.'} Missing observations are not joined.</small>
    <details class={s.disclosure}><summary>Inspect all {rows().length} buckets</summary><Rows rows={rows()}>{r =>
      <Mark label={`${ttl(r.ttl_group)} · ${label(r)}`} detail={() => curveDetail(r)} run={() => openSession(p, r.top_sessions[0])}>
        <b>{ttl(r.ttl_group)} · {label(r)}</b><span>{pct(r.cache_hit_pct)} hit · {num(r.requests)} requests</span></Mark>}</Rows></details></>
}
function tokenChange(before: Measure, after: Measure) {
  if (known(before) && known(after)) return `${compact(before)} → ${compact(after)} tokens`
  if (known(before)) return `${compact(before)} tokens before`
  if (known(after)) return `${compact(after)} tokens after`
  return ''
}
function eventMetric(r: Extract<CompactionRow, { row_type: 'event' }>) {
  return tokenChange(r.before_tokens, r.after_tokens) || [
    known(r.dropped_messages) && `${num(r.dropped_messages)} dropped messages`,
    known(r.preserved_messages) && `${num(r.preserved_messages)} preserved messages`,
  ].filter(Boolean).join(' · ') || (known(r.dropped_tokens) ? `${compact(r.dropped_tokens)} dropped tokens` : r.trigger)
}
function Compactions(p: LensProps & { rows: CompactionRow[] }) {
  const summaries = createMemo(() => p.rows.filter(r => r.row_type === 'summary'))
  const splits = createMemo(() => p.rows.filter(r => r.row_type === 'prefix_split'))
  const events = createMemo(() => p.rows.filter(r => r.row_type === 'event').sort((a, b) => (b.ts ?? 0) - (a.ts ?? 0)))
  const max = createMemo(() => Math.max(1, ...summaries().flatMap(r => [r.avg_before_tokens ?? 0, r.avg_after_tokens ?? 0])))
  const maxEvents = createMemo(() => Math.max(1, ...summaries().map(r => r.events)))
  return <><div class={s.equal}><div class={s.stack}><h3>Mean tokens · before → after</h3><Rows rows={summaries()}>{r =>
    <Mark label={`${r.kind} · ${r.tool}`} detail={() => ({ name: r.kind, badge: r.tool, sessions: r.top_sessions, metrics: [
      ['Events', num(r.events)], ['Sessions', num(r.sessions)], ['Mean before', num(r.avg_before_tokens)], ['Mean after', num(r.avg_after_tokens)],
      ['Mean drop', pct(r.avg_drop_pct)], ['Total dropped', num(r.total_dropped_tokens)]],
      facts: [['Before p50 / p90', `${num(r.p50_before_tokens)} / ${num(r.p90_before_tokens)}`]] })} run={() => openSession(p, r.top_sessions[0])}>
      <b>{r.kind} · {r.tool}</b><Show when={known(r.avg_before_tokens) && known(r.avg_after_tokens)}>
        <svg class={s.slope} viewBox="0 0 220 36" preserveAspectRatio="none" aria-hidden="true">
          <path d={`M1,${34 - 32 * r.avg_before_tokens! / max()} H70 L150,${34 - 32 * r.avg_after_tokens! / max()} H219`}
            stroke={color(0)} stroke-width="3" vector-effect="non-scaling-stroke" fill="none" /></svg></Show>
      <Show when={tokenChange(r.avg_before_tokens, r.avg_after_tokens)} fallback={<>
        <Track value={r.events} max={maxEvents()} ink={color(5)} /><span>{num(r.events)} events · {num(r.sessions)} sessions</span></>}>{change =>
        <span>{change()}{known(r.avg_drop_pct) ? ` · ${pct(r.avg_drop_pct)} drop` : ''}</span>}</Show></Mark>}</Rows></div>
    <div class={s.stack}><h3>Prefix / suffix & usage checkpoints</h3><Rows rows={splits()}>{r => {
      const ratio = known(r.p50_prefix_bytes) && known(r.p50_suffix_bytes) ? share(r.p50_prefix_bytes, r.p50_prefix_bytes + r.p50_suffix_bytes) : null
      return <Mark label={`${r.kind} · ${r.tool}`} detail={() => ({ name: r.kind, badge: r.tool, sessions: r.top_sessions, metrics: [
        ['Events', num(r.events)], ['Median prefix', bytes(r.p50_prefix_bytes)], ['Median suffix', bytes(r.p50_suffix_bytes)],
        ['Median cumulative usage checkpoint', aiu(r.p50_cumulative_credits)]], note: 'A cumulative checkpoint is neither incremental cost nor a cache hit rate.' })}
        run={() => openSession(p, r.top_sessions[0], 'v2')}><b>{r.kind} · {r.tool}</b>
        <Show when={r.kind === 'system_prompt_split'} fallback={<span>Median cumulative usage checkpoint: {aiu(r.p50_cumulative_credits)}</span>}>
          <Show when={known(ratio)}><span class={s.dualTrack}><i style={{ width: `${ratio}%` }} /></span></Show>
          <span>{bytes(r.p50_prefix_bytes)} prefix · {bytes(r.p50_suffix_bytes)} suffix (medians)</span></Show></Mark>
    }}</Rows></div></div>
    <h3>Recent compactions</h3><div class={`${s.cards} ${s.compactionCards}`}><Rows rows={events()}>{r =>
      <Mark label={`Open compaction in Flow · ${r.title || r.session_id}`} detail={() => ({ name: r.title || r.session_id, badge: r.kind,
        metrics: [['Before', num(r.before_tokens)], ['After', num(r.after_tokens)], ['Dropped tokens', num(r.dropped_tokens)],
          ['Dropped messages', num(r.dropped_messages)], ['Preserved messages', num(r.preserved_messages)]],
        facts: [['Trigger', r.trigger || '—'], ['Repository', r.repository || '—'], ['Time', iso(r.ts)]],
        actions: [{ label: 'Open session Flow', run: () => openSession(p, r, 'flow', r.ts) }] })} run={() => openSession(p, r, 'flow', r.ts)}>
        <small>{r.kind}{known(r.ts) ? ` · ${iso(r.ts)}` : ''}</small><b>{r.title || r.session_id}</b>
        <Show when={eventMetric(r)}>{metric => <span>{metric()}</span>}</Show><small>Flow →</small></Mark>}</Rows></div></>
}
export default function Cache(p: LensProps) {
  const expiry = insightRead(p, 'cache-expiry'), compaction = insightRead(p, 'compaction')
  return <><Panel title="TTL-normalized cache expiry curve" note="Compare observed cache reads after a gap against the lifetime reported by the preceding request.">
    <Results name="Cache expiry" read={expiry}><Curve {...p} rows={expiry.rows()} /></Results></Panel>
    <Panel title="Compaction & prefix split" note="Token reductions, prompt layout and cumulative usage checkpoints are separate measurements.">
      <Results name="Compaction" read={compaction}><Compactions {...p} rows={compaction.rows()} /></Results></Panel></>
}
