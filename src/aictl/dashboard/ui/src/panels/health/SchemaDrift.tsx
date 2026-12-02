import { createEffect, createSignal, For, onCleanup, Show } from 'solid-js'
import { Stat } from '../../ui/Stat'
import { PanelState } from '../../ui/PanelState'
import { fmtN } from '../../design/format'
import {
  fetchV2,
  parseJsonMaybe,
  type V2MvHealthRow,
  type V2SchemaDriftRow,
} from '../../data/v2'
import styles from '../v2/v2Panels.module.css'

export default function SchemaDrift() {
  const [loading, setLoading] = createSignal(true)
  const [error, setError] = createSignal<string | null>(null)
  const [mvs, setMvs] = createSignal<V2MvHealthRow[]>([])
  const [drift, setDrift] = createSignal<V2SchemaDriftRow[]>([])
  const [verify, setVerify] = createSignal<Record<string, unknown> | null>(null)
  const [showAllDrift, setShowAllDrift] = createSignal(false)

  createEffect(
    () => showAllDrift(),
    all => {
      const controller = new AbortController()
      setLoading(true)
      setError(null)
      Promise.all([
        fetchV2<V2MvHealthRow>('/api/v2/mv-health', undefined, controller.signal),
        fetchV2<V2SchemaDriftRow>('/api/v2/schema-drift', { all: all ? 1 : 0 }, controller.signal),
        fetchV2<Record<string, unknown>>('/api/v2/verify', undefined, controller.signal).catch(() => ({ view: 'verify.ground_truth', count: 0, rows: [] })),
      ]).then(([mvRes, driftRes, verRes]) => {
        if (controller.signal.aborted) return
        setMvs(mvRes.rows)
        setDrift(driftRes.rows)
        setVerify(verRes.rows[0] ?? null)
        setLoading(false)
      }).catch((err: unknown) => {
        if (controller.signal.aborted) return
        setError(err instanceof Error ? err.message : String(err))
        setLoading(false)
      })
      onCleanup(() => controller.abort())
    },
  )

  const healthyCount = () => mvs().filter(r => String(r.IsHealthy).toLowerCase() === 'true' && String(r.IsEnabled).toLowerCase() === 'true').length
  const unknownDriftRows = () => drift().filter(r => Number(r.unknown_count ?? 0) > 0)

  const formatKeys = (raw: unknown): string => {
    const parsed = parseJsonMaybe(raw)
    if (Array.isArray(parsed)) return parsed.map(String).join(', ')
    return typeof raw === 'string' ? raw : ''
  }

  return <div class={styles.wrap}>
    <Show when={error()}>
      {msg => <PanelState state="error" message={msg()} />}
    </Show>
    <Show when={!error() && loading() && mvs().length === 0}>
      <PanelState state="loading" />
    </Show>
    <Show when={!error() && (!loading() || mvs().length > 0)}>
      <div class={styles.grid}>
        <Stat
          label="Materialized Views"
          value={`${healthyCount()} / ${mvs().length}`}
          detail="enabled and healthy"
        />
        <Stat
          label="Schema Drift Entities"
          value={fmtN(unknownDriftRows().length)}
          detail="with unmapped upstream keys"
        />
        <Show when={verify()}>{v => <>
          <Stat
            label="Copilot API Call ID"
            value={`${fmtN(Number(v().copilot_usage_with_api_id ?? 0))} / ${fmtN(Number(v().copilot_usage_reqs ?? 0))}`}
            detail="usage records correlated"
          />
          <Stat
            label="Hygiene Violations"
            value={fmtN(
              Number(v().zero_http_sentinels ?? 0)
              + Number(v().zero_thinking_ms ?? 0)
              + Number(v().epoch0_req_ts ?? 0)
              + Number(v().unknown_models ?? 0)
              + Number(v().mv_null_hour_rows ?? 0)
            )}
            detail="zero sentinels · epoch0 · null MV hours"
          />
        </>}</Show>
      </div>

      <div class={styles.section}>
        <div class={styles.sectionHead}>
          <h3 class={styles.sectionTitle}>Native Materialized Views ({mvs().length})</h3>
          <span class={styles.muted}>Layout 15 entity *_current + aggregate rollups</span>
        </div>
        <div class={styles.tableWrap}>
          <table class={styles.table}>
            <thead>
              <tr>
                <th>Materialized View</th>
                <th>Source Table</th>
                <th>Enabled</th>
                <th>Healthy</th>
                <th>Last Run Result</th>
              </tr>
            </thead>
            <tbody>
              <For each={mvs()}>{mv => {
                const ok = String(mv.IsEnabled).toLowerCase() === 'true' && String(mv.IsHealthy).toLowerCase() === 'true'
                return <tr>
                  <td class={styles.mono}>{mv.Name}</td>
                  <td class={styles.mono}>{mv.SourceTable}</td>
                  <td class={String(mv.IsEnabled).toLowerCase() === 'true' ? styles.ok : styles.bad}>{String(mv.IsEnabled)}</td>
                  <td class={ok ? styles.ok : styles.bad}>{String(mv.IsHealthy)}</td>
                  <td>{mv.LastRunResult || '—'}</td>
                </tr>
              }}</For>
            </tbody>
          </table>
        </div>
      </div>

      <div class={styles.section}>
        <div class={styles.sectionHead}>
          <h3 class={styles.sectionTitle}>Upstream Tool Schema Drift ({drift().length})</h3>
          <label class={styles.muted}>
            <input type="checkbox" checked={showAllDrift()} onChange={e => setShowAllDrift(e.currentTarget.checked)} /> Show known entities too
          </label>
        </div>
        <Show when={drift().length > 0} fallback={<div class={styles.empty}>No unmapped upstream keys observed.</div>}>
          <div class={styles.tableWrap}>
            <table class={styles.table}>
              <thead>
                <tr>
                  <th>Tool</th>
                  <th>CLI Version</th>
                  <th>Source</th>
                  <th>Entity Type</th>
                  <th class={styles.num}>Unknown</th>
                  <th class={styles.num}>Samples</th>
                  <th>Unknown Keys</th>
                </tr>
              </thead>
              <tbody>
                <For each={drift()}>{row => <tr>
                  <td>{row.tool}</td>
                  <td class={styles.mono}>{row.cli_version || '—'}</td>
                  <td>{row.source_kind}</td>
                  <td class={styles.mono}>{row.entity_type}</td>
                  <td class={`${styles.num} ${Number(row.unknown_count ?? 0) > 0 ? styles.warn : ''}`}>{fmtN(row.unknown_count ?? 0)}</td>
                  <td class={styles.num}>{fmtN(row.sample_count ?? 0)}</td>
                  <td class={`${styles.mono} ${styles.wrapCell}`}>{formatKeys(row.unknown_keys) || '—'}</td>
                </tr>}</For>
              </tbody>
            </table>
          </div>
        </Show>
      </div>
    </Show>
  </div>
}
