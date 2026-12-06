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

export type V2QueryParams = Record<string, string | number | boolean | readonly string[] | undefined | null>

export type ConfigValue = null | boolean | number | string | ConfigValue[] | { [key: string]: ConfigValue }
export interface ToolPosture {
  otel_enabled: boolean | null; otel_endpoint: string; otel_protocol: string; thinking_mode: string
  subagents: string; autonomy_permissions: string; pinned_model: string; auto_update: boolean | null
  launch_at_startup: boolean | null; hooks_count: number; mcp_count: number; env_vars_set: number
  config_files_present: number; config_files_total: number; configured_knobs: number
}
export interface ConfigTool {
  node_id: string; tool: string; project_path: string; ts: number | null; source: 'snapshot' | 'local'; observed_in_window: boolean | null
  inventory_reported: { mcp_count: boolean; hooks_count: boolean }; posture: ToolPosture
  sections: { id: string; title: string; total_rows: number; rows: {
    key: string; label: string; value: ConfigValue; scope: string; source: string; risky: boolean
  }[] }[]
  scopes: { layer: string; path: string; present: boolean | null; format: string; catalog: boolean; platform: string }[]
  mcp_inventory: { name: string; transport: string; scope: string; source: string; status: string }[]
  hook_inventory: { event: string; matcher: string; command: string; layer: string; source: string; is_aictl: boolean }[]
  env_vars: { name: string; value: string; set: boolean; masked: boolean; source: string }[]; hints: string[]
}
export interface ConfigFileItem {
  node_id: string; tool: string; category: string; scope: string; project_path: string; path: string; name: string
  tokens: number | null; lines: number | null; size_bytes: number | null; mtime: number | null
  meta: Record<string, ConfigValue>; load_policy: string; open_url: string | null; modified_in_window: boolean | null
}
export interface ConfigProject {
  project: string; short_name: string; nodes: string[]; tools: string[]; repositories: string[]
  total_files: number; total_tokens: number
  counts: Record<'instructions' | 'rules' | 'skills' | 'agents' | 'memory' | 'commands' | 'hooks' | 'config' | 'hidden', number>
  active_sessions_30d: number; sessions_in_window: number; recent_changes_7d: number; files: ConfigFileItem[]
}
export interface ConfigInventory {
  view: 'governance.atlas'; nodes: string[]
  summary: { node_count: number; tool_count: number; project_count: number; global_item_count: number; drift_count: number }
  tools: ConfigTool[]; projects: ConfigProject[]; global_items: ConfigFileItem[]
  drift: { tool: string; field: keyof ToolPosture; same_project: boolean; values: { node_id: string; project_path: string; value: ConfigValue }[] }[]
}
export interface LayerItem {
  node_id: string; tool: string; scope: string; path: string; name: string; key: string; value: ConfigValue
  tokens: number | null; lines: number | null; mtime: number | null; overrides: { layer: string; path: string; key: string }[]
  inherited: boolean; open_url: string | null; line?: number | null; risky?: boolean; locked?: boolean
  effective?: boolean | null; category?: string; load_policy?: string
}
export type LayerGroup = 'prompts' | 'rules' | 'skills' | 'custom_agents' | 'memory' | 'commands' | 'hooks' | 'mcp_servers' | 'config_files' | 'model_pins' | 'restrictions' | 'settings'
export type ConfigLayer = { layer: string } & Record<LayerGroup, LayerItem[]>
type TokenBudget = { always_loaded_tokens: number; on_demand_tokens: number }
export interface ProjectConfig {
  view: 'governance.project'; project: string; nodes: string[]; layers: ConfigLayer[]; other_layers: ConfigLayer[]
  effective_summary: TokenBudget & {
    posture: (Pick<ToolPosture, 'pinned_model' | 'otel_enabled' | 'otel_endpoint' | 'otel_protocol' | 'thinking_mode' | 'subagents' | 'autonomy_permissions'> &
      { node_id: string; tool: string; project_path: string; coverage: 'project_snapshot' | 'inherited_only' })[]
    model_pins: Pick<LayerItem, 'node_id' | 'tool' | 'key' | 'value' | 'scope' | 'path'>[]
    token_totals_by_node: (TokenBudget & { node_id: string })[]; recently_modified: ConfigFileItem[]; recently_modified_count: number
  }
}
export interface ConfigLoad { path: string; name: string; how: string; ts: number | null; agent_id: string; open_url: string | null }
export interface ConfigAgent {
  node_id: string; session_id: string; title: string; tool: string; surface: string; project_path: string; repository: string
  model: string; is_live: boolean; started_at: number | null; last_activity_at: number | null
  loaded_prompts: ConfigLoad[]; loaded_skills: ConfigLoad[]; loaded_agents: ConfigLoad[]; loaded_other: ConfigLoad[]; loaded_count: number
  config_events: { event_id: string; ts: number | null; kind: string; trigger: string; agent_id: string; interaction_id: string;
    turn_index: number | null; detail: Record<string, ConfigValue> }[]; config_change_count: number
  drawer: { id: string; tabs: { flow: 'flow'; thinking: 'thinking'; loaded: 'instructions' } }
}
export interface GovernanceEndpoints {
  atlas: ConfigInventory; project: ProjectConfig; agents: { view: 'governance.agent_runtime'; count: number; rows: ConfigAgent[] }
}
export const governanceUrl = (part: keyof GovernanceEndpoints, params?: V2QueryParams) => v2Url(`/api/v2/governance/${part}`, params)
export const fetchGovernance = <K extends keyof GovernanceEndpoints>(part: K, params?: V2QueryParams, signal?: AbortSignal) =>
  fetchV2Json<GovernanceEndpoints[K]>(governanceUrl(part, params), signal)

type Measurement = number | null
export type InsightIdentity = { node_id: string; session_id: string }
type Hit = InsightIdentity & { calls: number }
type CreditHit = Hit & { credits: Measurement }
type ErrorHit = Hit & { errors: number }
type Usage = { nano_aiu: Measurement; ai_credits: Measurement; list_usd: Measurement }

export type RhythmRow = Usage & {
  dow: number; hour: number; calls: number; sessions: number; errors: number; error_pct: Measurement
  input_tokens: Measurement; output_tokens: Measurement; cache_hit_pct: Measurement; ttft_p50_ms: Measurement
  top_model: string; top_sessions: CreditHit[]
}
export type FrontierRow = Usage & {
  model: string; effort: string; tool: string; calls: number; sessions: number; errors: number; error_pct: Measurement
  ttft_p50_ms: Measurement; ttft_p90_ms: Measurement; ttft_p95_ms: Measurement; ttft_n: number
  itl_p50_ms: Measurement; itl_p95_ms: Measurement; itl_n: number
  duration_p50_ms: Measurement; duration_p95_ms: Measurement; duration_n: number
  input_tokens: Measurement; output_tokens: Measurement; cache_read_tokens: Measurement; cache_creation_tokens: Measurement
  thinking_tokens: Measurement; cache_hit_pct: Measurement; thinking_share_pct: Measurement; usd_per_1k_out: Measurement
  thinking_dropped_calls: number; ws_fallbacks: number; top_sessions: CreditHit[]
}
export type CacheExpiryRow = {
  ttl_group: string; requests: number; sessions: number; same_model_pct: Measurement; cache_hit_pct: Measurement
  avg_cache_creation: Measurement; avg_cache_read: Measurement; avg_input: Measurement; list_usd: Measurement; top_sessions: CreditHit[]
} & ({ row_type: 'by_gap'; gap_bucket: string; bucket_order: number } |
  { row_type: 'by_ratio'; ttl_ratio_bucket: string; ratio_order: number })
export type CompactionRow =
  | { row_type: 'summary'; kind: string; tool: string; events: number; sessions: number; avg_before_tokens: Measurement
    avg_after_tokens: Measurement; avg_drop_pct: Measurement; p50_before_tokens: Measurement; p90_before_tokens: Measurement
    total_dropped_tokens: Measurement; top_sessions: Hit[] }
  | (InsightIdentity & { row_type: 'event'; ts: Measurement; kind: string; trigger: string; tool: string; before_tokens: Measurement
    after_tokens: Measurement; dropped_tokens: Measurement; dropped_messages: Measurement; preserved_messages: Measurement; title: string; repository: string })
  | { row_type: 'prefix_split'; kind: string; tool: string; events: number; sessions: number; p50_prefix_bytes: Measurement
    p50_suffix_bytes: Measurement; p50_cumulative_credits: Measurement; top_sessions: Hit[] }
export type ToolQuadrantRow =
  | { row_type: 'tool'; tool_name: string; category: string; mcp_server: string; calls: number; sessions: number; errors: number
    error_pct: Measurement; p50_duration_ms: Measurement; p95_duration_ms: Measurement; p50_output_bytes: Measurement
    p95_output_bytes: Measurement; total_output_bytes: Measurement; tests: number; test_failures: number; edits: number; denied: number
    confirm_wait_p50_ms: Measurement; confirm_wait_total_ms: Measurement; top_sessions: ErrorHit[] }
  | { row_type: 'hook'; hook_type: string; tool: string; runs: number; failures: number; failure_pct: Measurement
    p50_ms: Measurement; p95_ms: Measurement; total_ms: Measurement; sessions: number; top_sessions: ErrorHit[] }
  | { row_type: 'permission'; decision: string; tool_name: string; events: number; sessions: number; sandbox_bypasses: number
    assisted: number; p50_wait_ms: Measurement; total_wait_ms: Measurement; top_sessions: Hit[] }
export type OrchestrationRow =
  | { row_type: 'delegation'; bucket: '0 (solo)' | '1-2' | '3-5' | '6-15' | '16+'; bucket_order: number; sessions: number
    p50_credits: Measurement; p90_credits: Measurement; p50_calls: Measurement; p50_tools: Measurement
    child_credit_share_pct: Measurement; top_sessions: (CreditHit & { title: string; subagents: number })[] }
  | (InsightIdentity & { row_type: 'fusion_run'; title: string; fusion_id: string
    phases: { phase_kind: string; model: string; duration_ms: Measurement; status: string }[]; outcome: string
    primary_model: string; final_model: string; total_duration_ms: Measurement; nano_aiu: Measurement; ai_credits: Measurement; ts: Measurement })
  | (InsightIdentity & { row_type: 'autopilot'; title: string; objective_id: string; status: string; updated_at: Measurement })
export type DeliveryRow = Usage & {
  repository: string; sessions: number; active_sessions: number; calls: number; cache_hit_pct: Measurement
  tool_calls: number; tool_error_pct: Measurement; edits: number; lines_added: Measurement; lines_removed: Measurement
  test_runs: number; test_failures: number; test_pass_pct: Measurement; commits: number; head_moves: number
  credits_per_commit: Measurement; last_ts: Measurement; tools: string[]; top_models: string[]
  top_sessions: (InsightIdentity & { title: string; credits: Measurement; commits: number })[]
}
export type ProcessSummaryRow = {
  row_type: 'summary'
  sessions: number; sessions_with_todos: number; sessions_open_todos: number; sessions_blocked_todos: number
  sessions_active_todos: number; sessions_with_plan: number; sessions_task_complete: number
  sessions_with_checkpoints: number; sessions_with_objectives: number
  todos_total: number; todos_done: number; todos_in_progress: number; todos_blocked: number; todos_pending: number
  deps_total: number; completion_pct: Measurement
}
export type ProcessProjectRow = {
  row_type: 'by_project'
  repository: string; sessions: number; sessions_with_todos: number; sessions_open_todos: number
  sessions_blocked_todos: number; sessions_with_plan: number; sessions_task_complete: number
  todos_total: number; todos_done: number; todos_in_progress: number; todos_blocked: number; todos_pending: number
  completion_pct: Measurement
  top_sessions: (InsightIdentity & { title: string; todos_total: number; todos_done: number; todos_blocked: number })[]
}
export type ProcessSessionRow = InsightIdentity & {
  row_type: 'session'
  tool: string; title: string; repository: string; started_at: Measurement; last_activity_at: Measurement
  todos_total: number; todos_done: number; todos_in_progress: number; todos_blocked: number; todos_pending: number
  deps_count: number; current_todo: string; blocked_todo: string
  has_plan: boolean; task_complete: boolean; checkpoints: number; objectives: number
}
export type ProcessInsightRow = ProcessSummaryRow | ProcessProjectRow | ProcessSessionRow
export interface InsightEndpoints {
  rhythm: RhythmRow; frontier: FrontierRow; 'cache-expiry': CacheExpiryRow; compaction: CompactionRow
  'tool-quadrant': ToolQuadrantRow; orchestration: OrchestrationRow; delivery: DeliveryRow; process: ProcessInsightRow
}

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

export interface V2TodoItem {
  id: string
  title: string
  description?: string | null
  status: string
  created_at?: number | null
  updated_at?: number | null
  started_at?: number | null
  completed_at?: number | null
  active_ms?: number | null
  depends_on?: string[]
  blocks?: string[]
  depth?: number
}

export interface V2TodoTransition {
  ts: number | null
  source: string
  op: string
  summary: string
  status?: string | null
  todo_ids?: string[]
  tool_call_id?: string | null
  agent_id?: string | null
  turn_index?: number | null
  counts?: { total: number; done: number; in_progress: number; blocked: number; pending: number }
}

export interface V2TodoState {
  source: string
  total: number
  completed: number
  in_progress: number
  pending: number
  blocked: number
  cancelled: number
  by_status: Record<string, number>
  current: Array<{ id: string; title: string }>
  blocked_items: Array<{ id: string; title: string; description?: string }>
  updated_at?: number | null
  items: V2TodoItem[]
  deps: Array<[string, string]>
  transitions: V2TodoTransition[]
}

export interface V2PlanDoc {
  ts: number | null
  title: string
  size_bytes?: number | null
  preview?: string | null
  content?: string | null
}

export interface V2TaskCompletion {
  seq?: number | null
  ts: number | null
  agent_id?: string | null
  title: string
  success?: boolean | null
  preview?: string | null
  content?: string | null
}

export interface V2CheckpointDoc {
  kind: string
  seq?: number | null
  ts: number | null
  agent_id?: string | null
  title: string
  size_bytes?: number | null
  preview?: string | null
  content?: string | null
}

export interface V2ObjectiveDoc {
  objective_id?: number | null
  status: string
  autopilot_origin?: string | null
  turn_count?: number | null
  continuation_count?: number | null
  resume_count?: number | null
  token_count?: number | null
  credit_count_nano_aiu?: number | null
  pause_reason?: string | null
  created_at?: number | null
  updated_at?: number | null
  preview?: string | null
  completion_summary?: string | null
}

export interface V2ProcessMilestone {
  ts: number | null
  kind: string
  event_type: string
  name: string
  status?: string | null
  agent_id?: string | null
  turn_index?: number | null
  tool_call_id?: string | null
  counts?: { total: number; done: number; in_progress: number; blocked: number; pending: number }
  todo_ids?: string[]
  preview?: string | null
}

export interface V2SessionProcess {
  node_id: string
  session_id: string
  tool: string
  title: string
  repository: string
  project_path: string
  started_at?: number | null
  ended_at?: number | null
  last_activity_at?: number | null
  end_reason?: string | null
  last_mode?: string | null
  task_complete: boolean
  todos_total: number
  todos_completed: number
  todos_ext?: Record<string, unknown> | null
  todos: V2TodoState | null
  plan: V2PlanDoc | null
  task_completions: V2TaskCompletion[]
  checkpoints: V2CheckpointDoc[]
  objectives: V2ObjectiveDoc[]
  inbox_count: number
  milestones: V2ProcessMilestone[]
}

const sessionParts = ['detail', 'process', 'reasoning', 'workflows', 'fusion', 'cache', 'compactions', 'permissions',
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
    if (Array.isArray(v)) {
      for (const value of v) if (value !== '') qs.append(k, value)
    } else qs.set(k, String(v))
  }
  const encoded = qs.toString()
  return encoded ? `${route}?${encoded}` : route
}

export async function fetchV2<T = Record<string, unknown>>(
  route: string,
  params?: V2QueryParams,
  signal?: AbortSignal,
): Promise<V2Response<T>> {
  return fetchV2Json<V2Response<T>>(v2Url(route, params), signal)
}

async function fetchV2Json<T>(url: string, signal?: AbortSignal): Promise<T> {
  const res = await fetch(url, { signal })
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
  return await res.json() as T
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
