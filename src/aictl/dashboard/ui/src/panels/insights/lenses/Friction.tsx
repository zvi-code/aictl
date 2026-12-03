import { createMemo, createSignal } from 'solid-js'
import type { ToolQuadrantRow } from '../../../data/v2'
import BubblePlot, { ScaleChoice, type PlotScale } from './BubblePlot'
import { bytes, Choices, color, insightRead, known, Mark, ms, num, openSession, Panel, pct, Results, Rows, share, Track,
  type Detail, type LensProps } from './studio'
import s from './Studio.module.css'

type Tool = Extract<ToolQuadrantRow, {row_type: 'tool'}>
const decisionsByName: Record<string, string> = {
  'denied-no-approval-rule-and-could-not-request-from-user': 'Denied (no approval rule)',
  'denied-interactively-by-user': 'Denied by user', 'approved-for-location': 'Approved (location)', approved: 'Approved',
}
const decisionLabel = (raw: string) => decisionsByName[raw] ?? (raw.trim().replace(/[-_]+/g, ' ').replace(/^./, c => c.toUpperCase()) || 'Unclassified')
const toolDetail = (r: Tool): Detail => ({ name: r.tool_name || 'Unnamed tool', badge: r.category, sessions: r.top_sessions,
  metrics: [['Calls', num(r.calls)], ['Sessions', num(r.sessions)], ['Errors / calls', `${num(r.errors)} / ${num(r.calls)}`],
    ['Error rate', pct(r.error_pct)], ['p50 / p95 output', `${bytes(r.p50_output_bytes)} / ${bytes(r.p95_output_bytes)}`],
    ['p50 / p95 duration', `${ms(r.p50_duration_ms)} / ${ms(r.p95_duration_ms)}`]],
  facts: [['MCP server', r.mcp_server || '—'], ['Total output', bytes(r.total_output_bytes)], ['Failed tests / tests', `${num(r.test_failures)} / ${num(r.tests)}`],
    ['Edits / denied', `${num(r.edits)} / ${num(r.denied)}`], ['Confirmation wait p50 / total', `${ms(r.confirm_wait_p50_ms)} / ${ms(r.confirm_wait_total_ms)}`]],
  note: 'Payload and duration sample counts are not reported.' })
export default function Friction(p: LensProps) {
  const data = insightRead(p, 'tool-quadrant')
  const [metric, setMetric] = createSignal<'Error rate %' | 'p95 duration'>('Error rate %')
  const [plotScale, setPlotScale] = createSignal<PlotScale>('log')
  const tools = createMemo(() => data.rows().filter(r => r.row_type === 'tool').map(r => ({
    name: `${r.tool_name || 'Unnamed tool'} · ${r.category || 'Unknown category'}${r.mcp_server ? ` · ${r.mcp_server}` : ''}`,
    group: r.category || 'Unknown category', x: r.p50_output_bytes, y: metric() === 'Error rate %' ? r.error_pct : r.p95_duration_ms,
    calls: r.calls, detail: () => toolDetail(r), run: () => openSession(p, r.top_sessions[0]) })))
  const hooks = createMemo(() => {
    const sorted = data.rows().filter(r => r.row_type === 'hook').sort((a, b) => (b.total_ms ?? -1) - (a.total_ms ?? -1))
    const total = sorted.reduce((n, r) => n + (r.total_ms ?? 0), 0)
    let ms = 0
    return sorted.map(r => { ms += r.total_ms ?? 0; return { r, portion: share(r.total_ms, total), cumulative: known(r.total_ms) ? share(ms, total) : null } })
  })
  const scale = createMemo(() => Math.max(0, ...hooks().map(h => h.r.p95_ms ?? 0)))
  const permissions = createMemo(() => data.rows().filter(r => r.row_type === 'permission').sort((a, b) => b.events - a.events))
  const decisions = createMemo(() => permissions().reduce((n, r) => n + r.events, 0))
  return <><Panel title="Tool payload × reliability" note="Compare typical output size with errors or tail latency. Select a tool to open its top session.">
    <Results name="Tool quadrant" read={data}><div class={s.controls}><Choices label="Tool quadrant vertical axis" options={['Error rate %', 'p95 duration']} value={metric()} pick={setMetric} />
      <ScaleChoice value={plotScale()} pick={setPlotScale} /></div>
      <BubblePlot points={tools()} xLabel="Median output bytes" yLabel={metric()} xScale={plotScale()} yScale={plotScale()} xFormat={bytes} yFormat={metric() === 'Error rate %' ? pct : ms} guides />
    </Results></Panel><div class={s.equal}><Panel title="Hook overhead Pareto" note="Sorted by total reported time. Cumulative share uses timed hooks among the returned groups.">
      <Results name="Hook overhead" read={data}><div class={s.stack}><Rows rows={hooks()}>{h => <Mark label={`${h.r.hook_type} · ${h.r.tool}`}
        run={() => openSession(p, h.r.top_sessions[0], 'v2')} detail={() => ({ name: h.r.hook_type, badge: h.r.tool, sessions: h.r.top_sessions, tab: 'v2',
          metrics: [['Total time', ms(h.r.total_ms)], ['Time share', pct(h.portion)], ['Cumulative share', pct(h.cumulative)],
            ['p50 / p95 duration', `${ms(h.r.p50_ms)} / ${ms(h.r.p95_ms)}`], ['Failures / runs', `${num(h.r.failures)} / ${num(h.r.runs)}`], ['Sessions', num(h.r.sessions)]] })}>
        <div class={s.rowHead}><b>{h.r.hook_type || 'Unreported hook'} · {h.r.tool}</b><span class={s.pill}>{pct(h.r.failure_pct)} failed</span></div>
        <div class={s.barRow}><small>Total</small><Track value={h.portion} /><span>{ms(h.r.total_ms)}</span></div>
        <div class={s.barRow}><small>p50</small><Track value={h.r.p50_ms} max={scale()} ink={color(2)} /><span>{ms(h.r.p50_ms)}</span></div>
        <div class={s.barRow}><small>p95</small><Track value={h.r.p95_ms} max={scale()} ink={color(4)} /><span>{ms(h.r.p95_ms)}</span></div>
        <small>{num(h.r.runs)} runs · cumulative {pct(h.cumulative)}</small></Mark>}</Rows></div></Results></Panel>
      <Panel title="Permission decisions & approval friction" note="Decision volume is relative to returned permission groups. Bypass counts are requests, not grants.">
        <Results name="Permission decisions" read={data}><div class={s.stack}><Rows rows={permissions()}>{r => <Mark label={`${decisionLabel(r.decision)} · ${r.tool_name}`}
          run={() => openSession(p, r.top_sessions[0], 'v2')} detail={() => ({ name: decisionLabel(r.decision), badge: r.tool_name,
            sessions: r.top_sessions, tab: 'v2', metrics: [['Events', num(r.events)], ['Sessions', num(r.sessions)], ['Median wait', ms(r.p50_wait_ms)],
              ['Total wait', ms(r.total_wait_ms)], ['Assisted', num(r.assisted)], ['Sandbox bypass requests', num(r.sandbox_bypasses)]],
            facts: [['Raw decision', r.decision || '""'], ['Decision group / returned events', `${num(r.events)} / ${num(decisions())}`]] })}>
          <div class={s.rowHead}><b>{decisionLabel(r.decision)}</b><small>{r.tool_name || 'No linked tool'}</small></div>
          <span class={r.events > 0 ? s.visibleBar : undefined}><Track value={r.events} max={decisions()} ink={color(1)} /></span><span>{num(r.events)} events · {ms(r.p50_wait_ms)} median wait</span>
          <small class={s.pill}>{num(r.sandbox_bypasses)} bypass requests · {num(r.assisted)} assisted</small></Mark>}</Rows></div></Results>
      </Panel></div></>
}
