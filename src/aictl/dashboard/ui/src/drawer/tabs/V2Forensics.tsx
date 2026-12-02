import { createEffect, createSignal, For, onCleanup, Show } from 'solid-js'
import type { TabProps } from '../shared'
import { Stat } from '../../ui/Stat'
import { PanelState } from '../../ui/PanelState'
import { fmtMs, fmtN, fmtUsd } from '../../design/format'
import { fetchV2, fmtCredits, parseJsonMaybe, type V2ReasoningRow } from '../../data/v2'
import styles from '../../panels/v2/v2Panels.module.css'

type Row = Record<string, unknown>

export default function V2Forensics(props: TabProps) {
  const [loading, setLoading] = createSignal(true)
  const [error, setError] = createSignal<string | null>(null)
  const [detail, setDetail] = createSignal<Row | null>(null)
  const [reasoning, setReasoning] = createSignal<V2ReasoningRow[]>([])
  const [workflows, setWorkflows] = createSignal<Row[]>([])
  const [fusion, setFusion] = createSignal<Row[]>([])
  const [cache, setCache] = createSignal<Row[]>([])
  const [compactions, setCompactions] = createSignal<Row[]>([])
  const [permissions, setPermissions] = createSignal<Row[]>([])
  const [hooks, setHooks] = createSignal<Row[]>([])
  const [aliases, setAliases] = createSignal<Row[]>([])
  const [waterfall, setWaterfall] = createSignal<Row[]>([])

  const sid = () => {
    const a = props.agent()
    return props.session() || a?.native_session_id || a?.session_id || a?.native_id || props.entry.id
  }

  createEffect(
    () => sid(),
    id => {
      if (!id) return
      const controller = new AbortController()
      setLoading(true)
      setError(null)
      const empty = { view: '', count: 0, rows: [] as Row[] }
      Promise.all([
        fetchV2<Row>('/api/v2/session/detail', { session_id: id }, controller.signal).catch(() => empty),
        fetchV2<V2ReasoningRow>('/api/v2/session/reasoning', { session_id: id }, controller.signal).catch(() => ({ view: '', count: 0, rows: [] as V2ReasoningRow[] })),
        fetchV2<Row>('/api/v2/session/workflows', { session_id: id }, controller.signal).catch(() => empty),
        fetchV2<Row>('/api/v2/session/fusion', { session_id: id }, controller.signal).catch(() => empty),
        fetchV2<Row>('/api/v2/session/cache', { session_id: id }, controller.signal).catch(() => empty),
        fetchV2<Row>('/api/v2/session/compactions', { session_id: id }, controller.signal).catch(() => empty),
        fetchV2<Row>('/api/v2/session/permissions', { session_id: id }, controller.signal).catch(() => empty),
        fetchV2<Row>('/api/v2/session/hooks', { session_id: id }, controller.signal).catch(() => empty),
        fetchV2<Row>('/api/v2/session/aliases', { session_id: id }, controller.signal).catch(() => empty),
        fetchV2<Row>('/api/v2/session/waterfall', { session_id: id }, controller.signal).catch(() => empty),
      ]).then(([det, reas, wf, fus, ca, comp, perm, hks, als, wat]) => {
        if (controller.signal.aborted) return
        setDetail(det.rows[0] ?? null)
        setReasoning(reas.rows)
        setWorkflows(wf.rows)
        setFusion(fus.rows)
        setCache(ca.rows)
        setCompactions(comp.rows)
        setPermissions(perm.rows)
        setHooks(hks.rows)
        setAliases(als.rows)
        setWaterfall(wat.rows)
        setLoading(false)
        props.onAnswer?.()
      }).catch((err: unknown) => {
        if (controller.signal.aborted) return
        setError(err instanceof Error ? err.message : String(err))
        setLoading(false)
      })
      onCleanup(() => controller.abort())
    },
  )

  const capabilities = () => {
    const raw = parseJsonMaybe(detail()?.capabilities)
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? Object.entries(raw as Record<string, unknown>) : []
  }

  const observedSources = () => {
    const raw = parseJsonMaybe(detail()?.observed_sources)
    return Array.isArray(raw) ? raw.map(String) : []
  }

  const objectives = () => {
    const raw = parseJsonMaybe(detail()?.objectives)
    return Array.isArray(raw) ? raw as Row[] : []
  }

  const cache1hTokens = () => waterfall().reduce((sum, r) => sum + Number(r.cache_creation_1h_tokens ?? 0), 0)
  const speeds = () => [...new Set(waterfall().map(r => String(r.speed ?? '')).filter(Boolean))]
  const geos = () => [...new Set(waterfall().map(r => String(r.inference_geo ?? '')).filter(Boolean))]

  return <div class={styles.wrap}>
    <Show when={error()}>
      {msg => <PanelState state="error" message={msg()} />}
    </Show>
    <Show when={!error() && loading() && !detail()}>
      <PanelState state="loading" />
    </Show>
    <Show when={!error() && (!loading() || detail())}>
      <div class={styles.section}>
        <div class={styles.sectionHead}>
          <h3 class={styles.sectionTitle}>Billing, Surface &amp; Provenance</h3>
          <span class={styles.muted}>{String(detail()?.surface || detail()?.client_name || detail()?.tool || '—')} · {String(detail()?.cost_quality || '—')}</span>
        </div>
        <div class={styles.grid}>
          <Stat
            label="AI Credits (AIU)"
            value={fmtCredits(undefined, detail()?.nano_aiu as number | null)}
            detail={detail()?.nano_aiu != null ? `${fmtN(Number(detail()?.nano_aiu))} nano-AIU` : undefined}
          />
          <Stat
            label="Direct Billed Cost"
            value={detail()?.billed_cost_usd != null && Number(detail()?.billed_cost_usd) > 0 ? fmtUsd(Number(detail()?.billed_cost_usd)) : '—'}
            detail={detail()?.estimated_list_usd != null ? `List est: ${fmtUsd(Number(detail()?.estimated_list_usd))}` : undefined}
          />
          <Stat
            label="1h Cache Creation"
            value={fmtN(cache1hTokens())}
            detail={[speeds().length ? `speed: ${speeds().join(', ')}` : '', geos().length ? `geo: ${geos().join(', ')}` : ''].filter(Boolean).join(' · ') || 'tokens'}
          />
          <Stat
            label="Autopilot Objectives"
            value={fmtN(objectives().length)}
            detail={observedSources().length ? `sources: ${observedSources().join(', ')}` : undefined}
          />
        </div>
        <Show when={capabilities().length > 0}>
          <div class={styles.pills}>
            <For each={capabilities()}>{([k, v]) =>
              <span class={`${styles.pill} ${v ? styles.ok : styles.muted}`}>{k}: {String(v)}</span>
            }</For>
          </div>
        </Show>
      </div>

      <div class={styles.section}>
        <div class={styles.sectionHead}>
          <h3 class={styles.sectionTitle}>Provider-Aware Reasoning ({reasoning().length})</h3>
          <span class={styles.muted}>session_thinking by provider &amp; block_kind</span>
        </div>
        <Show when={reasoning().length > 0} fallback={<div class={styles.empty}>No thinking blocks recorded for this session.</div>}>
          <div class={styles.tableWrap}>
            <table class={styles.table}>
              <thead>
                <tr>
                  <th>Provider</th>
                  <th>Block Kind</th>
                  <th>Model</th>
                  <th class={styles.num}>Blocks</th>
                  <th class={styles.num}>Visible Chars</th>
                  <th class={styles.num}>Encrypted Bytes</th>
                  <th class={styles.num}>Signed</th>
                  <th class={styles.num}>Avg Duration</th>
                </tr>
              </thead>
              <tbody>
                <For each={reasoning()}>{r => <tr>
                  <td class={styles.mono}>{r.provider || '—'}</td>
                  <td>{r.block_kind || '—'}</td>
                  <td class={styles.mono}>{r.model || '—'}</td>
                  <td class={styles.num}>{fmtN(r.blocks ?? 0)}</td>
                  <td class={styles.num}>{fmtN(r.visible_chars ?? 0)}</td>
                  <td class={styles.num}>{fmtN(r.encrypted_bytes ?? 0)}</td>
                  <td class={styles.num}>{fmtN(r.signed_blocks ?? 0)}</td>
                  <td class={styles.num}>{r.avg_duration_ms != null ? fmtMs(Number(r.avg_duration_ms)) : '—'}</td>
                </tr>}</For>
              </tbody>
            </table>
          </div>
        </Show>
      </div>

      <div class={styles.section}>
        <div class={styles.sectionHead}>
          <h3 class={styles.sectionTitle}>Workflow DAG &amp; Subagent Credits ({workflows().length})</h3>
          <span class={styles.muted}>agents_current + workflow_runs_current + workflow_credit_charges</span>
        </div>
        <Show when={workflows().length > 0} fallback={<div class={styles.empty}>No subagents or workflow runs recorded.</div>}>
          <div class={styles.tableWrap}>
            <table class={styles.table}>
              <thead>
                <tr>
                  <th>Agent</th>
                  <th>Workflow</th>
                  <th>Status</th>
                  <th>Model / Effort</th>
                  <th class={styles.num}>Depth</th>
                  <th class={styles.num}>Reqs / Tools</th>
                  <th class={styles.num}>AIU Credits</th>
                  <th class={styles.num}>Charged</th>
                </tr>
              </thead>
              <tbody>
                <For each={workflows()}>{w => <tr>
                  <td class={styles.mono}>{String(w.agent_name || w.agent_type || w.agent_id || '—')}</td>
                  <td>{String(w.workflow_name || '—')}</td>
                  <td class={w.cancelled ? styles.warn : String(w.status) === 'failed' ? styles.bad : styles.ok}>
                    {String(w.status || '—')}{w.cancelled ? ' (cancelled)' : ''}
                  </td>
                  <td class={styles.mono}>{String(w.model || w.requested_model || '—')}{w.resolved_effort ? ` · ${String(w.resolved_effort)}` : ''}</td>
                  <td class={styles.num}>{fmtN(Number(w.spawn_depth ?? 0))}</td>
                  <td class={styles.num}>{fmtN(Number(w.request_count ?? 0))} / {fmtN(Number(w.tool_call_count ?? 0))}</td>
                  <td class={styles.num}>{fmtCredits(undefined, w.nano_aiu as number | null)}</td>
                  <td class={styles.num}>{fmtCredits(undefined, w.charged_nano_aiu as number | null)}</td>
                </tr>}</For>
              </tbody>
            </table>
          </div>
        </Show>
      </div>

      <div class={styles.section}>
        <div class={styles.sectionHead}>
          <h3 class={styles.sectionTitle}>Fused Replies ({fusion().length})</h3>
          <span class={styles.muted}>fusion_runs + fusion_phases</span>
        </div>
        <Show when={fusion().length > 0} fallback={<div class={styles.empty}>No fused replies in this session.</div>}>
          <div class={styles.tableWrap}>
            <table class={styles.table}>
              <thead>
                <tr>
                  <th>Synthetic Model</th>
                  <th>Pattern / Policy</th>
                  <th>Primary → Final</th>
                  <th>Outcome</th>
                  <th class={styles.num}>Phases</th>
                  <th class={styles.num}>Duration</th>
                  <th class={styles.num}>Credits</th>
                </tr>
              </thead>
              <tbody>
                <For each={fusion()}>{f => <tr>
                  <td class={styles.mono}>{String(f.synthetic_model || '—')}</td>
                  <td>{String(f.pattern || '—')} · {String(f.policy || '—')}</td>
                  <td class={styles.mono}>{String(f.primary_model || '—')} → {String(f.final_source_model || '—')}</td>
                  <td class={f.degraded_reason ? styles.warn : styles.ok}>
                    {String(f.outcome || '—')}{f.degraded_reason ? ` (${String(f.degraded_reason)})` : ''}
                  </td>
                  <td class={styles.num}>{fmtN(Number(f.phase_count ?? 0))}</td>
                  <td class={styles.num}>{f.duration_ms != null ? fmtMs(Number(f.duration_ms)) : '—'}</td>
                  <td class={styles.num}>{fmtCredits(f.ai_credits as number | null, f.nano_aiu as number | null)}</td>
                </tr>}</For>
              </tbody>
            </table>
          </div>
        </Show>
      </div>

      <div class={styles.section}>
        <div class={styles.sectionHead}>
          <h3 class={styles.sectionTitle}>Prompt-Cache Diagnostics &amp; Compactions ({cache().length} cache · {compactions().length} compactions)</h3>
          <span class={styles.muted}>cache_diagnostics + compactions_and_rollovers</span>
        </div>
        <Show when={compactions().length > 0} fallback={<div class={styles.empty}>No compactions or context rollovers recorded.</div>}>
          <div class={styles.tableWrap}>
            <table class={styles.table}>
              <thead>
                <tr>
                  <th>Kind / Trigger</th>
                  <th>Outcome</th>
                  <th>Window</th>
                  <th class={styles.num}>Before → After</th>
                  <th class={styles.num}>Removed</th>
                  <th class={styles.num}>Duration</th>
                  <th>Summarizer</th>
                </tr>
              </thead>
              <tbody>
                <For each={compactions()}>{c => <tr>
                  <td>{String(c.kind || '—')} · {String(c.trigger || '—')}</td>
                  <td class={c.success === false ? styles.bad : styles.ok}>{String(c.outcome || (c.success === false ? 'failed' : 'ok'))}</td>
                  <td class={styles.mono}>{String(c.prev_window_id || '')}{c.window_id ? ` → ${String(c.window_id)}` : '—'}</td>
                  <td class={styles.num}>{fmtN(Number(c.before_tokens ?? 0))} → {fmtN(Number(c.after_tokens ?? 0))}</td>
                  <td class={styles.num}>{fmtN(Number(c.tokens_removed ?? 0))}</td>
                  <td class={styles.num}>{c.duration_ms != null ? fmtMs(Number(c.duration_ms)) : '—'}</td>
                  <td class={styles.mono}>{String(c.summarizer_model || '—')}</td>
                </tr>}</For>
              </tbody>
            </table>
          </div>
        </Show>
      </div>

      <div class={styles.section}>
        <div class={styles.sectionHead}>
          <h3 class={styles.sectionTitle}>Permissions &amp; Hook Executions ({permissions().length} perms · {hooks().length} hooks)</h3>
          <span class={styles.muted}>permission_events + hook_executions</span>
        </div>
        <Show when={permissions().length > 0}>
          <div class={styles.tableWrap}>
            <table class={styles.table}>
              <thead>
                <tr>
                  <th>Kind</th>
                  <th>Decision</th>
                  <th>Source</th>
                  <th>Assisted / Bypass</th>
                  <th class={styles.num}>Wait</th>
                  <th>Intention</th>
                </tr>
              </thead>
              <tbody>
                <For each={permissions()}>{p => <tr>
                  <td>{String(p.kind || '—')}</td>
                  <td class={String(p.decision) === 'denied' ? styles.bad : styles.ok}>{String(p.decision || '—')}</td>
                  <td>{String(p.decision_source || '—')}</td>
                  <td>{[p.assisted_approval_status, p.request_sandbox_bypass ? 'sandbox-bypass' : ''].filter(Boolean).join(' · ') || '—'}</td>
                  <td class={styles.num}>{p.wait_ms != null ? fmtMs(Number(p.wait_ms)) : '—'}</td>
                  <td class={styles.wrapCell}>{String(p.intention || '—')}</td>
                </tr>}</For>
              </tbody>
            </table>
          </div>
        </Show>
        <Show when={hooks().length > 0} fallback={<Show when={permissions().length === 0}><div class={styles.empty}>No permission events or hooks recorded.</div></Show>}>
          <div class={styles.tableWrap}>
            <table class={styles.table}>
              <thead>
                <tr>
                  <th>Hook Type</th>
                  <th>Tool</th>
                  <th>Source</th>
                  <th>Decision</th>
                  <th class={styles.num}>Exit</th>
                  <th class={styles.num}>Duration</th>
                  <th class={styles.num}>Overhead</th>
                </tr>
              </thead>
              <tbody>
                <For each={hooks()}>{h => <tr>
                  <td class={styles.mono}>{String(h.hook_type || '—')}</td>
                  <td class={styles.mono}>{String(h.tool_name || h.tool || '—')}</td>
                  <td>{String(h.source || '—')}</td>
                  <td class={h.success === false ? styles.bad : styles.ok}>{String(h.decision || (h.success === false ? 'failed' : 'ok'))}</td>
                  <td class={styles.num}>{h.exit_code != null ? String(h.exit_code) : '—'}</td>
                  <td class={styles.num}>{h.duration_ms != null ? fmtMs(Number(h.duration_ms)) : '—'}</td>
                  <td class={styles.num}>{h.overhead_ms != null ? fmtMs(Number(h.overhead_ms)) : '—'}</td>
                </tr>}</For>
              </tbody>
            </table>
          </div>
        </Show>
      </div>

      <div class={styles.section}>
        <div class={styles.sectionHead}>
          <h3 class={styles.sectionTitle}>Cross-Surface Aliases &amp; Lineage ({aliases().length})</h3>
          <span class={styles.muted}>session_aliases (ahp-chat:// ↔ copilotcli:/, OTel trace links)</span>
        </div>
        <Show when={aliases().length > 0} fallback={<div class={styles.empty}>No cross-surface session aliases recorded.</div>}>
          <div class={styles.tableWrap}>
            <table class={styles.table}>
              <thead>
                <tr>
                  <th>Alias Type</th>
                  <th>Alias ID</th>
                  <th>Tool</th>
                </tr>
              </thead>
              <tbody>
                <For each={aliases()}>{a => <tr>
                  <td>{String(a.alias_type || '—')}</td>
                  <td class={`${styles.mono} ${styles.wrapCell}`}>{String(a.alias_id || '—')}</td>
                  <td>{String(a.tool || '—')}</td>
                </tr>}</For>
              </tbody>
            </table>
          </div>
        </Show>
      </div>
    </Show>
  </div>
}
