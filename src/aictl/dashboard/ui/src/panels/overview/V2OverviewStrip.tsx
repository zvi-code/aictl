import { createMemo, For, Match, Show, Switch } from 'solid-js'
import { windowOf } from '../../data/filters'
import { qualifySessionId, type V2LatencyRow, type V2NodeOverviewRow, type V2OverviewRow,
  type V2PatternRow, type V2ReasoningRow, type V2RepoActivityRow } from '../../data/v2'
import { fmtCredits, fmtLines, fmtMs, fmtN, fmtNum, fmtPct, stampSec } from '../../design/format'
import { offlineCopy } from '../../offline/mode'
import { nodePatch } from '../../shell/links'
import { InfoBadge, InfoFacts } from '../../ui/InfoCard'
import { createTelemetryRead, createTelemetryScope, patternInfo } from '../insights/views'
import type { PanelContext, PanelProps } from '../types'
import { V2HoverCard, V2LatencyTrack, V2SegmentedBar } from '../v2/V2Visuals'
import v from '../v2/v2Panels.module.css'
import s from './Overview.module.css'

type Scoped = { ctx: PanelContext; query: string }
type Banner = { state: 'empty' | 'loading' | 'error' | 'offline'; message: string; onRetry?: () => void }
const offline = (b: Banner) => b.state === 'offline' || (b.state === 'error' && /failed to fetch|networkerror|network request failed|HTTP 404|no recorded response/i.test(b.message))
const mix = [
  { id: 'visible', label: 'Visible', kinds: ['visible', 'summary', 'summary_with_encrypted'], color: 'var(--color-success)' },
  { id: 'encrypted', label: 'Encrypted', kinds: ['encrypted_only', 'encrypted'], color: 'var(--color-chart-5)' },
  { id: 'redacted', label: 'Redacted', kinds: ['redacted'], color: 'var(--color-warning)' },
]

// Each mounted dock panel owns only its reads. Repeated project keys preserve paths containing
// commas; an empty tool selection must not turn into all tools. Rekeying cancels the old request.
export function overviewQuery(ctx: PanelContext, node?: string) {
  const filters = ctx.filters(), tools = ctx.tools()
  const range = filters.sel ?? ctx.board('range') ?? windowOf(filters.range, ctx.startedAt)
  const q = new URLSearchParams({ since: String(range.since), until: String(range.until) })
  if (node) q.set('node', node)
  if (filters.model && filters.model !== 'all') q.set('model', filters.model)
  for (const project of new Set([...filters.projects, ...filters.repos])) q.append('project', project)
  if (tools) q.set('tool', tools.join(',') || '-')
  return q.toString()
}
function read<T>(props: Scoped, path: string, extra = '') {
  return createTelemetryRead<T>(`/api/v2/${path}?${props.query}${extra}`, () => ({}), () => props.ctx.revision())
}
function Notice(props: { banner: Banner }) {
  return <small class={s.note} role="status">{props.banner.state === 'loading' ? 'Reading…' :
    props.banner.state === 'offline' ? 'Not included in this copy.' : props.banner.state === 'error' ? 'Telemetry unavailable.' : props.banner.message}
    <Show when={props.banner.onRetry}>{retry => <button class={s.textButton} type="button" onClick={() => retry()()}>Retry</button>}</Show></small>
}
function Unavailable(props: { hero: boolean; message?: string }) {
  return <Show when={props.hero} fallback={<span data-offline-intelligence hidden />}>
    <div class={s.hero}><strong>Fleet summary</strong><span class={s.note}>{props.message ?? 'Live telemetry is offline.'}</span></div>
  </Show>
}

export default function V2OverviewStrip(props: PanelProps) {
  return <Show when={!offlineCopy()} fallback={<Unavailable hero={props.def.id === 'v2Telemetry'} />}><ScopedStrip {...props} /></Show>
}
function ScopedStrip(props: PanelProps) {
  const hero = () => props.def.id === 'v2Telemetry'
  const scope = createTelemetryScope(() => props.ctx)
  const query = createMemo(() => scope.ready() && overviewQuery(props.ctx, scope.node()))
  return <Show keyed when={query()} fallback={<Show when={hero()} fallback={<span data-offline-intelligence hidden />}>
    <div class={s.hero}><strong>Fleet summary</strong><Notice banner={scope.banner()} /></div>
  </Show>}>{query =>
    <Switch>
      <Match when={hero()}><Hero ctx={props.ctx} query={query} /></Match>
      <Match when={props.def.id === 'thinkingMix'}><Thinking ctx={props.ctx} query={query} /></Match>
      <Match when={props.def.id === 'latencyPulse'}><Latency ctx={props.ctx} query={query} /></Match>
      <Match when={props.def.id === 'activeSignals'}><Signals ctx={props.ctx} query={query} /></Match>
    </Switch>
  }</Show>
}

function Hero(props: Scoped) {
  const overview = read<V2OverviewRow>(props, 'overview')
  const nodes = read<V2NodeOverviewRow>(props, 'nodes')
  const row = () => overview.rows()[0]
  const inactive = createMemo(() => nodes.rows().filter(n => n.stale && !n.calls && !n.inflight))
  const reporting = createMemo(() => nodes.rows().filter(n => !inactive().includes(n)))
  const inFlight = () => nodes.rows().reduce((n, r) => n + (r.inflight ?? 0), 0)
  return <Show when={!offline(overview.banner('')) || !offline(nodes.banner(''))} fallback={<Unavailable hero />}>
    <div class={s.hero} aria-label="Fleet summary">
      <div class={s.heroHead}><span class={s.eyebrow}>Fleet overview</span><strong>Fleet summary</strong></div>
      <div class={s.heroStats}>
        <Show when={row()} fallback={<Notice banner={overview.banner('No activity in this window.')} />}>{r => <>
          <Show when={r().active_sessions != null}><span><b>{fmtN(r().active_sessions)}</b> active sessions</span></Show>
          <Show when={r().ai_credits != null || r().nano_aiu != null}><span><b>{fmtCredits(r().ai_credits ?? r().nano_aiu! / 1e9)}</b> credits</span></Show>
          <Show when={r().cache_hit_pct != null}><span><b>{fmtPct(r().cache_hit_pct)}</b> cache hit</span></Show>
        </>}</Show>
        <Show when={nodes.ready()}><span><b>{fmtN(inFlight())}</b> in flight · 30m</span></Show>
      </div>
      <div class={s.machines} role="group" aria-label="Reporting machines">
        <span class={s.eyebrow}>Machines</span>
        <Show when={nodes.rows().length} fallback={<Notice banner={nodes.banner('None reported')} />}>
          <For each={reporting()}>{n =>
            <V2HoverCard title={n.node_id} class={s.machine} onClick={() => props.ctx.navigate(nodePatch(n.node_id))}
              detail={<InfoFacts rows={[
                { label: 'Sessions / calls', value: `${fmtNum(n.sessions)} / ${fmtNum(n.calls)}` },
                { label: 'Clients', value: n.clients?.join(', ') || 'Not reported' },
                { label: 'Top models', value: n.top_models?.map(m => `${m.model}: ${fmtNum(m.calls)}`).join(' · ') || 'Not reported' },
                { label: 'Cache read / write', value: `${fmtNum(n.cache_read_tokens)} / ${fmtNum(n.cache_creation_tokens)}` },
                { label: 'TTFT p50', value: fmtMs(n.ttft_p50_ms) }, { label: 'Errors', value: fmtPct(n.error_pct) },
                { label: 'Heartbeat', value: `${n.heartbeat_state || 'Unknown'} · ${stampSec(n.heartbeat_at)}` },
                { label: 'In flight · last 30m', value: fmtNum(n.inflight) },
              ]} />}><i data-stale={n.stale || undefined} />{n.node_id}<span>{n.stale ? 'Stale' : 'Active'}</span></V2HoverCard>
          }</For>
          <Show when={inactive().length}><V2HoverCard class={s.machine} title="Inactive machines"
            detail={<InfoFacts rows={inactive().map(n => ({ label: n.node_id, value: stampSec(n.heartbeat_at) }))} />}>
            +{inactive().length} inactive</V2HoverCard></Show>
        </Show>
      </div>
      <button type="button" class={s.heroLink} onClick={() => props.ctx.navigate({ screen: 'insights', view: 'v2' })}>Patterns &amp; Lineage →</button>
    </div>
  </Show>
}

function Thinking(props: Scoped) {
  const data = read<V2ReasoningRow>(props, 'session/reasoning')
  const open = (visibility?: string) => props.ctx.navigate({ screen: 'thinking', visibility })
  const segments = createMemo(() => mix.map(m => {
    const rows = data.rows().filter(r => m.kinds.includes(r.block_kind ?? ''))
    return { ...m, value: rows.reduce((a, r) => a + (r.blocks ?? 0), 0), onClick: () => open(m.id) }
  }))
  const sum = (field: 'visible_chars' | 'encrypted_bytes' | 'blocks') => data.rows().reduce((a, r) => a + (r[field] ?? 0), 0)
  const other = () => sum('blocks') - segments().reduce((a, r) => a + r.value, 0)
  return <Show when={!offline(data.banner(''))} fallback={<Unavailable hero={false} />}>
    <div class={s.micro}><span class={s.eyebrow}>01 / Reasoning</span>
      <Show when={data.rows().length} fallback={<Notice banner={data.banner('No reasoning blocks recorded.')} />}>
        <V2SegmentedBar segments={segments()} height={12} />
        <p class={s.note}>{fmtN(sum('visible_chars'))} visible chars · {fmtN(sum('encrypted_bytes'))} encrypted bytes
          <Show when={other() > 0}> · {fmtN(other())} unclassified blocks</Show></p>
        <button class={s.microLink} type="button" onClick={() => open()}>Thinking Search →</button>
      </Show>
    </div>
  </Show>
}

function Latency(props: Scoped) {
  const data = read<V2LatencyRow>(props, 'latency', '&limit=20')
  const leader = createMemo(() => data.rows().filter(r => r.row_type === 'summary' && (r.ttft_n || r.itl_n)).sort((a, b) => (b.calls ?? 0) - (a.calls ?? 0))[0])
  const open = () => props.ctx.navigate({ screen: 'insights', view: 'frontier' })
  return <Show when={!offline(data.banner(''))} fallback={<Unavailable hero={false} />}>
    <div class={s.micro}><span class={s.eyebrow}>02 / Response time</span>
      <Show when={leader()} fallback={<Notice banner={data.banner('No measured latency group.')} />}>{r => <>
        <p class={s.note}>Busiest measured group · {[r().model, r().effort, r().tool, r().node_id].filter(Boolean).join(' · ')}</p>
        <Show when={r().ttft_n}><V2LatencyTrack label="TTFT" sublabel={`${fmtN(r().ttft_n)} samples`} p50={r().percentile_ttft_ms_50} p90={r().percentile_ttft_ms_90}
          p95={r().percentile_ttft_ms_95} p99={r().percentile_ttft_ms_99} maxScale={r().percentile_ttft_ms_99 ?? r().percentile_ttft_ms_95 ?? 0}
          sampleCount={r().ttft_n} onClick={open} /></Show>
        <Show when={r().itl_n}><V2LatencyTrack label="ITL" sublabel={`${fmtN(r().itl_n)} samples`} p50={r().percentile_inter_token_latency_ms_50}
          p90={r().percentile_inter_token_latency_ms_90} p95={r().percentile_inter_token_latency_ms_95}
          maxScale={r().percentile_inter_token_latency_ms_95 ?? 0} sampleCount={r().itl_n} onClick={open} /></Show>
      </>}</Show></div>
  </Show>
}

function Signals(props: Scoped) {
  const patterns = read<V2PatternRow>(props, 'patterns', '&limit=12')
  const activity = read<V2RepoActivityRow>(props, 'repo-activity', '&limit=8&include_internal=false')
  const signals = createMemo(() => {
    const seen = new Set<string>()
    return patterns.rows().filter(r => r.row_type === 'fleet' && r.affected > 0).sort((a, b) => b.affected - a.affected)
      .filter(r => !seen.has(r.family) && seen.add(r.family)).slice(0, 3)
  })
  const recent = createMemo(() => activity.rows().filter(r => r.row_type === 'event' && (r.path || r.event_kind === 'head'))
    .sort((a, b) => (b.ts ?? 0) - (a.ts ?? 0))[0])
  const open = (id: string, node: string, tab: string) => props.ctx.openAgent(qualifySessionId(id, node), tab)
  return <Show when={!offline(patterns.banner('')) || !offline(activity.banner(''))} fallback={<Unavailable hero={false} />}>
    <div class={s.micro}><span class={s.eyebrow}>03 / Activity</span>
      <Show when={signals().length} fallback={<Notice banner={patterns.banner('No active pattern signals.')} />}>
        <div class={s.pills}><For each={signals()}>{r => {
          const target = () => r.top_sessions?.[0]
          return <V2HoverCard title={r.facet || patternInfo(r.family)[0]} class={v.v2RepeatBadge}
            detail={`${fmtNum(r.sessions)} affected sessions · ${fmtNum(r.nodes)} machines · up to ${fmtNum(r.max_in_session)} in one session`}
            onClick={target() ? () => open(target()!.session_id, target()!.node_id, patternInfo(r.family)[2]) : undefined}>
            {patternInfo(r.family)[0]} <InfoBadge tone="warn">{fmtN(r.affected)}</InfoBadge></V2HoverCard>
        }}</For></div>
      </Show>
      <Show when={recent()} fallback={<Notice banner={activity.banner('No repository changes recorded.')} />}>{r =>
        <V2HoverCard title="Latest repository change" class={s.repoChange} detail={`${stampSec(r().ts)} · ${r().node_id} · ${r().session_id || 'No attributed session'} · ${r().path || r().message}`}
          onClick={r().session_id ? () => open(r().session_id, r().node_id, 'changes') : undefined}>
          <span class={s.eyebrow}>Latest change</span><strong>{r().event_kind === 'head' ?
            `HEAD · ${r().old_sha?.slice(0, 7) || '?'} → ${r().new_sha?.slice(0, 7) || '?'}` :
            `${r().path.split(/[\\/]/).at(-1)} · ${fmtLines(r().lines_added, r().lines_removed)}`}</strong>
        </V2HoverCard>}</Show>
    </div>
  </Show>
}
