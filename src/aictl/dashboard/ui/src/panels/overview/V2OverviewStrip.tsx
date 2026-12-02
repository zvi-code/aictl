import { createMemo, For, Show } from 'solid-js'
import { windowOf } from '../../data/filters'
import { fmtCredits, qualifySessionId, type V2LatencyRow, type V2NodeOverviewRow, type V2OverviewRow,
  type V2PatternRow, type V2ReasoningRow, type V2RepoActivityRow } from '../../data/v2'
import { fmtLines, fmtMs, fmtN, fmtNum, fmtPct, stampSec, tailPath } from '../../design/format'
import { nodePatch } from '../../shell/links'
import { createTelemetryRead, createTelemetryScope, patternInfo } from '../insights/views'
import type { PanelProps } from '../types'
import { V2HoverCard, V2LatencyTrack, V2SegmentedBar, V2StateBanner } from '../v2/V2Visuals'
import s from '../v2/v2Panels.module.css'

const mix = [
  { id: 'visible', label: 'Visible', kinds: ['visible', 'summary', 'summary_with_encrypted'], color: 'var(--color-success)' },
  { id: 'encrypted', label: 'Encrypted', kinds: ['encrypted_only', 'encrypted'], color: 'var(--color-chart-5)' },
  { id: 'redacted', label: 'Redacted', kinds: ['redacted'], color: 'var(--color-warning)' },
]

function MachinePill(props: { node: V2NodeOverviewRow; open: () => void }) {
  const n = () => props.node
  return <V2HoverCard class={s.v2NodePill} title={n().node_id} onClick={props.open} style={{ flex: '0 0 auto' }} detail={<dl class={s.v2Facts}>
    <dt>Clients</dt><dd>{n().clients?.join(', ') || 'Not reported'}</dd>
    <dt>Top models · calls</dt><dd>{n().top_models?.map(m => `${m.model}: ${fmtNum(m.calls)}`).join(' · ') || 'Not reported'}</dd>
    <dt>Input / output tokens</dt><dd>{fmtNum(n().input_tokens)} / {fmtNum(n().output_tokens)}</dd>
    <dt>Cache read / write</dt><dd>{fmtNum(n().cache_read_tokens)} / {fmtNum(n().cache_creation_tokens)}</dd>
    <dt>Thinking tokens</dt><dd>{fmtNum(n().thinking_tokens)}</dd>
    <dt>Request errors</dt><dd>{fmtPct(n().error_pct)}</dd>
    <dt>Hook failures</dt><dd>{fmtPct(n().hook_failure_pct)}</dd>
    <dt>Permission denials</dt><dd>{fmtPct(n().denial_pct)}</dd>
    <dt>Heartbeat</dt><dd>{n().heartbeat_state || 'Unknown'} · {n().version || 'No version'} · {stampSec(n().heartbeat_at)}</dd>
    <dt>In flight · last 30m</dt><dd>{fmtNum(n().inflight)}</dd>
  </dl>}>
    <Show when={n().inflight > 0}><i class={s.v2LiveRing} aria-label="In flight" /></Show>
    <span><strong>{n().node_id}</strong> <small class={n().stale ? s.warn : s.ok}>{n().stale ? 'Stale' : 'Active'}</small><br />
      <small>{fmtN(n().sessions)} sessions · {n().calls === 0 ? '—' : fmtCredits(n().ai_credits, n().nano_aiu)} · TTFT p50 {fmtMs(n().ttft_p50_ms)}</small></span>
  </V2HoverCard>
}

export default function V2OverviewStrip(props: PanelProps) {
  const scope = createTelemetryScope(() => props.ctx)
  return <Show when={scope.ready()} fallback={<V2StateBanner {...scope.banner()} />}>
    <FleetPulse ctx={props.ctx} node={scope.node()} />
  </Show>
}

function FleetPulse(props: Pick<PanelProps, 'ctx'> & { node?: string }) {
  const params = createMemo(() => {
    const ctx = props.ctx
    const range = ctx.filters().sel ?? ctx.board('range') ?? windowOf(ctx.filters().range, ctx.startedAt)
    return { since: range.since, until: range.until, node: props.node }
  })
  const rev = () => props.ctx.revision()
  const overview = createTelemetryRead<V2OverviewRow>('/api/v2/overview', params, rev)
  const nodes = createTelemetryRead<V2NodeOverviewRow>('/api/v2/nodes', params, rev)
  const reasoning = createTelemetryRead<V2ReasoningRow>('/api/v2/session/reasoning', params, rev)
  const latency = createTelemetryRead<V2LatencyRow>('/api/v2/latency', () => ({ ...params(), limit: 20 }), rev)
  const patterns = createTelemetryRead<V2PatternRow>('/api/v2/patterns', () => ({ ...params(), limit: 12 }), rev)
  const repoActivity = createTelemetryRead<V2RepoActivityRow>('/api/v2/repo-activity', () => ({ ...params(), limit: 8 }), rev)
  const live = createTelemetryRead<{ node_id: string }>('/api/v2/live', () => ({ minutes: 30 }), rev)
  const insights = () => props.ctx.navigate({ screen: 'insights', view: 'v2' })
  const segments = createMemo(() => mix.map(vis => {
    const rows = reasoning.rows().filter(r => vis.kinds.includes(r.block_kind ?? ''))
    const sum = (field: 'visible_chars' | 'encrypted_bytes' | 'signed_blocks' | 'blocks') => rows.reduce((a, r) => a + (r[field] ?? 0), 0)
    return { ...vis, value: sum('blocks'), detail: `${fmtNum(sum('visible_chars'))} visible chars · ${fmtNum(sum('encrypted_bytes'))} ciphertext bytes · ${fmtNum(sum('signed_blocks'))} signed blocks`,
      onClick: () => props.ctx.navigate({ screen: 'thinking', visibility: vis.id }) }
  }))
  const otherBlocks = createMemo(() => reasoning.rows().reduce((n, r) => n + (r.blocks ?? 0), 0) - segments().reduce((n, seg) => n + seg.value, 0))
  const leader = createMemo(() => latency.rows().filter(r => r.row_type === 'summary' && (r.ttft_n || r.itl_n))
    .sort((a, b) => (b.calls ?? 0) - (a.calls ?? 0))[0])
  const signals = createMemo(() => {
    const seen = new Set<string>()
    return patterns.rows().filter(r => r.row_type === 'fleet').sort((a, b) => b.affected - a.affected)
      .filter(r => !seen.has(r.family) && seen.add(r.family)).slice(0, 3)
  })
  const recent = createMemo(() => repoActivity.rows().filter(r => r.row_type === 'event').sort((a, b) => (b.ts ?? 0) - (a.ts ?? 0))[0])
  const openSession = (id: string | undefined, node: string | undefined, tab: string) =>
    id ? props.ctx.openAgent(qualifySessionId(id, node), tab) : insights()
  const micro = `${s.v2Card} ${s.section}`
  return <section class={s.section} aria-label="Agentic Fleet Pulse">
    <div class={s.v2PulseStrip} style={{ gap: '.4rem .8rem', padding: '.45rem .7rem' }}>
      <div><div class={s.v2Eyebrow}>{params().node || 'Cross-machine overview'}</div><h2 class={s.sectionTitle}>Agentic Fleet Pulse</h2></div>
      <div role="group" aria-label="Reporting machines" class={s.v2Machines}>
        <Show when={nodes.rows().length} fallback={<V2StateBanner {...nodes.banner('Machines')} />}>
          <For each={nodes.rows()}>{n => <MachinePill node={n} open={() => props.ctx.navigate(nodePatch(n.node_id))} />}</For>
        </Show>
      </div>
      <div class={s.pills}>
        <Show when={overview.rows()[0]} fallback={<V2StateBanner {...overview.banner('Credits & cache')} />}>{row =>
          <span class={s.pill}>Credits <b>{fmtCredits(row().ai_credits, row().nano_aiu)}</b> · Cache hit <b>{fmtPct(row().cache_hit_pct)}</b></span>}</Show>
        <Show when={live.ready()} fallback={<V2StateBanner {...live.banner('Live in-flight')} />}>
          <span class={s.pill}>Live in-flight <b>{fmtNum(live.rows().filter(r => !params().node || r.node_id === params().node).length)}</b> · 30m</span>
        </Show>
      </div>
      <button type="button" class={s.v2TextButton} onClick={insights}>Open Patterns &amp; Lineage →</button>
    </div>
    <div class={s.v2PatternGrid}>
      <article class={micro} style={{ gap: '.4rem', padding: '.6rem .75rem' }}><header><div class={s.v2Eyebrow}>01 / Reasoning</div><h3 class={s.sectionTitle}>Thinking Mix</h3></header>
        <Show when={reasoning.rows().length} fallback={<V2StateBanner {...reasoning.banner('Thinking blocks')} />}>
          <V2SegmentedBar segments={segments()} height={10} />
          <Show when={otherBlocks() > 0}><small class={s.muted}>{fmtNum(otherBlocks())} empty or unclassified blocks not plotted.</small></Show>
        </Show>
      </article>
      <article class={micro} style={{ gap: '.4rem', padding: '.6rem .75rem' }}><header><div class={s.v2Eyebrow}>02 / Response time</div><h3 class={s.sectionTitle}>TTFT / ITL Pulse</h3></header>
        <Show when={leader()} fallback={<V2StateBanner {...latency.banner('No measured latency group')} />}>{r => <>
          <small class={s.muted}>Top measured group by calls · {[r().model, r().effort, r().tool, r().node_id].filter(Boolean).join(' · ')}</small>
          <V2LatencyTrack label="TTFT" sublabel={`${fmtN(r().ttft_n)} samples`} p50={r().percentile_ttft_ms_50} p90={r().percentile_ttft_ms_90}
            p95={r().percentile_ttft_ms_95} p99={r().percentile_ttft_ms_99} maxScale={r().percentile_ttft_ms_99 ?? r().percentile_ttft_ms_95 ?? 0}
            sampleCount={r().ttft_n} onClick={insights} />
          <V2LatencyTrack label="ITL" sublabel={`${fmtN(r().itl_n)} samples`} p50={r().percentile_inter_token_latency_ms_50}
            p90={r().percentile_inter_token_latency_ms_90} p95={r().percentile_inter_token_latency_ms_95}
            maxScale={r().percentile_inter_token_latency_ms_95 ?? 0} sampleCount={r().itl_n} onClick={insights} />
        </>}</Show>
      </article>
      <article class={micro} style={{ gap: '.4rem', padding: '.6rem .75rem' }}><header><div class={s.v2Eyebrow}>03 / Activity</div><h3 class={s.sectionTitle}>Active Signals &amp; Live Repo Churn</h3></header>
        <Show when={signals().length} fallback={<V2StateBanner {...patterns.banner('Pattern signals')} />}>
          <div class={s.pills}><For each={signals()}>{r => <V2HoverCard class={s.v2RepeatBadge} title={r.facet || patternInfo(r.family)[0]}
            detail={<>{fmtNum(r.sessions)} affected sessions · {fmtNum(r.nodes)} machines · up to {fmtNum(r.max_in_session)} in one session
              <For each={r.top_sessions ?? []}>{t => <div>{t.node_id} / {t.session_id} · {fmtNum(t.affected)}</div>}</For></>}
            onClick={() => openSession(r.top_sessions?.[0]?.session_id, r.top_sessions?.[0]?.node_id, patternInfo(r.family)[2])}>
            {patternInfo(r.family)[0]} · {fmtNum(r.affected)}
          </V2HoverCard>}</For></div>
        </Show>
        <Show when={recent()} fallback={<V2StateBanner {...repoActivity.banner('Recent repository events')} />}>{r =>
          <V2HoverCard class={s.v2NodePill} title={r().repo || 'Repository activity'}
            detail={`${stampSec(r().ts)} · ${r().node_id} · ${r().session_id || 'No attributed session'} · ${r().attribution_confidence || 'Confidence not reported'} · ${r().path || r().message}`}
            onClick={() => openSession(r().session_id, r().node_id, 'changes')}>
            {r().event_kind === 'head' ? `HEAD · ${r().old_sha?.slice(0, 7) || '?'} → ${r().new_sha?.slice(0, 7) || '?'}` :
              `${tailPath(r().path, 1)} · ${fmtLines(r().lines_added, r().lines_removed)}`}
          </V2HoverCard>}</Show>
      </article>
    </div>
  </section>
}
