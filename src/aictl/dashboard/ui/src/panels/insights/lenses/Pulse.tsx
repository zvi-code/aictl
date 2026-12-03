import { createMemo, createSignal, For, Show } from 'solid-js'
import type { RhythmRow, V2NodeOverviewRow, V2PatternRow } from '../../../data/v2'
import { nodePatch } from '../../../shell/links'
import { V2Sparkline } from '../../v2/V2Visuals'
import { patternInfo } from '../views'
import { aiu, Choices, color, compact, insightRead, iso, known, Mark, ms, num, openSession, Panel, pct, Results, Rows,
  createScopedRead, Track, usd, type Detail, type LensProps } from './studio'
import s from './Studio.module.css'

const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const hours = Array.from({ length: 24 }, (_, i) => i)
const metrics = { Calls: ['calls', num], AIU: ['ai_credits', aiu], 'List USD': ['list_usd', usd], 'Error %': ['error_pct', pct], TTFT: ['ttft_p50_ms', ms] } as const
type Metric = keyof typeof metrics
function Rhythm(p: LensProps & { rows: RhythmRow[]; offset: number }) {
  const [metric, setMetric] = createSignal<Metric>('Calls')
  const value = (r?: RhythmRow) => r?.[metrics[metric()][0]]
  const format = (r?: RhythmRow) => metrics[metric()][1](value(r))
  const cells = createMemo(() => new Map(p.rows.map(r => [24 * r.dow + r.hour, r])))
  const [tabStop, setTabStop] = createSignal<number>()
  const first = () => tabStop() ?? (p.rows.length ? 24 * p.rows[0].dow + p.rows[0].hour : 0)
  const move = (e: KeyboardEvent, index: number) => {
    if (e.altKey) return false
    const next = ({ ArrowLeft: index - 1, ArrowRight: index + 1, ArrowUp: index - 24, ArrowDown: index + 24, Home: 0, End: 167 })[e.key]
    if (next == null) return false
    e.preventDefault()
    const cell = Math.min(167, Math.max(0, next))
    setTabStop(cell); (e.currentTarget as HTMLElement).parentElement?.querySelectorAll('button')[cell]?.focus()
    return true
  }
  const max = createMemo(() => {
    const observed = p.rows.map(r => value(r)).filter(known)
    return observed.length ? Math.max(...observed) : null
  })
  const offset = () => `UTC${p.offset < 0 ? '−' : '+'}${String(Math.floor(Math.abs(p.offset) / 60)).padStart(2, '0')}:${String(Math.abs(p.offset) % 60).padStart(2, '0')}`
  return <><Choices label="Heatmap measure" options={Object.keys(metrics) as Metric[]} value={metric()} pick={setMetric} />
    <div class={s.heat} role="group" aria-label="Activity by weekday and hour. Use arrow keys to move; Alt+Down opens details."><span /><For each={hours}>{h =>
      <small>{h % 3 === 0 ? String(h).padStart(2, '0') : ''}</small>}</For>
      <For each={days}>{(day, d) => <><b>{day}</b><For each={hours}>{h => {
        const row = () => cells().get(d() * 24 + h)
        const when = `${day} ${String(h).padStart(2, '0')}:00`
        const detail = (): Detail => ({ name: when, badge: offset(), sessions: row()?.top_sessions,
          metrics: [['Calls', num(row()?.calls)], ['Sessions', num(row()?.sessions)], ['AI credits', aiu(row()?.ai_credits)],
            ['List USD', usd(row()?.list_usd)], ['Error rate', pct(row()?.error_pct)], ['TTFT p50', ms(row()?.ttft_p50_ms)]],
          facts: [['Errors / calls', `${num(row()?.errors)} / ${num(row()?.calls)}`], ['Cache hit', pct(row()?.cache_hit_pct)],
            ['Input / output tokens', `${num(row()?.input_tokens)} / ${num(row()?.output_tokens)}`], ['Top model', row()?.top_model || '—']],
          note: row() ? `TTFT samples / calls: — / ${num(row()?.calls)} (sample count not reported per hour).` : 'No observed requests in this bin.' })
        return <Mark class={`${s.cell} ${known(value(row())) ? '' : s.noValue}`} label={`${when} · ${metric()}: ${format(row())}`} detail={detail}
          tabIndex={first() === d() * 24 + h ? 0 : -1} move={e => move(e, d() * 24 + h)}
          style={{ '--strength': known(value(row())) ? `${10 + ((max() ?? 0) > 0 ? 88 * value(row())! / max()! : 0)}%` : '0%' }}
          run={() => openSession(p, row()?.top_sessions[0])}><span class={s.sr}>{format(row())}</span></Mark>
      }}</For></>}</For>
    </div><div class={s.key}><span>{offset()} · fixed offset across the period</span><i class={s.ramp} />
      <span>{metric()}: {known(max()) ? `0 → ${metrics[metric()][1](max())}` : 'No reported values'} · hatched = not reported</span></div></>
}
function Radar(p: LensProps & { rows: V2PatternRow[] }) {
  const [mode, setMode] = createSignal<'Across sessions' | 'Repeating in-session'>('Across sessions')
  const [family, setFamily] = createSignal('')
  const rows = createMemo(() => p.rows.filter(r => (mode() === 'Across sessions' ? r.row_type === 'fleet' : r.row_type === 'session' && r.affected >= 2)
    && (!family() || family() === r.family)).sort((a, b) => b.affected - a.affected))
  return <><div class={s.controls}><Choices label="Pattern population" options={['Across sessions', 'Repeating in-session']} value={mode()} pick={setMode} />
    <label>Signal <select value={family()} onChange={e => setFamily(e.currentTarget.value)}><option value="">All signals</option>
      <For each={[...new Set(p.rows.map(r => r.family))].sort()}>{f => <option value={f}>{patternInfo(f)[0]}</option>}</For></select></label></div>
    <div class={s.cards}><Rows rows={rows()}>{r => {
      const tab = patternInfo(r.family)[2], sessions = r.row_type === 'session' ? [r] : r.top_sessions
      return <article class={s.tile}><Mark class={s.tileMark} label={`${patternInfo(r.family)[0]} · ${r.facet || 'All facets'}`}
        run={() => openSession(p, sessions?.[0], tab)} detail={() => ({ name: patternInfo(r.family)[0], badge: r.facet, sessions, tab,
          metrics: [['Affected', num(r.affected)], ['Observations', num(r.observations)], ['Repeating sessions', num(r.repeating_sessions)],
            ['Max in session', num(r.max_in_session)], ['Failure %', pct(r.failure_pct)], ['p95', ms(r.p95_ms)]],
          facts: [['Failures / decisions', `${num(r.failures)} / ${num(r.decided)}`], ['Session', r.session_id || 'Fleet facet']] })}>
        <small>{r.facet || 'All facets'}</small><strong>{patternInfo(r.family)[0]}</strong><b>{compact(r.affected)} <small>occurrences</small></b>
        <span>{r.row_type === 'session' ? r.session_id : `${num(r.sessions)} sessions · ${num(r.repeating_sessions)} repeating`}</span></Mark>
        <Show when={r.spark?.length}><V2Sparkline values={r.spark ?? []} label="Occurrences by time bin" height={28} /></Show>
      </article>
    }}</Rows></div></>
}
function Node(p: LensProps & { r: V2NodeOverviewRow; max: number }) {
  return <Mark class={s.node} label={`Filter node ${p.r.node_id}`} run={() => p.ctx.navigate(nodePatch(p.r.node_id))}
    detail={() => ({ name: p.r.node_id, badge: p.r.heartbeat_state || 'No heartbeat state', metrics: [
      ['Calls', num(p.r.calls)], ['Sessions', num(p.r.sessions)], ['AI credits', aiu(p.r.ai_credits)], ['Error rate', pct(p.r.error_pct)],
      ['TTFT p50 / p95', `${ms(p.r.ttft_p50_ms)} / ${ms(p.r.ttft_p95_ms)}`], ['TTFT coverage', `${num(p.r.ttft_samples)} / ${num(p.r.calls)}`]],
    facts: [['Last heartbeat', iso(p.r.heartbeat_at)], ['Top models', p.r.top_models?.map(m => `${m.model} (${num(m.calls)})`).join(', ') || '—']],
    note: 'Select to filter the dashboard to this node.' })}>
    <strong>{p.r.node_id}</strong><Track value={p.r.calls} max={p.max} ink={color(2)} /><span>{compact(p.r.calls)} calls · {p.r.stale ? 'Stale' : p.r.heartbeat_state || 'No heartbeat'}</span>
  </Mark>
}
export default function Pulse(p: LensProps) {
  const offset = -new Date().getTimezoneOffset()
  const rhythm = insightRead(p, 'rhythm', () => ({ tz_offset_minutes: offset, limit: 168 }))
  const patterns = createScopedRead<V2PatternRow>(p, '/api/v2/patterns'), nodes = createScopedRead<V2NodeOverviewRow>(p, '/api/v2/nodes')
  const stale = createMemo(() => nodes.rows().filter(n => n.calls === 0 && n.stale))
  const max = createMemo(() => Math.max(0, ...nodes.rows().map(n => n.calls)))
  return <><Panel title="Activity by day and hour" note="Weekday × hour. Choose a measure to see when demand, cost or latency concentrates.">
    <Results name="Activity by day and hour" read={rhythm}><Rhythm {...p} rows={rhythm.rows()} offset={offset} /></Results></Panel>
    <div class={s.split}><Panel title="Repeating patterns & anomalies" note="Ranked by affected occurrences. Open a signal to inspect its highest-ranked session.">
      <Results name="Repeating patterns" read={patterns}><Radar {...p} rows={patterns.rows()} /></Results></Panel>
      <Panel title="Fleet activity" note="Calls in the selected window; heartbeat state is the latest report.">
        <Results name="Fleet activity" read={nodes}><div class={s.stack}><For each={nodes.rows().filter(n => n.calls !== 0 || !n.stale)}>{r =>
          <Node {...p} r={r} max={max()} />}</For></div><Show when={stale().length}><details class={s.disclosure}>
          <summary>{stale().length} stale {stale().length === 1 ? 'node' : 'nodes'} with no calls</summary><For each={stale()}>{r =>
            <Node {...p} r={r} max={max()} />}</For></details></Show></Results></Panel></div></>
}
