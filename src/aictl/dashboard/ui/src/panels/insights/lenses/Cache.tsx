import { createMemo, createSignal, For, Show } from 'solid-js'
import type { CacheExpiryRow, CompactionRow } from '../../../data/v2'
import { aiu, bytes, categoryColor, Choices, color, compact, createPlotWidth, Dot, insightRead, iso, known, Mark, num, openSession, Panel, pct, Results, Rows,
  share, Takeaway, Track, usd, type Detail, type LensProps, type Measure } from './studio'
import s from './Studio.module.css'

const ratioBins = ['<0.25×', '0.25–0.5×', '0.5–0.85×', '0.85–1×', '1–1.5×', '1.5–3×', '>3×']
const gapBins = ['<30s', '30s–2m', '2–5m', '5–15m', '15–30m', '30–60m', '1–4h']
const order = (r: CacheExpiryRow) => r.row_type === 'by_ratio' ? r.ratio_order : r.bucket_order
const label = (r: CacheExpiryRow) => r.row_type === 'by_ratio' ? r.ttl_ratio_bucket : r.gap_bucket
const ttl = (id: string) => id === 'unknown' ? 'Unknown TTL' : `${id} (${num(Number(id.slice(0, -1)) * 60)}s)`
const y = (v: number) => 194 - 1.56 * v
const weightedHit = (rows: CacheExpiryRow[]) => {
  let numSum = 0, den = 0
  for (const r of rows) {
    if (known(r.cache_hit_pct) && r.requests > 0) { numSum += r.cache_hit_pct * r.requests; den += r.requests }
  }
  return den > 0 ? numSum / den : null
}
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
  const ratioRows = createMemo(() => p.rows.filter(r => r.row_type === 'by_ratio'))
  const groups = createMemo(() => [...new Set(p.rows.map(r => r.ttl_group))].sort((a, b) => a === 'unknown' ? 1 : b === 'unknown' ? -1 : parseFloat(a) - parseFloat(b)))
  const size = createPlotWidth(), x = (n: number) => 46 + n * (size.width() - 74) / 6
  const bucketTotals = createMemo(() => {
    const totals = Array(7).fill(0) as number[]
    for (const r of rows()) { const idx = order(r); if (idx >= 0 && idx < 7) totals[idx] += r.requests }
    return totals
  })
  const maxBucketReqs = createMemo(() => Math.max(1, ...bucketTotals()))
  const maxPointReqs = createMemo(() => Math.max(1, ...rows().map(r => r.requests)))
  const series = createMemo(() => groups().map(id => {
    const points = rows().filter(r => r.ttl_group === id && known(r.cache_hit_pct)).sort((a, b) => order(a) - order(b))
    return { id, points, path: points.map((r, i) => `${i && order(points[i - 1]) === order(r) - 1 ? 'L' : 'M'}${x(order(r))},${y(r.cache_hit_pct!)}`).join(' ') }
  }))
  const insights = createMemo(() => {
    const rRows = ratioRows()
    const before = rRows.filter(r => r.ratio_order <= 3)
    const after = rRows.filter(r => r.ratio_order >= 4)
    const beforeHit = weightedHit(before), afterHit = weightedHit(after)
    const totalReqs = rRows.reduce((n, r) => n + r.requests, 0)
    const afterReqs = after.reduce((n, r) => n + r.requests, 0)
    const afterUsd = after.reduce((n, r) => n + (r.list_usd ?? 0), 0)
    // Detect early decay before 1.0x TTL (e.g. 30m TTL dropping well below 75% at 0.85-1x).
    const earlyDecay = groups().map(id => {
      const preEdge = rRows.find(r => r.ttl_group === id && r.ratio_order === 3 && known(r.cache_hit_pct))
      const first = rRows.find(r => r.ttl_group === id && r.ratio_order === 0 && known(r.cache_hit_pct))
      return preEdge ? { id, hit: preEdge.cache_hit_pct!, drop: first ? first.cache_hit_pct! - preEdge.cache_hit_pct! : 0, reqs: preEdge.requests } : null
    }).filter((x): x is { id: string; hit: number; drop: number; reqs: number } => !!x && x.hit < 75 && x.drop > 15)
      .sort((a, b) => a.hit - b.hit)[0]
    const tiers = groups().map(id => {
      const gRows = rows().filter(r => r.ttl_group === id)
      const gRatio = rRows.filter(r => r.ttl_group === id)
      const reqs = gRows.reduce((n, r) => n + r.requests, 0)
      const spend = gRows.reduce((n, r) => n + (r.list_usd ?? 0), 0)
      const pre = weightedHit(gRatio.filter(r => r.ratio_order <= 3))
      const edge = gRatio.find(r => r.ratio_order === 3)?.cache_hit_pct ?? null
      const post = weightedHit(gRatio.filter(r => r.ratio_order >= 4))
      const overall = weightedHit(gRows)
      const top = gRows.flatMap(r => r.top_sessions ?? [])[0]
      return { id, reqs, spend, pre, edge, post, overall, top, sample: gRows[0] }
    }).filter(t => t.reqs > 0)
    return { beforeHit, afterHit, totalReqs, afterReqs, afterUsd, earlyDecay, tiers }
  })
  const showPointLabel = (r: CacheExpiryRow) => {
    const idx = order(r)
    return idx === 0 || idx === 3 || idx === 4
  }
  return <>
    <Show when={ratioRows().length > 0}>
      <div class={s.takeaways}>
        <Show when={insights().earlyDecay} fallback={
          <Takeaway label="Pre-expiry hit (< 1.0× TTL)" value={pct(insights().beforeHit)} tone={known(insights().beforeHit) && insights().beforeHit! >= 85 ? 'success' : undefined}
            detail={`Weighted cache hit before advertised TTL expires (${num(insights().totalReqs - insights().afterReqs)} requests)`} />
        }>{ed => <Takeaway label="Early decay before expiry" value={`${ed().id} drops to ${pct(ed().hit)}`} tone="warning"
          detail={`At 0.85–1× TTL (${num(ed().reqs)} reqs), ${ttl(ed().id)} loses ${Math.round(ed().drop)} pts before its advertised TTL expires`} />}</Show>
        <Takeaway label="Post-expiry hit (≥ 1.0× TTL)" value={pct(insights().afterHit)} tone={known(insights().afterHit) && insights().afterHit! < 35 ? 'danger' : undefined}
          detail={`${num(insights().afterReqs)} requests (${pct(share(insights().afterReqs, insights().totalReqs))}) arrive after cache expiry`} />
        <Takeaway label="Post-expiry list spend" value={usd(insights().afterUsd)}
          detail={`List-price spend on ${num(insights().afterReqs)} requests crossing the 1.0× TTL cliff`} />
      </div>
    </Show>
    <div class={s.controls}>
      <div class={s.controlGroup}><span class={s.controlTag}>X</span><Choices label="Expiry curve buckets" value={mode()} pick={setMode} options={['By TTL ratio', 'By idle gap']} /></div>
    </div>
    <div class={s.plotStage}>
      <div class={s.plotMain}>
        <figure class={s.figure} ref={size.observe}><div class={s.axisLabel}>Weighted cache hit % ↑ (bars = request volume)</div>
          <svg viewBox={`0 0 ${size.width()} 240`} role="group" aria-label="Weighted cache hit by prior TTL and request gap">
            <Show when={ratio()}><rect class={s.expiryZone} x={x(3.5)} y="26" width={Math.max(0, x(6) + 18 - x(3.5))} height={y(0) - 26} /></Show>
            <For each={[0, 25, 50, 75, 100]}>{v => <><line class={s.gridLine} x1={x(0)} x2={x(6)} y1={y(v)} y2={y(v)} />
              <text x="38" y={y(v) + 4} text-anchor="end">{v}%</text></>}</For>
            <For each={bucketTotals()}>{(cnt, i) => {
              const barH = cnt > 0 ? Math.max(3, 52 * cnt / maxBucketReqs()) : 0
              const bw = Math.max(12, Math.min(34, (size.width() - 74) / 11))
              return <rect class={s.volumeBar} x={x(i()) - bw / 2} y={y(0) - barH} width={bw} height={barH} rx="2" />
            }}</For>
            <For each={ratio() ? ratioBins : gapBins}>{(bin, i) => <text x={x(i())} y={size.width() < 520 && i() % 2 ? 232 : 217} text-anchor="middle">{bin}</text>}</For>
            <Show when={ratio()}><line class={s.boundary} x1={x(3.5)} x2={x(3.5)} y1="26" y2={y(0)} />
              <text x={x(3.5)} y="18" text-anchor="middle">1.0× TTL</text>
              <text class={s.quadrantLabel} x={x(6)} y="38" text-anchor="end">Expired zone →</text></Show>
            <For each={series()}>{g => <><path d={g.path} stroke={categoryColor(g.id)} stroke-width="2.25" fill="none" />
              <For each={g.points}>{r => {
                const rad = Math.max(4, Math.min(7.5, 3.5 + 4 * Math.sqrt(r.requests / maxPointReqs())))
                // When multiple TTL series occupy the same bucket, place the higher value above and lower value below.
                const peers = series().map(s => s.points.find(pt => order(pt) === order(r))).filter((pt): pt is CacheExpiryRow => !!pt && known(pt.cache_hit_pct))
                const isLower = peers.length > 1 && peers.some(pt => pt !== r && pt.cache_hit_pct! > r.cache_hit_pct!)
                const dy = isLower ? rad + 12 : -rad - 5
                const py = Math.max(32, Math.min(y(0) - 4, y(r.cache_hit_pct!) + dy))
                return <><Dot x={x(order(r))} y={y(r.cache_hit_pct!)} r={rad} ink={categoryColor(g.id)}
                  label={`${ttl(g.id)} · ${label(r)} · ${pct(r.cache_hit_pct)}`} detail={() => curveDetail(r)} run={() => openSession(p, r.top_sessions[0])} />
                  <Show when={showPointLabel(r)}><text class={s.pointValue} x={x(order(r))} y={py} text-anchor="middle">{Math.round(r.cache_hit_pct!)}%</text></Show></>
              }}</For></>}</For>
          </svg><figcaption>{ratio() ? 'Request gap / previous request TTL · ordered buckets, not equal durations' : 'Time between request starts · ordered buckets, not equal durations'}</figcaption></figure>
        <div class={s.key}><For each={series().filter(g => g.points.length)}>{g => <span><i style={{ background: categoryColor(g.id) }} />{ttl(g.id)}</span>}</For></div>
        <small class={s.note}>{ratio() ? 'Requests without a reported positive TTL cannot be normalized; switch to By idle gap to inspect them.' :
          'Includes unknown TTLs. Only positive gaps up to 4 hours within the same session and agent qualify.'} Missing observations are not joined.</small>
        <details class={s.disclosure}><summary>Inspect all {rows().length} buckets</summary><Rows rows={rows()}>{r =>
          <Mark label={`${ttl(r.ttl_group)} · ${label(r)}`} detail={() => curveDetail(r)} run={() => openSession(p, r.top_sessions[0])}>
            <b>{ttl(r.ttl_group)} · {label(r)}</b><span>{pct(r.cache_hit_pct)} hit · {num(r.requests)} requests · {usd(r.list_usd)}</span></Mark>}</Rows></details>
      </div>
      <aside class={s.plotRail} aria-label="Cache breakdown by TTL tier">
        <h3>By TTL tier</h3>
        <For each={insights().tiers}>{t => <Mark label={`Inspect ${ttl(t.id)}`} detail={() => curveDetail(t.sample)} run={() => openSession(p, t.top)}>
          <div class={s.rowHead}><b><span class={s.key}><i style={{ background: categoryColor(t.id) }} />{ttl(t.id)}</span></b>
            <span class={s.pill}>{num(t.reqs)} reqs</span></div>
          <Show when={known(t.pre) || known(t.post)} fallback={<small>Overall hit: {pct(t.overall)} · {usd(t.spend)}</small>}>
            <small>Before 1×: <b>{pct(t.pre)}</b> · At 0.85–1×: <b>{pct(t.edge)}</b> · After 1×: <b>{pct(t.post)}</b></small>
            <small>List spend: {usd(t.spend)}</small>
          </Show>
        </Mark>}</For>
      </aside>
    </div></>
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
  return <div class={s.compactionStage}><div class={s.stack}><h3>Mean tokens · before → after</h3><Rows rows={summaries()}>{r =>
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
    }}</Rows></div>
    <div class={s.compactionRecent}><h3>Recent compactions</h3><div class={`${s.cards} ${s.compactionCards}`}><Rows rows={events()}>{r =>
      <Mark label={`Open compaction in Flow · ${r.title || r.session_id}`} detail={() => ({ name: r.title || r.session_id, badge: r.kind,
        metrics: [['Before', num(r.before_tokens)], ['After', num(r.after_tokens)], ['Dropped tokens', num(r.dropped_tokens)],
          ['Dropped messages', num(r.dropped_messages)], ['Preserved messages', num(r.preserved_messages)]],
        facts: [['Trigger', r.trigger || '—'], ['Repository', r.repository || '—'], ['Time', iso(r.ts)]],
        actions: [{ label: 'Open session Flow', run: () => openSession(p, r, 'flow', r.ts) }] })} run={() => openSession(p, r, 'flow', r.ts)}>
        <small>{r.kind}{known(r.ts) ? ` · ${iso(r.ts)}` : ''}</small><b>{r.title || r.session_id}</b>
        <Show when={eventMetric(r)}>{metric => <span>{metric()}</span>}</Show><small>Flow →</small></Mark>}</Rows></div></div></div>
}
export default function Cache(p: LensProps) {
  const expiry = insightRead(p, 'cache-expiry'), compaction = insightRead(p, 'compaction')
  return <><Panel title="TTL-normalized cache expiry curve" note="Do prompt caches survive until their advertised TTL, or decay early? Points right of 1.0× TTL arrived after the reported lifetime expired.">
    <Results name="Cache expiry" read={expiry}><Curve {...p} rows={expiry.rows()} /></Results></Panel>
    <Panel title="Compaction & prefix split" note="Token reductions, prompt layout and cumulative usage checkpoints are separate measurements.">
      <Results name="Compaction" read={compaction}><Compactions {...p} rows={compaction.rows()} /></Results></Panel></>
}
