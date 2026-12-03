import { createEffect, createMemo, createSignal, For, onCleanup, Show } from 'solid-js'
import type { V2LineageRow } from '../../../data/v2'
import { nodePatch } from '../../../shell/links'
import { V2LineageGraph } from '../../v2/V2Visuals'
import { aiu, color, insightRead, iso, known, Mark, ms, num, openSession, Panel, pct, Results, Rows, createScopedRead, share, Track, type LensProps } from './studio'
import s from './Studio.module.css'

export default function Orchestration(p: LensProps) {
  const data = insightRead(p, 'orchestration'), graph = createScopedRead<V2LineageRow>(p, '/api/v2/graph/lineage')
  const buckets = createMemo(() => data.rows().filter(r => r.row_type === 'delegation').sort((a, b) => a.bucket_order - b.bucket_order))
  const runs = createMemo(() => data.rows().filter(r => r.row_type === 'fusion_run'))
  const [runLimit, setRunLimit] = createSignal(6)
  const objectives = createMemo(() => data.rows().filter(r => r.row_type === 'autopilot'))
  const scale = createMemo(() => Math.max(0, ...buckets().map(r => r.p90_credits ?? 0)))
  let jump = new URLSearchParams(location.search).get('insight_section') === 'fusion-cascades'
  createEffect(data.ready, ready => {
    if (!ready || !jump) return
    jump = false
    const frame = requestAnimationFrame(() => document.getElementById('fusion-cascades')?.scrollIntoView?.({ block: 'start' }))
    onCleanup(() => cancelAnimationFrame(frame))
  })
  return <><Panel title="Delegation fan-out × credits" note="Each session belongs to one fan-out bucket. Compare the median and 90th percentile; this is not a causal cost estimate.">
    <Results name="Delegation cohorts" read={data}><div class={s.matrix}><For each={['0 (solo)', '1–2', '3–5', '6–15', '16+']}>{(label, i) => {
      const row = () => buckets().find(r => r.bucket_order === i())
      return <Show when={row()} fallback={<div class={s.absent}>{label} subagents · No observed sessions</div>}>{get => <Mark class={s.cohort}
        label={`${label} subagents · ${num(get().sessions)} sessions`} run={() => openSession(p, get().top_sessions[0])}
        detail={() => ({ name: `${label} subagents`, badge: `${num(get().sessions)} sessions`, sessions: get().top_sessions, metrics: [
          ['p50 credits', aiu(get().p50_credits)], ['p90 credits', aiu(get().p90_credits)], ['Child credit share', pct(get().child_credit_share_pct)],
          ['Median requests', num(get().p50_calls)], ['Median tool calls', num(get().p50_tools)]] })}>
        <b>{label} <small>subagents</small></b><div><span class={s.interval}><Show when={known(get().p50_credits) && known(get().p90_credits)}>
          <i style={{ left: `${share(get().p50_credits, scale()) ?? 0}%`, width: `${share(get().p90_credits! - get().p50_credits!, scale()) ?? 0}%` }} /></Show></span>
          <small>p50 {aiu(get().p50_credits)} → p90 {aiu(get().p90_credits)}</small></div>
        <div><Track value={get().child_credit_share_pct} ink={color(4)} /><small>{pct(get().child_credit_share_pct)} child share</small></div>
        <span>{num(get().p50_tools)} <small>p50 tool calls</small></span></Mark>}</Show>
    }}</For></div></Results></Panel>
    <div class={s.split}><Panel id="fusion-cascades" title="Fusion routing cascades" note="Phases are in execution order. Run credits are shown separately, never added to delegation credits.">
      <Results name="Fusion runs" read={data}><div class={s.stack}><For each={runs().slice(0, runLimit())} fallback={<p class={s.note}>No observations in this selection.</p>}>{r => <article class={s.tile}>
        <Mark class={s.tileMark} label={`Open fusion run ${r.fusion_id} in Forensics`} run={() => openSession(p, r, 'v2')}
          detail={() => ({ name: r.title || r.fusion_id, badge: r.outcome, metrics: [['Run duration', ms(r.total_duration_ms)], ['Run credits', aiu(r.ai_credits)]],
            facts: [['Primary model', r.primary_model || '—'], ['Final model', r.final_model || '—'], ['Time', iso(r.ts)], ['Fusion ID', r.fusion_id]],
            sessions: [r], tab: 'v2' })}>
          <div class={s.rowHead}><b>{r.title || r.fusion_id}</b><span class={s.pill}>{r.outcome || 'Unknown outcome'}</span></div>
          <span>{r.primary_model || '—'} → {r.final_model || '—'} · {ms(r.total_duration_ms)} · {aiu(r.ai_credits)}</span></Mark>
        <div class={s.pipeline}><For each={r.phases} fallback={<small>No phases reported.</small>}>{(ph, i) => <>
          <Show when={i() > 0}><span aria-hidden="true">→</span></Show><Mark class={s.phase} label={`${ph.phase_kind} · ${ph.model}`}
            detail={() => ({ name: ph.phase_kind || 'Unknown phase', badge: ph.status, metrics: [['Duration', ms(ph.duration_ms)]],
              facts: [['Model', ph.model || '—'], ['Position', `${i() + 1} / ${r.phases.length}`]], sessions: [r], tab: 'v2' })}
            run={() => openSession(p, r, 'v2')}><b>{ph.phase_kind || 'Phase'}</b><small>{ph.model || '—'}</small></Mark></>}</For></div>
      </article>}</For><Show when={runs().length > runLimit()}><button type="button" class={s.more}
        onClick={() => setRunLimit(n => n + 6)}>Show more · {runLimit()} of {runs().length}</button></Show></div></Results></Panel>
      <Panel title="Autopilot objectives" note="Latest reported objective state and update time.">
        <Results name="Autopilot objectives" read={data}><div class={s.stack}><Rows rows={objectives()}>{r => <Mark label={`Open objective ${r.objective_id}`}
          run={() => openSession(p, r, 'v2')} detail={() => ({ name: r.title || r.objective_id, badge: r.status,
            facts: [['Objective ID', r.objective_id], ['Last update', iso(r.updated_at)]], sessions: [r], tab: 'v2' })}>
          <span class={s.pill}>{r.status || 'Unknown status'}</span><b>{r.title || r.objective_id}</b><small>{iso(r.updated_at)}</small></Mark>}</Rows></div></Results>
      </Panel></div>
    <Panel title="Fleet lineage constellation" note="Explore connected sessions and agents. Select a vertex to inspect its relationships.">
      <Results name="Fleet lineage" read={graph}><V2LineageGraph mode="fleet" rows={graph.rows()} scopeLabel={`${p.node || 'All nodes'} · [${iso(p.since)}, ${iso(p.until)})`}
        onOpenSession={(id, node, tab) => openSession(p, { session_id: id, node_id: node }, tab ?? 'v2')}
        onFilterNode={id => p.ctx.navigate(nodePatch(id))} /></Results></Panel></>
}
