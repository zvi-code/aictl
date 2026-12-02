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

export interface V2NodeOverviewRow {
  node_id: string
  sessions: number
  clients: string[] | null
  calls: number
  errors: number
  input_tokens: number
  output_tokens: number
  cache_read_tokens: number
  cache_creation_tokens: number
  thinking_tokens: number
  nano_aiu: number
  billed_usd: number
  list_usd: number
  ttft_p50_ms: number | null
  ttft_p95_ms: number | null
  ttft_samples: number
  top_models: Array<{ model: string; calls: number }> | null
  tool_calls: number
  tool_failures: number
  blocks: number
  visible_blocks: number
  encrypted_blocks: number
  redacted_blocks: number
  chars: number
  encrypted_bytes: number
  agents: number
  hook_runs: number
  hook_failures: number
  permission_events: number
  denied: number
  heartbeat_at: number | null
  heartbeat_state: string
  version: string
  inflight: number
  ai_credits: number
  tokens: number
  error_pct: number | null
  hook_failure_pct: number | null
  denial_pct: number | null
  stale: boolean
  as_of: number
}

export interface V2LineageRow {
  cc: string | number | null
  row_type: 'component' | 'vertex' | 'edge'
  vertices: number | null
  edges: number | null
  id: string
  depth: number | null
  node_kind: string
  node_id: string
  session_id: string
  tool: string
  surface: string
  model: string
  title: string
  credits: number | null
  tokens: number | null
  spawn_depth: number | null
  alias_type: string
  alias_id: string
  src: string
  dst: string
  rel: string
}

export interface V2PatternTopSession {
  node_id: string
  session_id: string
  affected: number
  failures: number
  p95_ms: number | null
  example_ts?: string | number | null
  example_id?: string | null
  detail?: Record<string, unknown> | null
}

export interface V2PatternRow {
  family: string
  facet: string
  observations: number
  affected: number
  failures: number
  decided: number
  p50_ms: number | null
  p95_ms: number | null
  top_sessions: V2PatternTopSession[] | null
  repeating_sessions: number | null
  max_in_session: number | null
  sessions: number | null
  nodes: number | null
  spark: number[] | null
  failure_pct: number | null
  row_type: 'fleet' | 'session'
  node_id: string
  session_id: string
  example_ts: string | number | null
  example_id: string
  detail: Record<string, unknown> | null
}

export interface V2LatencyRow {
  model: string
  tool: string
  effort: string
  node_id: string
  percentile_ttft_ms_50: number | null
  percentile_ttft_ms_90: number | null
  percentile_ttft_ms_95: number | null
  percentile_ttft_ms_99: number | null
  percentile_inter_token_latency_ms_50: number | null
  percentile_inter_token_latency_ms_90: number | null
  percentile_inter_token_latency_ms_95: number | null
  percentile_duration_ms_50: number | null
  percentile_duration_ms_90: number | null
  percentile_duration_ms_95: number | null
  ttft_n: number | null
  itl_n: number | null
  duration_n: number | null
  calls: number | null
  row_type: 'summary' | 'trend'
  p50: Array<number | null> | null
  p95: Array<number | null> | null
  n: number[] | null
  populated: number | null
  axis_start_s: number | null
  step_s: number | null
  anomalies: number[] | null
}

export interface V2RepoActivityRow {
  node_id: string
  session_id: string
  repo: string
  file_changes: number | null
  files_changed: number | null
  head_moves: number | null
  lines_added: number | null
  lines_removed: number | null
  growth_bytes: number | null
  last_ts: number | null
  git_root: string
  git_branch: string
  tool: string
  title: string
  row_type: 'summary' | 'event'
  ts: number | null
  event_id: string
  event_kind: string
  action: string
  path: string
  renamed_from: string
  git_status: string
  tool_call_id: string
  attribution_confidence: string
  old_sha: string
  new_sha: string
  message: string
}

export interface V2ThinkingTraceRow {
  row_type: 'block' | 'dropped_request'
  node_id: string
  session_id: string
  request_key: string
  api_call_id: string
  ts: number | null
  agent_id: string
  turn_index: number | null
  tool: string
  model: string
  provider: string
  thinking_key: string
  block_index: number | null
  block_kind: string
  chars: number | null
  encrypted_bytes: number | null
  has_encrypted_content: boolean | null
  has_signature: boolean | null
  block_title: string
  duration_ms: number | null
  blob_hash: string
  visibility_class: string
  text: string
  thinking_tokens: number | null
  thinking_dropped_blocks: number | null
  thinking_dropped_reasons: unknown
  effort: string
  ttft_ms: number | null
  request_duration_ms: number | null
  cursor_ts: string
  cursor: string
  text_state: string
}

export function parseDynamic<T>(val: unknown): T | null {
  if (typeof val !== 'string') return (val ?? null) as T | null
  try { return JSON.parse(val) as T | null } catch { return null }
}

export function parseDrawerSessionIdentity(raw: string): { sessionId: string; nodeId?: string } {
  const pair = raw.trimStart().startsWith('[') ? parseDynamic<unknown>(raw) : null
  return Array.isArray(pair) && pair.length === 2 && pair.every(id => typeof id === 'string' && id.length > 0)
    ? { nodeId: pair[0], sessionId: pair[1] }
    : { sessionId: raw }
}

export function qualifySessionId(sessionId: string, nodeId?: string): string {
  const identity = parseDrawerSessionIdentity(sessionId)
  const node = identity.nodeId ?? nodeId
  return node ? JSON.stringify([node, identity.sessionId]) : sessionId
}

const sessionParts = ['detail', 'reasoning', 'workflows', 'fusion', 'cache', 'compactions', 'permissions',
  'hooks', 'aliases', 'waterfall', 'thinking'] as const
export type V2SessionPart = typeof sessionParts[number]

export function v2SessionReads(sessionId: string, nodeId?: string): { part: V2SessionPart; url: string }[] {
  const identity = parseDrawerSessionIdentity(sessionId)
  return sessionParts.map(part => ({ part, url: v2Url(`/api/v2/session/${part}`,
    { session_id: identity.sessionId, node: identity.nodeId ?? nodeId }) }))
}

export class V2ReadError extends Error {
  constructor(message: string, readonly status: number, readonly offline: boolean) {
    super(message)
    this.name = 'V2ReadError'
  }
}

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
    let offline = false
    try {
      const body = await res.json() as { error?: unknown; offline?: unknown } | null
      if (typeof body?.error === 'string' && body.error) detail = body.error
      offline = res.status === 404 && body?.offline === true
    } catch { /* ignore */ }
    throw new V2ReadError(detail, res.status, offline)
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
  if (val === 0) return '0 AIU'
  return `${val >= 100 ? val.toFixed(1) : val >= 1 ? val.toFixed(2) : val.toFixed(4)} AIU`
}
