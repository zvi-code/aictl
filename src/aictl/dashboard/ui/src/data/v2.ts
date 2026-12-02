// Typed client helpers for Layout 15 /api/v2/* endpoints.

export type V2Response<T = Record<string, unknown>> = {
  view: string
  count: number
  rows: T[]
}

export type V2OverviewRow = {
  active_sessions?: number | null
  nodes?: number | null
  requests?: number | null
  request_errors?: number | null
  request_error_pct?: number | null
  input_tokens?: number | null
  output_tokens?: number | null
  cache_read_tokens?: number | null
  cache_creation_tokens?: number | null
  thinking_tokens?: number | null
  nano_aiu?: number | null
  ai_credits?: number | null
  estimated_list_usd?: number | null
  billed_cost_usd?: number | null
  duration_ms_sum?: number | null
  tool_calls?: number | null
  tool_errors?: number | null
  test_runs?: number | null
  test_failures?: number | null
  edits?: number | null
  permission_denials?: number | null
  cache_hit_pct?: number | null
}

export type V2ModelEfficiencyRow = {
  repository?: string
  tool?: string
  surface?: string
  model?: string
  effort?: string
  sessions?: number
  calls?: number
  errors?: number
  error_pct?: number
  input_tokens?: number
  output_tokens?: number
  cache_read_tokens?: number
  cache_creation_tokens?: number
  thinking_tokens?: number
  nano_aiu?: number
  ai_credits?: number
  estimated_list_usd?: number | null
  billed_cost_usd?: number | null
  avg_duration_ms?: number | null
  cache_hit_pct?: number | null
  thinking_share_pct?: number | null
}

export type V2FusionDailyRow = {
  synthetic_model?: string
  pattern?: string
  primary_model?: string
  final_source_model?: string
  outcome?: string
  runs?: number
  degraded?: number
  requests?: number
  ai_credits?: number
  avg_duration_ms?: number | null
}

export type V2HooksDailyRow = {
  tool?: string
  hook_type?: string
  source?: string
  runs?: number
  failures?: number
  failure_pct?: number
  avg_duration_ms?: number | null
}

export type V2SkillsDailyRow = {
  tool?: string
  name?: string
  trigger?: string
  source?: string
  plugin_name?: string
  uses?: number
  ref_uses?: number
}

export type V2ReasoningRow = {
  tool?: string
  model?: string
  provider?: string
  block_kind?: string
  blocks?: number
  sessions?: number
  visible_chars?: number
  encrypted_bytes?: number
  signed_blocks?: number
  avg_duration_ms?: number | null
}

export type V2SchemaDriftRow = {
  node_id?: string
  tool?: string
  cli_version?: string
  source_kind?: string
  entity_type?: string
  unknown_count?: number
  unknown_keys?: unknown
  observed_count?: number
  sample_count?: number
  first_seen_at?: string | number | null
  last_seen_at?: string | number | null
}

export type V2MvHealthRow = {
  Name?: string
  SourceTable?: string
  IsEnabled?: boolean | string
  IsHealthy?: boolean | string
  MaterializedTo?: string | number | null
  LastRun?: string | number | null
  LastRunResult?: string | null
  EffectiveDateTime?: string | number | null
}

export type V2QueryParams = Record<string, string | number | boolean | undefined | null>

export function v2Url(route: string, params?: V2QueryParams): string {
  if (!params) return route
  const qs = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === '') continue
    qs.set(k, String(v))
  }
  const encoded = qs.toString()
  return encoded ? `${route}?${encoded}` : route
}

export async function fetchV2<T = Record<string, unknown>>(
  route: string,
  params?: V2QueryParams,
  signal?: AbortSignal,
): Promise<V2Response<T>> {
  const res = await fetch(v2Url(route, params), { signal })
  if (!res.ok) {
    let detail = `HTTP ${res.status}`
    try {
      const body = await res.json() as { error?: string }
      if (body?.error) detail = body.error
    } catch { /* ignore */ }
    throw new Error(detail)
  }
  return await res.json() as V2Response<T>
}

export function parseJsonMaybe(value: unknown): unknown {
  if (typeof value !== 'string') return value
  const trimmed = value.trim()
  if (!trimmed || (trimmed[0] !== '{' && trimmed[0] !== '[')) return value
  try {
    return JSON.parse(trimmed)
  } catch {
    return value
  }
}

export function fmtCredits(aiCredits: number | null | undefined, nanoAiu?: number | null): string {
  const val = aiCredits != null && Number.isFinite(aiCredits)
    ? aiCredits
    : nanoAiu != null && Number.isFinite(nanoAiu)
      ? nanoAiu / 1e9
      : null
  if (val == null) return '—'
  return `${val >= 100 ? val.toFixed(1) : val >= 1 ? val.toFixed(2) : val.toFixed(4)} AIU`
}
