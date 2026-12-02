import { createEffect, createSignal, For, onCleanup, Show, untrack } from 'solid-js'
import type { CardProps } from './InsightCard'
import { PanelState } from '../../ui/PanelState'
import { fmtMs, fmtN, fmtUsd } from '../../design/format'
import {
  fetchV2,
  fmtCredits,
  type V2FusionDailyRow,
  type V2HooksDailyRow,
  type V2ModelEfficiencyRow,
  type V2ReasoningRow,
  type V2SkillsDailyRow,
} from '../../data/v2'
import styles from '../v2/v2Panels.module.css'

export default function V2Insights(props: CardProps) {
  const ctx = untrack(() => props.ctx)
  const [loading, setLoading] = createSignal(true)
  const [error, setError] = createSignal<string | null>(null)
  const [models, setModels] = createSignal<V2ModelEfficiencyRow[]>([])
  const [fusion, setFusion] = createSignal<V2FusionDailyRow[]>([])
  const [hooks, setHooks] = createSignal<V2HooksDailyRow[]>([])
  const [skills, setSkills] = createSignal<V2SkillsDailyRow[]>([])
  const [reasoning, setReasoning] = createSignal<V2ReasoningRow[]>([])

  createEffect(
    () => ({
      since: props.since,
      until: props.until,
      node: ctx.scope() === 'node' ? (ctx.nodeId() ?? undefined) : undefined,
      rev: ctx.revision(),
    }),
    ({ since, until, node }) => {
      const controller = new AbortController()
      setLoading(true)
      setError(null)
      const params = { since, until, node, limit: 50 }
      Promise.all([
        fetchV2<V2ModelEfficiencyRow>('/api/v2/models', params, controller.signal),
        fetchV2<V2FusionDailyRow>('/api/v2/fusion', params, controller.signal).catch(() => ({ view: '', count: 0, rows: [] as V2FusionDailyRow[] })),
        fetchV2<V2HooksDailyRow>('/api/v2/hooks', params, controller.signal).catch(() => ({ view: '', count: 0, rows: [] as V2HooksDailyRow[] })),
        fetchV2<V2SkillsDailyRow>('/api/v2/skills', params, controller.signal).catch(() => ({ view: '', count: 0, rows: [] as V2SkillsDailyRow[] })),
        fetchV2<V2ReasoningRow>('/api/v2/session/reasoning', { since }, controller.signal).catch(() => ({ view: '', count: 0, rows: [] as V2ReasoningRow[] })),
      ]).then(([m, f, h, s, r]) => {
        if (controller.signal.aborted) return
        setModels(m.rows)
        setFusion(f.rows)
        setHooks(h.rows)
        setSkills(s.rows)
        setReasoning(r.rows)
        setLoading(false)
      }).catch((err: unknown) => {
        if (controller.signal.aborted) return
        setError(err instanceof Error ? err.message : String(err))
        setLoading(false)
      })
      onCleanup(() => controller.abort())
    },
  )

  return <div class={styles.wrap}>
    <h2>Layout 15 Telemetry, Credits &amp; Fusion</h2>
    <Show when={error()}>
      {msg => <PanelState state="error" message={msg()} />}
    </Show>
    <Show when={!error() && loading() && models().length === 0}>
      <PanelState state="loading" />
    </Show>
    <Show when={!error() && (!loading() || models().length > 0)}>
      <div class={styles.section}>
        <div class={styles.sectionHead}>
          <h3 class={styles.sectionTitle}>Model &amp; Surface Efficiency ({models().length})</h3>
          <span class={styles.muted}>session_hourly_rollup_mv · AI credits, dual cost, cache hit %, thinking share %</span>
        </div>
        <div class={styles.tableWrap}>
          <table class={styles.table}>
            <thead>
              <tr>
                <th>Repository</th>
                <th>Tool / Surface</th>
                <th>Model / Effort</th>
                <th class={styles.num}>Calls</th>
                <th class={styles.num}>Err %</th>
                <th class={styles.num}>Cache %</th>
                <th class={styles.num}>Think %</th>
                <th class={styles.num}>AI Credits</th>
                <th class={styles.num}>Billed USD</th>
                <th class={styles.num}>List Est</th>
              </tr>
            </thead>
            <tbody>
              <For each={models()}>{row => <tr>
                <td>{row.repository || '—'}</td>
                <td>{row.tool}{row.surface ? ` · ${row.surface}` : ''}</td>
                <td class={styles.mono}>{row.model || '—'}{row.effort ? ` (${row.effort})` : ''}</td>
                <td class={styles.num}>{fmtN(row.calls ?? 0)}</td>
                <td class={`${styles.num} ${Number(row.error_pct ?? 0) > 5 ? styles.warn : ''}`}>{Number(row.error_pct ?? 0).toFixed(1)}%</td>
                <td class={styles.num}>{Number(row.cache_hit_pct ?? 0).toFixed(1)}%</td>
                <td class={styles.num}>{Number(row.thinking_share_pct ?? 0).toFixed(1)}%</td>
                <td class={styles.num}>{fmtCredits(row.ai_credits, row.nano_aiu)}</td>
                <td class={styles.num}>{row.billed_cost_usd != null && row.billed_cost_usd > 0 ? fmtUsd(row.billed_cost_usd) : '—'}</td>
                <td class={styles.num}>{row.estimated_list_usd != null ? fmtUsd(row.estimated_list_usd) : '—'}</td>
              </tr>}</For>
            </tbody>
          </table>
        </div>
      </div>

      <div class={styles.section}>
        <div class={styles.sectionHead}>
          <h3 class={styles.sectionTitle}>Fused Replies ({fusion().length})</h3>
          <span class={styles.muted}>daily_fusion_mv</span>
        </div>
        <Show when={fusion().length > 0} fallback={<div class={styles.empty}>No fusion runs recorded in this period.</div>}>
          <div class={styles.tableWrap}>
            <table class={styles.table}>
              <thead>
                <tr>
                  <th>Synthetic Model</th>
                  <th>Pattern</th>
                  <th>Primary → Final</th>
                  <th>Outcome</th>
                  <th class={styles.num}>Runs</th>
                  <th class={styles.num}>Degraded</th>
                  <th class={styles.num}>AI Credits</th>
                  <th class={styles.num}>Avg Duration</th>
                </tr>
              </thead>
              <tbody>
                <For each={fusion()}>{row => <tr>
                  <td class={styles.mono}>{row.synthetic_model || '—'}</td>
                  <td>{row.pattern || '—'}</td>
                  <td class={styles.mono}>{row.primary_model || '—'} → {row.final_source_model || '—'}</td>
                  <td>{row.outcome || '—'}</td>
                  <td class={styles.num}>{fmtN(row.runs ?? 0)}</td>
                  <td class={`${styles.num} ${Number(row.degraded ?? 0) > 0 ? styles.warn : ''}`}>{fmtN(row.degraded ?? 0)}</td>
                  <td class={styles.num}>{fmtCredits(row.ai_credits)}</td>
                  <td class={styles.num}>{row.avg_duration_ms != null ? fmtMs(Number(row.avg_duration_ms)) : '—'}</td>
                </tr>}</For>
              </tbody>
            </table>
          </div>
        </Show>
      </div>

      <div class={styles.section}>
        <div class={styles.sectionHead}>
          <h3 class={styles.sectionTitle}>Provider-Aware Reasoning Breakdown ({reasoning().length})</h3>
          <span class={styles.muted}>session_thinking</span>
        </div>
        <Show when={reasoning().length > 0} fallback={<div class={styles.empty}>No thinking blocks recorded in this period.</div>}>
          <div class={styles.tableWrap}>
            <table class={styles.table}>
              <thead>
                <tr>
                  <th>Provider</th>
                  <th>Block Kind</th>
                  <th>Tool</th>
                  <th>Model</th>
                  <th class={styles.num}>Blocks</th>
                  <th class={styles.num}>Visible Chars</th>
                  <th class={styles.num}>Encrypted Bytes</th>
                  <th class={styles.num}>Signed</th>
                </tr>
              </thead>
              <tbody>
                <For each={reasoning()}>{row => <tr>
                  <td class={styles.mono}>{row.provider || '—'}</td>
                  <td>{row.block_kind || '—'}</td>
                  <td>{row.tool || '—'}</td>
                  <td class={styles.mono}>{row.model || '—'}</td>
                  <td class={styles.num}>{fmtN(row.blocks ?? 0)}</td>
                  <td class={styles.num}>{fmtN(row.visible_chars ?? 0)}</td>
                  <td class={styles.num}>{fmtN(row.encrypted_bytes ?? 0)}</td>
                  <td class={styles.num}>{fmtN(row.signed_blocks ?? 0)}</td>
                </tr>}</For>
              </tbody>
            </table>
          </div>
        </Show>
      </div>

      <div class={styles.section}>
        <div class={styles.sectionHead}>
          <h3 class={styles.sectionTitle}>Hook Health &amp; Skill References ({hooks().length} hooks · {skills().length} skills)</h3>
          <span class={styles.muted}>daily_hook_health_mv + daily_skill_usage_mv</span>
        </div>
        <Show when={hooks().length > 0}>
          <div class={styles.tableWrap}>
            <table class={styles.table}>
              <thead>
                <tr>
                  <th>Tool</th>
                  <th>Hook Type</th>
                  <th>Source</th>
                  <th class={styles.num}>Runs</th>
                  <th class={styles.num}>Failures</th>
                  <th class={styles.num}>Fail %</th>
                  <th class={styles.num}>Avg Duration</th>
                </tr>
              </thead>
              <tbody>
                <For each={hooks()}>{row => <tr>
                  <td>{row.tool}</td>
                  <td class={styles.mono}>{row.hook_type || '—'}</td>
                  <td>{row.source || '—'}</td>
                  <td class={styles.num}>{fmtN(row.runs ?? 0)}</td>
                  <td class={`${styles.num} ${Number(row.failures ?? 0) > 0 ? styles.bad : ''}`}>{fmtN(row.failures ?? 0)}</td>
                  <td class={styles.num}>{Number(row.failure_pct ?? 0).toFixed(1)}%</td>
                  <td class={styles.num}>{row.avg_duration_ms != null ? fmtMs(Number(row.avg_duration_ms)) : '—'}</td>
                </tr>}</For>
              </tbody>
            </table>
          </div>
        </Show>
        <Show when={skills().length > 0}>
          <div class={styles.tableWrap}>
            <table class={styles.table}>
              <thead>
                <tr>
                  <th>Skill</th>
                  <th>Tool</th>
                  <th>Trigger</th>
                  <th>Plugin</th>
                  <th class={styles.num}>Total Uses</th>
                  <th class={styles.num}>Ref Invocations</th>
                </tr>
              </thead>
              <tbody>
                <For each={skills()}>{row => <tr>
                  <td class={styles.mono}>{row.name}</td>
                  <td>{row.tool}</td>
                  <td>{row.trigger || '—'}</td>
                  <td>{row.plugin_name || '—'}</td>
                  <td class={styles.num}>{fmtN(row.uses ?? 0)}</td>
                  <td class={styles.num}>{fmtN(row.ref_uses ?? 0)}</td>
                </tr>}</For>
              </tbody>
            </table>
          </div>
        </Show>
      </div>
    </Show>
  </div>
}
