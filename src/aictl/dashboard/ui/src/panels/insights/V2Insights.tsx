import { createMemo, createSignal, For, Show } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { canonicalModelId, periodLabel } from '../../data/filters'
import { fmtCredits, qualifySessionId, type V2FusionDailyRow, type V2HooksDailyRow, type V2LatencyRow,
  type V2LineageRow, type V2ModelEfficiencyRow, type V2NodeOverviewRow, type V2PatternRow, type V2RepoActivityRow } from '../../data/v2'
import { fmtLines, fmtMoney, fmtMs, fmtNum, fmtPct, stampSec, tailPath } from '../../design/format'
import { nodePatch } from '../../shell/links'
import { colourSlots, seriesToken } from '../../ui/seriesColours'
import type { PanelContext } from '../types'
import { V2HoverCard, V2LatencyTrack, V2LineageGraph, V2SegmentedBar, V2Sparkline, V2StateBanner } from '../v2/V2Visuals'
import s from '../v2/v2Panels.module.css'
import { Name, opens } from './charts/Open'
import type { CardProps } from './InsightCard'
import { createTelemetryRead, createTelemetryScope, insightView, patternGroups, patternInfo } from './views'

type Read<T> = ReturnType<typeof createTelemetryRead<T>>
type MachineProps = { ctx: PanelContext }
const key = (...parts: string[]) => JSON.stringify(parts)
const ratio = (a: number | null, b: number | null) => a != null && b != null && b > 0 ? 100 * a / b : null
const modelColors = (names: string[]) => colourSlots('model', names).map((slot, i) => `var(${seriesToken(slot, i)})`)
const time = (ts: number | string | null | undefined) => typeof ts === 'number' ? stampSec(ts) : ts || 'Not reported'
function byGroup<T>(rows: readonly T[], group: (row: T) => string) {
  const groups = new Map<string, T[]>()
  for (const row of rows) {
    const id = group(row), found = groups.get(id)
    if (found) found.push(row)
    else groups.set(id, [row])
  }
  return [...groups.values()]
}
function Section(props: { index: string; title: string; note: string; children: JSX.Element }) {
  return <section class={s.section}><header class={s.sectionHead}><div>
    <span class={s.v2Eyebrow}>{props.index} / Fleet intelligence</span><h2 class={s.sectionTitle}>{props.title}</h2>
  </div><span class={s.muted}>{props.note}</span></header>{props.children}</section>
}
function Results<T>(props: { read: Read<T>; name: string; children: JSX.Element }) {
  return <Show when={props.read.rows().length} fallback={<V2StateBanner {...props.read.banner(props.name)} />}>{props.children}</Show>
}
function Choice(props: { label: string; selected: boolean; pick: () => void }) {
  return <button type="button" class={s.v2NodePill} aria-pressed={props.selected ? 'true' : 'false'} onClick={() => props.pick()}>{props.label}</button>
}
function More(props: { total: number; shown: number; add: () => void }) {
  return <Show when={props.shown < props.total}><button type="button" class={s.v2Button} onClick={() => props.add()}>
    Show more · {fmtNum(props.shown)} of {fmtNum(props.total)}</button></Show>
}
function MachineCard(props: MachineProps & { row: V2NodeOverviewRow; scale: number }) {
  const n = () => props.row
  const models = createMemo(() => {
    const top = n().top_models ?? [], colors = modelColors(top.map(m => m.model))
    return top.map((m, i) => ({ id: m.model, label: m.model, value: m.calls, color: colors[i],
      detail: 'Requests · click to filter this view', onClick: () => opens(props.ctx).model(m.model)?.run() }))
  })
  return <article class={s.v2NodeCard} data-stale={n().stale}>
    <header class={s.sectionHead}><button type="button" class={s.v2TextButton} title={`Scope dashboard to ${n().node_id}`}
      onClick={() => props.ctx.navigate(nodePatch(n().node_id))}><strong>{n().node_id}</strong> →</button>
      <span class={s.v2StatusRibbon}>
        <Show when={n().inflight > 0}><i class={s.v2LiveDot} />{fmtNum(n().inflight)} in flight · </Show>
        {n().stale ? 'Stale' : n().heartbeat_state || 'Active'} · {n().version || 'No version'}
      </span></header>
    <div class={s.pills}><For each={n().clients ?? []}>{name => <span class={s.v2ClientChip}>{name}</span>}</For></div>
    <dl class={s.v2Facts}>
      <dt>Sessions / requests</dt><dd>{fmtNum(n().sessions)} / {fmtNum(n().calls)}</dd>
      <dt>AI credits</dt><dd>{fmtCredits(n().ai_credits, n().nano_aiu)}</dd>
      <dt>Billed USD</dt><dd>{fmtMoney(n().billed_usd)}</dd>
      <dt>Estimated list USD</dt><dd>{fmtMoney(n().list_usd)}</dd>
      <dt>Thinking tokens / blocks</dt><dd>{fmtNum(n().thinking_tokens)} / {fmtNum(n().blocks)}</dd>
    </dl>
    <Show when={models().length}><span class={s.v2Eyebrow}>Top models · request mix</span>
      <V2SegmentedBar segments={models()} total={n().calls} height={9} /></Show>
    <V2LatencyTrack label="TTFT" sublabel={`p50 ${fmtMs(n().ttft_p50_ms)}`} p50={n().ttft_p50_ms} p90={null}
      p95={n().ttft_p95_ms} maxScale={props.scale} sampleCount={n().ttft_samples} coverage={ratio(n().ttft_samples, n().calls)} />
    <div class={s.pills}><For each={[
      ['Request err', n().error_pct], ['Hook fail', n().hook_failure_pct], ['Permission denial', n().denial_pct],
    ] as const}>{([label, v]) => <span class={`${s.pill} ${v != null && v > 0 ? s.warn : ''}`}>{label} {fmtPct(v)}</span>}</For></div>
  </article>
}

function FleetSignal(props: MachineProps & { row: V2PatternRow }) {
  const r = () => props.row
  const [expanded, expand] = createSignal(false)
  const name = () => patternInfo(r().family)
  const sessions = createMemo(() => [...r().top_sessions ?? []].sort((a, b) => b.affected - a.affected))
  const severity = () => r().failures > 0 ? s.v2SeverityHigh : (r().max_in_session ?? 0) > 1 ? s.v2SeverityMed : s.v2SeverityInfo
  return <div class={`${s.v2PatternCard} ${severity()}`}>
    <V2HoverCard title={`${name()[0]} · ${r().facet}`} onClick={() => expand(v => !v)}
      label={`${expanded() ? 'Collapse' : 'Expand'} affected sessions for ${name()[0]}, ${r().facet}`}
      detail={<dl class={s.v2Facts}><dt>Observations / affected</dt><dd>{fmtNum(r().observations)} / {fmtNum(r().affected)}</dd>
        <dt>Failures / decisions</dt><dd>{fmtNum(r().failures)} / {fmtNum(r().decided)}</dd>
        <dt>p50 / p95</dt><dd>{fmtMs(r().p50_ms)} / {fmtMs(r().p95_ms)}</dd>
        <dt>Repeating sessions</dt><dd>{fmtNum(r().repeating_sessions)}</dd>
        <dt>Top example</dt><dd>{time(sessions()[0]?.example_ts)}</dd></dl>}>
      <div class={s.v2Eyebrow}>Across sessions</div><strong>{name()[0]}</strong>
      <div class={s.muted} style={{ 'overflow-wrap': 'anywhere' }}>{r().facet || 'All facets'}</div>
      <div><b class={s.v2Mono} style={{ 'font-size': '1.45rem' }}>{fmtNum(r().affected)}</b> occurrences</div>
      <div class={s.muted}>{fmtNum(r().sessions)} sessions · {fmtNum(r().nodes)} machines</div>
      <div class={s.pills}><span class={s.v2RepeatBadge}>{fmtNum(r().max_in_session)}× peak in one session</span>
        <Show when={r().failure_pct != null} fallback={<Show when={r().p95_ms != null}><span class={s.pill}>p95 {fmtMs(r().p95_ms)}</span></Show>}>
          <span class={s.pill}>{fmtPct(r().failure_pct)} failed</span></Show></div>
      <small class={s.v2Eyebrow}>{expanded() ? '− Hide' : '+ Inspect'} ranked sessions</small>
    </V2HoverCard>
    <V2Sparkline values={r().spark ?? []} label="Occurrences in twelve equal time bins" color="var(--severity)" height={28} />
    <Show when={expanded()}><div aria-label="Ranked affected sessions"><For each={sessions()} fallback={<span class={s.muted}>No session IDs supplied.</span>}>{(t, i) =>
      <button type="button" class={`${s.v2Button} ${s.v2TopSession}`} style={{ width: '100%', 'text-align': 'start', 'overflow-wrap': 'anywhere' }}
        title={`${time(t.example_ts)} · ${JSON.stringify(t.detail ?? {})}`}
        onClick={() => props.ctx.openAgent(qualifySessionId(t.session_id, t.node_id), name()[2])}>
        <span>{i() + 1}. {t.session_id}<br /><small>{t.node_id}</small></span><b>{fmtNum(t.affected)}×</b>
      </button>}</For></div></Show>
  </div>
}

const modes = ['All Signals', 'Fleet Patterns', 'Repeating In-Session'] as const
function PatternRadar(props: MachineProps & { rows: V2PatternRow[] }) {
  const [mode, setMode] = createSignal<typeof modes[number]>('All Signals'), [family, setFamily] = createSignal('')
  const [limit, setLimit] = createSignal(6), [repeatLimit, setRepeatLimit] = createSignal(6)
  const groups = [...new Set(Object.values(patternGroups).map(v => v[1]))]
  const filtered = createMemo(() => props.rows.filter(r => !family() || patternInfo(r.family)[1] === family()))
  const fleet = createMemo(() => filtered().filter(r => r.row_type === 'fleet').sort((a, b) => b.affected - a.affected))
  const repeats = createMemo(() => byGroup(filtered().filter(r => r.row_type === 'session' && r.affected >= 2)
    .sort((a, b) => b.affected - a.affected), r => key(r.node_id, r.session_id)))
  return <>
    <div class={s.pills} role="group" aria-label="Pattern scope"><For each={modes}>{m =>
      <Choice label={m} selected={mode() === m} pick={() => setMode(m)} />}</For></div>
    <div class={s.pills} role="group" aria-label="Pattern family"><Choice label="All families" selected={!family()} pick={() => setFamily('')} />
      <For each={groups}>{g => <Choice label={g} selected={family() === g} pick={() => setFamily(f => f === g ? '' : g)} />}</For></div>
    <Show when={mode() !== 'Repeating In-Session'}>
      <div class={s.v2Eyebrow}>Fleet patterns · {fleet().length} facets</div>
      <div class={s.v2PatternGrid}><For each={fleet().slice(0, limit())} fallback={<span class={s.empty}>No fleet patterns match.</span>}>{r =>
        <FleetSignal row={r} ctx={props.ctx} />}</For></div><More total={fleet().length} shown={limit()} add={() => setLimit(n => n + 6)} />
    </Show>
    <Show when={mode() !== 'Fleet Patterns'}>
      <div class={s.v2Eyebrow}>Repeating in-session · {repeats().length} sessions</div>
      <div class={s.v2PatternGrid}><For each={repeats().slice(0, repeatLimit())} fallback={<span class={s.empty}>No session repeated a matching signal.</span>}>{group =>
        <article class={`${s.v2PatternCard} ${s.v2SeverityMed}`}><div class={s.pills}><span class={s.v2ClientChip}>{group[0].node_id}</span>
          <strong class={s.mono} style={{ 'overflow-wrap': 'anywhere' }}>{group[0].session_id}</strong></div>
          <For each={group}>{r => <V2HoverCard class={s.v2NodePill} title={r.facet || r.family}
            detail={`${time(r.example_ts)} · ${r.example_id || 'No example ID'} · ${JSON.stringify(r.detail ?? {})}`}
            onClick={() => props.ctx.openAgent(qualifySessionId(r.session_id, r.node_id), patternInfo(r.family)[2])}>
            <span><b>{fmtNum(r.affected)}× {patternInfo(r.family)[0]}</b> · {r.facet}<br /><small>Example {time(r.example_ts)}</small></span> →
          </V2HoverCard>}</For>
        </article>}</For></div><More total={repeats().length} shown={repeatLimit()} add={() => setRepeatLimit(n => n + 6)} />
    </Show>
  </>
}

const percentile = {
  TTFT: (r: V2LatencyRow) => [r.percentile_ttft_ms_50, r.percentile_ttft_ms_90, r.percentile_ttft_ms_95, r.percentile_ttft_ms_99, r.ttft_n] as const,
  'Inter-Token (ITL)': (r: V2LatencyRow) => [r.percentile_inter_token_latency_ms_50, r.percentile_inter_token_latency_ms_90, r.percentile_inter_token_latency_ms_95, null, r.itl_n] as const,
  'Total Duration': (r: V2LatencyRow) => [r.percentile_duration_ms_50, r.percentile_duration_ms_90, r.percentile_duration_ms_95, null, r.duration_n] as const,
}
const latencyKey = (r: V2LatencyRow) => key(r.model, r.effort, r.tool, r.node_id)
function LatencyMatrix(props: MachineProps & { rows: V2LatencyRow[] }) {
  const [metric, setMetric] = createSignal<keyof typeof percentile>('TTFT'), [limit, setLimit] = createSignal(8)
  const summaries = createMemo(() => props.rows.filter(r => r.row_type === 'summary').sort((a, b) => (b.calls ?? 0) - (a.calls ?? 0)))
  const trends = createMemo(() => new Map(props.rows.filter(r => r.row_type === 'trend').map(r => [latencyKey(r), r])))
  const visible = createMemo(() => summaries().slice(0, limit()))
  const scale = createMemo(() => Math.max(0, ...visible().map(r => { const p = percentile[metric()](r); return p[3] ?? p[2] ?? 0 })))
  return <>
    <div class={s.pills} role="group" aria-label="Latency metric"><For each={Object.keys(percentile) as (keyof typeof percentile)[]}>{m =>
      <Choice label={m} selected={metric() === m} pick={() => setMetric(m)} />}</For>
      <span class={s.muted}>Shared scale: 0–{fmtMs(scale())}. Trend is TTFT p95; red marks require ≥5 samples.</span></div>
    <For each={visible()} fallback={<span class={s.empty}>No latency groups match these filters.</span>}>{r => {
      const p = () => percentile[metric()](r), trend = () => trends().get(latencyKey(r))
      const counts = () => `TTFT ${fmtNum(r.ttft_n)} · ITL ${fmtNum(r.itl_n)} · duration ${fmtNum(r.duration_n)} samples · ${fmtNum(r.calls)} calls`
      return <div class={`${s.v2Card} ${s.section}`}>
        <div class={s.pills}><Name text={r.model || 'No model'} open={opens(props.ctx).model(r.model)} />
          <Name text={r.tool || 'No tool'} open={opens(props.ctx).product(r.tool, r.tool)} /><span class={s.v2ClientChip}>{r.effort || 'Unspecified effort'}</span>
          <span class={s.v2ClientChip}>{r.node_id}</span></div>
        <div class={s.pills}><div style={{ flex: '1 1 17rem', 'min-width': 0 }} title={counts()}>
          <V2LatencyTrack label={metric()} sublabel={`${fmtNum(p()[4])} samples / ${fmtNum(r.calls)} calls`} p50={p()[0]} p90={p()[1]} p95={p()[2]}
            p99={p()[3]} maxScale={scale()} sampleCount={p()[4]} coverage={ratio(p()[4], r.calls)} />
        </div><div><small class={s.v2Eyebrow}>TTFT p95 · ms</small>
          <V2Sparkline values={trend()?.p95 ?? []} width={116} height={28} label={`TTFT p95 in milliseconds: ${r.model}, ${r.effort}, ${r.node_id}`}
            anomalyFlags={trend()?.anomalies?.map((a, i) => a === 1 && (trend()?.n?.[i] ?? 0) >= 5 ? 1 : 0)}
            labels={trend()?.n?.map((n, i) => `${trend()?.axis_start_s != null && trend()?.step_s != null ? stampSec(trend()!.axis_start_s! + i * trend()!.step_s!) : `Bin ${i + 1}`} · ${n} samples`)} />
        </div></div><small class={s.muted}>{counts()}{metric() === 'TTFT' ? '' : ' · p99 not reported for this metric'}</small>
      </div>
    }}</For><More total={summaries().length} shown={limit()} add={() => setLimit(n => n + 8)} />
  </>
}

function sum<T>(rows: readonly T[], get: (r: T) => number | null | undefined) {
  let total = 0
  for (const r of rows) {
    const v = get(r)
    if (v == null || !Number.isFinite(v)) return null
    total += v
  }
  return total
}
function Efficiency(props: MachineProps & { rows: V2ModelEfficiencyRow[] }) {
  const models = createMemo(() => {
    const groups = byGroup(props.rows, r => r.model || '')
    const colors = modelColors(groups.map(g => g[0].model || ''))
    return groups.map((group, i) => {
      const id = group[0].model || '', calls = sum(group, r => r.calls)
      const credits = sum(group, r => r.nano_aiu != null ? r.nano_aiu / 1e9 : r.ai_credits)
      const input = sum(group, r => r.input_tokens == null || r.cache_read_tokens == null || r.cache_creation_tokens == null ? null :
        r.input_tokens + r.cache_read_tokens + r.cache_creation_tokens)
      return { id, label: id || 'No model', calls, credits, color: colors[i],
        cache: ratio(sum(group, r => r.cache_read_tokens), input), thinking: ratio(sum(group, r => r.thinking_tokens), sum(group, r => r.output_tokens)),
        errors: ratio(sum(group, r => r.errors), calls), onClick: id ? () => opens(props.ctx).model(id)?.run() : undefined }
    }).sort((a, b) => (b.calls ?? 0) - (a.calls ?? 0))
  })
  const bars = (field: 'credits' | 'calls') => models().flatMap(m => m[field] == null ? [] : [{
    ...m, value: m[field], detail: field === 'credits' ? `${fmtCredits(m.credits)} · ${fmtNum(m.calls)} requests` : `${fmtNum(m.calls)} requests · ${fmtCredits(m.credits)}`,
  }])
  return <Show when={models().length} fallback={<span class={s.empty}>No returned model groups match.</span>}>
    <span class={s.v2Eyebrow}>AI credits · AIU</span><V2SegmentedBar segments={bars('credits')} showLegend={false} />
    <span class={s.v2Eyebrow}>Requests · calls</span><V2SegmentedBar segments={bars('calls')} showLegend={false} />
    <div class={s.pills}><For each={models()}>{m => <V2HoverCard class={s.v2LegendPill} title={m.label} onClick={m.onClick}
      detail={`${fmtCredits(m.credits)} · ${fmtNum(m.calls)} calls. Cache: read / (input + cache read + cache write). Thinking: thinking / output tokens.`}>
      <i style={{ background: m.color }} /><span><b>{m.label}</b> · {fmtCredits(m.credits)}<br />
        Cache hit {fmtPct(m.cache)} · thinking {fmtPct(m.thinking)} · errors {fmtPct(m.errors)}</span>
    </V2HoverCard>}</For></div>
  </Show>
}

function Routing(props: { rows: V2FusionDailyRow[] }) {
  const [limit, setLimit] = createSignal(5)
  const flows = createMemo(() => byGroup(props.rows, r => key(r.primary_model || '', r.final_source_model || ''))
    .map(g => ({ first: g[0], runs: sum(g, r => r.runs), degraded: sum(g, r => r.degraded),
      outcomes: byGroup(g, r => r.outcome || '').flatMap(part => {
        const label = part[0].outcome || 'Unspecified outcome', value = sum(part, r => r.runs)
        const color = label === 'completed' ? 'var(--color-success)' : /fail|error/i.test(label) ? 'var(--color-danger)' :
          /degrad|fallback/i.test(label) ? 'var(--color-warning)' : 'var(--color-accent)'
        return value == null ? [] : [{ id: label, label, value, color,
          detail: `${fmtNum(sum(part, r => r.degraded))} degraded runs · ${fmtCredits(sum(part, r => r.ai_credits))}` }]
      }),
    })).sort((a, b) => (b.runs ?? 0) - (a.runs ?? 0)))
  return <><For each={flows().slice(0, limit())} fallback={<span class={s.empty}>No matching routes.</span>}>{f => <div class={s.section}>
    <strong>{f.first.primary_model || 'Unknown primary'} → {f.first.final_source_model || 'Unknown final'}</strong>
    <div class={s.v2Eyebrow}>{fmtNum(f.runs)} runs · by outcome</div><V2SegmentedBar segments={f.outcomes} height={8} />
    <Show when={f.degraded != null && f.runs != null}><span class={s.muted}>{fmtNum(f.degraded)} degraded · {fmtPct(ratio(f.degraded, f.runs))}</span>
      <V2SegmentedBar height={6} showLegend={false} segments={[
        { id: 'degraded', label: 'Degraded runs', value: f.degraded!, color: 'var(--color-warning)' },
        { id: 'other', label: 'Not degraded', value: f.runs! - f.degraded!, color: 'var(--color-success)' },
      ]} /></Show>
  </div>}</For><More total={flows().length} shown={limit()} add={() => setLimit(n => n + 5)} /></>
}
function HookHealth(props: { rows: V2HooksDailyRow[] }) {
  const [limit, setLimit] = createSignal(5)
  const rows = createMemo(() => [...props.rows].sort((a, b) => (b.failures ?? 0) - (a.failures ?? 0) || (b.runs ?? 0) - (a.runs ?? 0)))
  const maxMs = createMemo(() => Math.max(1, ...rows().map(r => r.avg_duration_ms ?? 0)))
  return <><For each={rows().slice(0, limit())} fallback={<span class={s.empty}>No matching hooks.</span>}>{r => <div class={s.section}>
    <div><strong>{r.hook_type || 'Unspecified hook'}</strong> · {r.tool} · {r.source}</div>
    <span class={s.muted}>{fmtNum(r.runs)} runs · {fmtPct(r.failure_pct)} failed · mean {fmtMs(r.avg_duration_ms)}</span>
    <Show when={r.runs != null && r.failures != null}><V2SegmentedBar showLegend={false} height={7} segments={[
      { id: 'failed', label: 'Hook failures', value: r.failures!, color: 'var(--color-danger)' },
      { id: 'other', label: 'Other runs', value: r.runs! - r.failures!, color: 'var(--color-success)' },
    ]} /></Show>
    <Show when={r.avg_duration_ms != null}><meter min={0} max={maxMs()} value={r.avg_duration_ms!}
      style={{ width: '100%' }} aria-label={`${r.hook_type} mean latency in milliseconds`} title={`Shared latency scale: 0–${fmtMs(maxMs())}`} /></Show>
  </div>}</For><More total={rows().length} shown={limit()} add={() => setLimit(n => n + 5)} /></>
}
function RepoTimeline(props: MachineProps & { rows: V2RepoActivityRow[] }) {
  const [limit, setLimit] = createSignal(8)
  const summary = createMemo(() => props.rows.filter(r => r.row_type === 'summary').sort((a, b) => (b.last_ts ?? 0) - (a.last_ts ?? 0)))
  const events = createMemo(() => props.rows.filter(r => r.row_type === 'event').sort((a, b) => (b.ts ?? 0) - (a.ts ?? 0)))
  const [showTotals, setShowTotals] = createSignal(false)
  const totals = () => showTotals() || !events().length
  const rows = () => totals() ? summary() : events()
  return <><div class={s.pills}><Choice label={`Recent events · ${events().length}`} selected={!totals()} pick={() => setShowTotals(false)} />
    <Choice label={`Session totals · ${summary().length}`} selected={totals()} pick={() => setShowTotals(true)} /></div>
    <ol class={s.section} style={{ 'list-style': 'none', margin: 0, padding: '0 0 0 .85rem', 'border-inline-start': '2px solid var(--color-border)' }}>
      <For each={rows().slice(0, limit())} fallback={<li class={s.empty}>No matching repository activity.</li>}>{r => <li class={s.pills}>
        <time class={s.v2Eyebrow}>{stampSec(r.ts ?? r.last_ts)}</time><strong title={r.repo}>{tailPath(r.repo, 1) || 'Unknown repo'}</strong>
        <span class={s.v2ClientChip}>{r.node_id}</span><Show when={r.git_branch}><span class={s.pill}>⑂ {r.git_branch}</span></Show>
        <Show when={r.row_type === 'summary'} fallback={<>
          <Show when={r.event_kind === 'head'} fallback={<span title={r.path}>{r.action} {tailPath(r.path, 2)} · {fmtLines(r.lines_added, r.lines_removed)}</span>}>
            <span class={`${s.pill} ${s.mono}`} title={`${r.old_sha} → ${r.new_sha}\n${r.message}`}>HEAD {r.old_sha?.slice(0, 7) || '?'} → {r.new_sha?.slice(0, 7) || '?'}</span>
          </Show><span class={s.pill}>{r.attribution_confidence || 'No confidence reported'}</span>
        </>}><span>{fmtNum(r.files_changed)} files · {fmtLines(r.lines_added, r.lines_removed)} · {fmtNum(r.head_moves)} HEAD moves</span></Show>
        <Show when={r.session_id} fallback={<small class={s.muted}>No attributed session</small>}>
          <button type="button" class={s.v2TextButton} title={r.session_id}
            onClick={() => props.ctx.openAgent(qualifySessionId(r.session_id, r.node_id), 'changes')}>{r.title || r.session_id} →</button>
        </Show>
      </li>}</For>
    </ol><More total={rows().length} shown={limit()} add={() => setLimit(n => n + 8)} /></>
}

export default function V2Insights(props: CardProps) {
  const scope = createTelemetryScope(() => props.ctx)
  return <Show when={scope.ready()} fallback={<V2StateBanner {...scope.banner()} />}>
    <FleetInsights ctx={props.ctx} since={props.since} until={props.until} node={scope.node()} />
  </Show>
}

function FleetInsights(props: CardProps & { node?: string }) {
  const view = insightView('v2')
  const node = () => props.node
  const tools = () => props.ctx.tools(), model = () => props.ctx.filters().model
  const matchesTool = (tool?: string) => tools() == null || tools()!.includes(tool || '')
  const matchesModel = (m?: string) => model() === 'all' || canonicalModelId(m) === canonicalModelId(model())
  const scope = createMemo(() => ({ since: props.since, until: props.until, node: node() }))
  const rev = () => props.ctx.revision()
  const nodes = createTelemetryRead<V2NodeOverviewRow>('/api/v2/nodes', scope, rev)
  const patterns = createTelemetryRead<V2PatternRow>('/api/v2/patterns', scope, rev)
  const latency = createTelemetryRead<V2LatencyRow>('/api/v2/latency', () => ({ ...scope(), tool: tools()?.length === 1 ? tools()![0] : undefined }), rev)
  const graph = createTelemetryRead<V2LineageRow>('/api/v2/graph/lineage', scope, rev)
  const models = createTelemetryRead<V2ModelEfficiencyRow>('/api/v2/models', () => ({ ...scope(), limit: 50 }), rev)
  const fusion = createTelemetryRead<V2FusionDailyRow>('/api/v2/fusion', () => ({ since: props.since }), rev)
  const hooks = createTelemetryRead<V2HooksDailyRow>('/api/v2/hooks', () => ({ since: props.since }), rev)
  const repoActivity = createTelemetryRead<V2RepoActivityRow>('/api/v2/repo-activity', scope, rev)
  const scale = createMemo(() => Math.max(0, ...nodes.rows().map(n => n.ttft_p95_ms ?? 0)))
  const activeRepo = (repo: string) => !props.ctx.filters().repos.length || props.ctx.filters().repos.includes(repo)
  const latencyRows = createMemo(() => latency.rows().filter(r => matchesTool(r.tool) && matchesModel(r.model)))
  const modelRows = createMemo(() => models.rows().filter(r => matchesTool(r.tool) && matchesModel(r.model) && activeRepo(r.repository || '')))
  const repoRows = createMemo(() => repoActivity.rows().filter(r => matchesTool(r.tool) && activeRepo(r.repo)))
  return <section class={s.wrap} id="insight-v2" aria-labelledby="insight-v2-title">
    <header class={`${s.v2Glass} ${s.section}`}><div class={s.v2Eyebrow}>Workload observatory</div>
      <h1 id="insight-v2-title" data-insight="v2" style={{ margin: 0 }}>{view.title}</h1><span>{view.subtitle}</span>
      <div class={s.pills} aria-label="Active scope"><span class={s.v2NodePill}>{node() || 'All reporting machines'}</span>
        <span class={s.pill}>{stampSec(props.since)} → {stampSec(props.until)}</span><span class={s.pill}>Tools: {tools()?.join(', ') ?? 'All'}{tools()?.length === 0 ? 'None' : ''}</span>
        <span class={s.pill}>Model: {model() === 'all' ? 'All' : model()}</span>
        <For each={props.ctx.filters().repos}>{repo => <span class={s.pill}>Repo: {repo}</span>}</For>
        <For each={props.ctx.filters().projects}>{project => <span class={s.pill}>Project: {project} · not applied</span>}</For>
      </div><small class={s.muted}>Project folders are not available in these reads. Machine, pattern and lineage views use time and node only.
        Model and coding-tool filters apply to matching returned groups where noted below.</small>
    </header>
    <Section index="01" title="Cross-node fleet matrix" note="Compare machines · select a machine to scope the dashboard">
      <Results read={nodes} name="Fleet matrix"><div class={s.v2PatternGrid}><For each={nodes.rows()}>{n =>
        <MachineCard ctx={props.ctx} row={n} scale={scale()} />}</For></div></Results>
    </Section>
    <Section index="02" title="Cross-session pattern radar" note="Ranked by affected occurrences within each facet">
      <Results read={patterns} name="Pattern radar"><PatternRadar ctx={props.ctx} rows={patterns.rows()} /></Results>
    </Section>
    <Section index="03" title="Latency percentiles & effort" note="Model and coding-tool filters apply to returned request groups">
      <Results read={latency} name="Latency"><LatencyMatrix ctx={props.ctx} rows={latencyRows()} /></Results>
    </Section>
    <Section index="04" title="Cross-surface & subagent lineage" note="Native Kusto graph · weak components · directed relations">
      <Results read={graph} name="Lineage"><V2LineageGraph mode="fleet" rows={graph.rows()}
        scopeLabel={`${props.ctx.filters().range.id === 'custom' ? `${stampSec(props.since)} → ${stampSec(props.until)}` : periodLabel(props.ctx.filters().range)} · ${node() || 'All nodes'}`}
        onOpenSession={(sid, id, tab = 'v2') => props.ctx.openAgent(qualifySessionId(sid, id), tab)} onFilterNode={id => props.ctx.navigate(nodePatch(id))} /></Results>
    </Section>
    <Section index="05" title="Credits, routing & repository activity" note="Credit units, route outcomes and attributed changes">
      <div class={s.v2CacheSplit} style={{ 'grid-template-columns': 'repeat(auto-fit, minmax(min(100%, 25rem), 1fr))' }}>
        <article class={`${s.v2Card} ${s.section}`}><div class={s.v2Eyebrow}>Model efficiency</div><h3 class={s.sectionTitle}>AI credits &amp; request mix</h3>
          <small class={s.muted}>Hourly rollups · top 50 returned groups, narrowed by model, tool and repository before combining by model.</small>
          <Results read={models} name="Model efficiency"><Efficiency ctx={props.ctx} rows={modelRows()} /></Results></article>
        <article class={`${s.v2Card} ${s.section}`}><div class={s.v2Eyebrow}>Routing &amp; execution</div><h3 class={s.sectionTitle}>Fusion routes</h3>
          <small class={s.muted}>Daily, store-wide since the start date; no end-time or node filter. Fusion matches primary, final or synthetic model, not tool.</small>
          <Results read={fusion} name="Fusion"><Routing rows={fusion.rows().filter(r => [r.primary_model, r.final_source_model, r.synthetic_model].some(matchesModel))} /></Results>
          <h3 class={s.sectionTitle}>Hook health</h3><small class={s.muted}>Same daily scope · coding-tool filter only. Bars show failures and mean latency.</small>
          <Results read={hooks} name="Hooks"><HookHealth rows={hooks.rows().filter(r => matchesTool(r.tool))} /></Results>
        </article>
        <article class={`${s.v2Card} ${s.section}`} style={{ 'grid-column': '1 / -1' }}><div class={s.v2Eyebrow}>Repository timeline</div>
          <h3 class={s.sectionTitle}>Live &amp; recent repo activity</h3><small class={s.muted}>Latest events in the selected window · coding-tool and repository filters apply; model is not reported.</small>
          <Results read={repoActivity} name="Repository activity"><RepoTimeline ctx={props.ctx} rows={repoRows()} /></Results></article>
      </div>
    </Section>
  </section>
}
