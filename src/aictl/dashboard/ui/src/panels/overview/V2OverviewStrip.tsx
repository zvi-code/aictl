import { createEffect, createSignal, onCleanup, Show, untrack } from 'solid-js'
import type { PanelProps } from '../types'
import { Stat } from '../../ui/Stat'
import { PanelState } from '../../ui/PanelState'
import { fmtN, fmtUsd } from '../../design/format'
import {
  fetchV2,
  fmtCredits,
  type V2FusionDailyRow,
  type V2HooksDailyRow,
  type V2OverviewRow,
} from '../../data/v2'
import type { BoardRange } from '../../data/contract.gen'
import styles from '../v2/v2Panels.module.css'

export default function V2OverviewStrip(props: PanelProps) {
  const ctx = untrack(() => props.ctx)
  const [loading, setLoading] = createSignal(true)
  const [error, setError] = createSignal<string | null>(null)
  const [kpi, setKpi] = createSignal<V2OverviewRow | null>(null)
  const [fusionRuns, setFusionRuns] = createSignal<{ runs: number; degraded: number }>({ runs: 0, degraded: 0 })
  const [hookStats, setHookStats] = createSignal<{ runs: number; failures: number }>({ runs: 0, failures: 0 })
  const [liveCount, setLiveCount] = createSignal<number>(0)

  const load = (since: number | undefined, until: number | undefined, node: string | undefined) => {
    const controller = new AbortController()
    const params = { since, until, node }
    setLoading(true)
    setError(null)
    Promise.all([
      fetchV2<V2OverviewRow>('/api/v2/overview', params, controller.signal),
      fetchV2<V2FusionDailyRow>('/api/v2/fusion', params, controller.signal).catch(() => ({ view: 'fusion.daily', count: 0, rows: [] })),
      fetchV2<V2HooksDailyRow>('/api/v2/hooks', params, controller.signal).catch(() => ({ view: 'hooks.daily', count: 0, rows: [] })),
      fetchV2('/api/v2/live', { minutes: 30 }, controller.signal).catch(() => ({ view: 'live.inflight', count: 0, rows: [] })),
    ]).then(([ov, fus, hks, lv]) => {
      if (controller.signal.aborted) return
      setKpi(ov.rows[0] ?? null)
      setFusionRuns({
        runs: fus.rows.reduce((s, r) => s + Number(r.runs ?? 0), 0),
        degraded: fus.rows.reduce((s, r) => s + Number(r.degraded ?? 0), 0),
      })
      setHookStats({
        runs: hks.rows.reduce((s, r) => s + Number(r.runs ?? 0), 0),
        failures: hks.rows.reduce((s, r) => s + Number(r.failures ?? 0), 0),
      })
      setLiveCount(lv.count)
      setLoading(false)
    }).catch((err: unknown) => {
      if (controller.signal.aborted) return
      setError(err instanceof Error ? err.message : String(err))
      setLoading(false)
    })
    return () => controller.abort()
  }

  createEffect(
    () => {
      const range = ctx.board('range') as BoardRange | undefined
      const node = ctx.scope() === 'node' ? (ctx.nodeId() ?? undefined) : undefined
      return { since: range?.since, until: range?.until, node, rev: ctx.revision() }
    },
    ({ since, until, node }) => {
      const cancel = load(since, until, node)
      onCleanup(cancel)
    },
  )

  return <div class={styles.wrap}>
    <Show when={error()}>
      {msg => <PanelState state="error" message={msg()} />}
    </Show>
    <Show when={!error() && loading() && !kpi()}>
      <PanelState state="loading" />
    </Show>
    <Show when={kpi()}>{row =>
      <div class={styles.grid}>
        <Stat
          label="AI Credits (AIU)"
          value={fmtCredits(row().ai_credits, row().nano_aiu)}
          detail={row().nano_aiu != null ? `${fmtN(row().nano_aiu)} nano-AIU` : 'Not reported'}
        />
        <Stat
          label="Direct Billed Cost"
          value={row().billed_cost_usd != null && row().billed_cost_usd! > 0 ? fmtUsd(row().billed_cost_usd!) : '—'}
          detail={row().estimated_list_usd != null ? `List est: ${fmtUsd(row().estimated_list_usd!)}` : undefined}
        />
        <Stat
          label="Thinking Tokens"
          value={fmtN(row().thinking_tokens ?? 0)}
          detail={row().output_tokens ? `${((100 * Number(row().thinking_tokens ?? 0)) / Math.max(1, Number(row().output_tokens))).toFixed(1)}% of output` : undefined}
        />
        <Stat
          label="Prompt Cache Hit"
          value={row().cache_hit_pct != null ? `${Number(row().cache_hit_pct).toFixed(1)}%` : '—'}
          detail={`${fmtN(row().cache_read_tokens ?? 0)} read · ${fmtN(row().cache_creation_tokens ?? 0)} write`}
        />
        <Stat
          label="Tests & Edits"
          value={`${fmtN(row().test_runs ?? 0)} tests`}
          detail={`${fmtN(row().test_failures ?? 0)} failed · ${fmtN(row().edits ?? 0)} edits`}
        />
        <Stat
          label="Permission Denials"
          value={fmtN(row().permission_denials ?? 0)}
          detail={`${fmtN(row().tool_calls ?? 0)} tool calls`}
        />
        <Stat
          label="Fused Replies"
          value={fmtN(fusionRuns().runs)}
          detail={fusionRuns().degraded ? `${fmtN(fusionRuns().degraded)} degraded` : '0 degraded'}
        />
        <Stat
          label="Hook Executions"
          value={fmtN(hookStats().runs)}
          detail={`${fmtN(hookStats().failures)} failures · ${fmtN(liveCount())} live in-flight`}
        />
      </div>
    }</Show>
  </div>
}
