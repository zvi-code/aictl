import { createMemo, createSignal } from 'solid-js'
import type { FrontierRow, V2LatencyRow, V2ReasoningRow } from '../../../data/v2'
import { V2LatencyTrack, V2Sparkline } from '../../v2/V2Visuals'
import { VendorIcon } from '../../../ui/VendorIcon'
import BubblePlot, { median, ScaleChoice, type PlotScale } from './BubblePlot'
import { aiu, Choices, color, insightRead, iso, known, Mark, ms, num, openSession, Panel, pct, Results, Rows, createScopedRead, share, Track, usd,
  type Detail, type LensProps } from './studio'
import s from './Studio.module.css'

const xs = { 'TTFT p50': 'ttft_p50_ms', 'Duration p50': 'duration_p50_ms' } as const
const ys = { 'ITL p50 (ms/tok)': ['itl_p50_ms', ms], 'List USD / 1K out': ['usd_per_1k_out', usd],
  'Thinking share %': ['thinking_share_pct', pct], 'Cache hit %': ['cache_hit_pct', pct] } as const
const name = (r: FrontierRow) => `${r.model || 'Unreported model'} · ${r.effort || 'Unspecified effort'} · ${r.tool || 'Unreported tool'}`
function frontierDetail(p: LensProps, r: FrontierRow): Detail {
  return { name: r.model || 'Unreported model', badge: `${r.effort || 'Unspecified effort'} · ${r.tool}`, sessions: r.top_sessions, tab: 'thinking',
    metrics: [['Calls', num(r.calls)], ['Sessions', num(r.sessions)], ['AI credits', aiu(r.ai_credits)], ['List USD', usd(r.list_usd)],
      ['Thinking share', pct(r.thinking_share_pct)], ['Cache hit', pct(r.cache_hit_pct)], ['List USD / 1K out', usd(r.usd_per_1k_out)]],
    facts: [['TTFT p50 / p90 / p95', [r.ttft_p50_ms, r.ttft_p90_ms, r.ttft_p95_ms].map(ms).join(' / ')],
      ['ITL p50 / p95 (per token)', `${ms(r.itl_p50_ms)} / ${ms(r.itl_p95_ms)}`],
      ['Duration p50 / p95', `${ms(r.duration_p50_ms)} / ${ms(r.duration_p95_ms)}`],
      ['TTFT / ITL / duration coverage', [r.ttft_n, r.itl_n, r.duration_n].map(n => `${num(n)}/${num(r.calls)}`).join(' · ')],
      ['Thinking / output tokens', `${num(r.thinking_tokens)} / ${num(r.output_tokens)}`],
      ['Errors / calls', `${num(r.errors)} / ${num(r.calls)}`], ['Thinking drops / WS fallbacks', `${num(r.thinking_dropped_calls)} / ${num(r.ws_fallbacks)}`]],
    actions: r.model ? [{ label: 'Filter this model', run: () => p.ctx.navigate({ model: r.model }) }] : [] }
}
const percentiles = {
  TTFT: (r: V2LatencyRow) => [r.percentile_ttft_ms_50, r.percentile_ttft_ms_90, r.percentile_ttft_ms_95, r.percentile_ttft_ms_99, r.ttft_n] as const,
  ITL: (r: V2LatencyRow) => [r.percentile_inter_token_latency_ms_50, r.percentile_inter_token_latency_ms_90, r.percentile_inter_token_latency_ms_95, null, r.itl_n] as const,
  Duration: (r: V2LatencyRow) => [r.percentile_duration_ms_50, r.percentile_duration_ms_90, r.percentile_duration_ms_95, null, r.duration_n] as const,
}
const key = (r: V2LatencyRow) => JSON.stringify([r.model, r.effort, r.tool, r.node_id])
function Matrix(p: LensProps & { rows: V2LatencyRow[] }) {
  const [metric, setMetric] = createSignal<keyof typeof percentiles>('TTFT')
  const summary = createMemo(() => p.rows.filter(r => r.row_type === 'summary').sort((a, b) => (b.calls ?? 0) - (a.calls ?? 0)))
  const trend = createMemo(() => new Map(p.rows.filter(r => r.row_type === 'trend').map(r => [key(r), r])))
  const scale = createMemo(() => Math.max(0, ...summary().map(r => Math.max(...percentiles[metric()](r).slice(0, 4).map(n => n ?? 0)))))
  return <><Choices label="Latency metric" options={Object.keys(percentiles) as (keyof typeof percentiles)[]} value={metric()} pick={setMetric} />
    <div class={s.matrix}><Rows rows={summary()}>{r => {
      const values = () => percentiles[metric()](r), t = () => trend().get(key(r))
      return <div class={s.latency}><div><b><VendorIcon model={r.model} />{r.model || 'Unreported model'}</b><small>{r.effort || 'Unspecified effort'} · <VendorIcon tool={r.tool} />{r.tool} · {r.node_id}</small></div>
        <V2LatencyTrack label={metric()} sublabel={`${num(values()[4])}/${num(r.calls)} calls`} p50={values()[0]} p90={values()[1]}
          p95={values()[2]} p99={values()[3]} sampleCount={values()[4]} coverage={share(values()[4], r.calls)} maxScale={scale()}
          onClick={r.model ? () => p.ctx.navigate({ model: r.model }) : undefined} />
        <div><small>TTFT p95 trend</small><V2Sparkline connectSamples values={t()?.p95?.map((v, i) => t()?.n?.[i] === 0 ? null : v) ?? []} label={`TTFT p95 trend · ${r.model}`}
          anomalyFlags={t()?.anomalies?.map((a, i) => !!a && (t()?.n?.[i] ?? 0) >= 5 ? 1 : 0)}
          labels={t()?.n?.map((n, i) => `${t()?.axis_start_s != null && t()?.step_s != null ? iso(t()!.axis_start_s! + i * t()!.step_s!) : `Bin ${i + 1}`} · ${num(n)} samples`)}
          width={112} height={34} /></div></div>
    }}</Rows></div></>
}
export default function Frontier(p: LensProps) {
  const data = insightRead(p, 'frontier'), latency = createScopedRead<V2LatencyRow>(p, '/api/v2/latency')
  const reasoning = createScopedRead<V2ReasoningRow>(p, '/api/v2/session/reasoning')
  const [x, setX] = createSignal<keyof typeof xs>('TTFT p50'), [y, setY] = createSignal<keyof typeof ys>('ITL p50 (ms/tok)')
  const bubbles = createMemo(() => data.rows().map(r => ({ name: name(r), group: r.effort || 'Unspecified effort', x: r[xs[x()]], y: r[ys[y()][0]],
    calls: r.calls, detail: () => frontierDetail(p, r), run: () => r.model ? p.ctx.navigate({ model: r.model }) : openSession(p, r.top_sessions[0], 'thinking') })))
  const [scale, setScale] = createSignal<PlotScale>()
  const xScale = createMemo(() => {
    if (scale()) return scale()!
    const values = bubbles().filter(b => known(b.y)).map(b => b.x).filter(known)
    return x() === 'TTFT p50' && Math.max(0, ...values) > 5 * median(values) ? 'log' : 'linear'
  })
  const yScale = () => scale() ?? (y() === 'ITL p50 (ms/tok)' ? 'log' : 'linear')
  const totals = createMemo(() => {
    const sums = new Map<string, number | null>()
    for (const r of reasoning.rows()) {
      const k = JSON.stringify([r.model, r.tool]), previous = sums.get(k)
      sums.set(k, previous === null || r.blocks == null ? null : (previous ?? 0) + r.blocks)
    }
    return sums
  })
  return <><Panel title="Model × effort frontier" note="Compare speed, reasoning and cost for each model, effort and coding tool. Select a bubble to filter its model.">
    <Results name="Model frontier" read={data}><div class={s.controls}><Choices label="Horizontal axis" options={Object.keys(xs) as (keyof typeof xs)[]} value={x()} pick={setX} />
      <Choices label="Vertical axis" options={Object.keys(ys) as (keyof typeof ys)[]} value={y()} pick={setY} />
      <ScaleChoice value={xScale() === 'log' ? 'log' : yScale()} pick={setScale} /></div>
      <BubblePlot points={bubbles()} xLabel={x()} yLabel={y()} xScale={xScale()} yScale={yScale()} xFormat={ms} yFormat={ys[y()][1]} /></Results></Panel>
    <div class={s.split}><Panel title="Latency matrix" note="Aligned percentiles share a scale. Trends join reported bins; red marks are Kusto anomalies in bins with at least five samples.">
      <Results read={latency} name="Latency"><Matrix {...p} rows={latency.rows()} /></Results></Panel>
      <Panel title="Thinking visibility" note="Reported reasoning blocks by kind and provider, as a share of the model and tool’s returned blocks.">
        <Results read={reasoning} name="Reasoning visibility"><div class={s.stack}><Rows rows={reasoning.rows()}>{r => {
          const total = () => totals().get(JSON.stringify([r.model, r.tool])), ratio = () => share(r.blocks, total())
          return <Mark label={`${r.model} · ${r.block_kind}`} run={() => { if (r.model) p.ctx.navigate({ model: r.model }) }}
            detail={() => ({ name: r.block_kind || 'Unknown kind', badge: r.provider, metrics: [['Blocks', num(r.blocks)],
              ['Model / tool blocks', num(total())], ['Visible characters', num(r.visible_chars)], ['Encrypted bytes', num(r.encrypted_bytes)],
              ['Signed blocks', num(r.signed_blocks)], ['Sessions', num(r.sessions)]], facts: [['Model', r.model || '—'], ['Tool', r.tool || '—']] })}>
            <b>{r.block_kind || 'Unknown kind'} · {pct(ratio())}</b><Track value={ratio()} ink={color(4)} />
            <small><VendorIcon model={r.model} />{r.model || 'Unknown model'} · <VendorIcon tool={r.tool} />{r.tool} · {num(r.blocks)} / {num(total())} blocks</small></Mark>
        }}</Rows></div></Results></Panel></div></>
}
