import type { DetailAgent, FlowEvent, ToolDetailRow } from '../data/contract.gen'
import { FILE_KINDS, fileSubtitles, kindOf, nameOf, placeOf, type FileKind } from './instructionFiles'
import { number, records, text } from './shared'

/** Whether the pane of what the session loaded is open, kept per browser. */
export const FLOW_CONTEXT_PREF = 'aictl-pref-flow-context'

/** The MCP answer the Integrations tab reads: `/api/session-mcp-usage` here, the session's `records?part=mcp` elsewhere. */
export type McpRead = {
  servers: readonly { server_name: string; call_count: number; err_count: number }[]
  configured_servers?: readonly string[]
}

export type LoadedFile = {
  path: string; name: string; kind: FileKind; scope: string; folder: string; subtitle?: string
  tokens?: number; how?: string; ts?: number; observed: boolean
}
export type ServerFact = { name: string; state: string; tools?: number; calls?: number; failed?: number }
/** A tool the session called; `groups` its calls by program, subagent type, skill or host (they add up to `calls`). */
export type ToolFact = { name: string; server?: string; calls?: number; failed?: number; loaded: number; listed: boolean; groups?: readonly ToolDetailRow[] }
export type SkillFact = { name: string; uses?: number; loaded: number; available: boolean; tokens?: number }
export type ModelFact = { model: string; calls?: number; tokens?: number; loaded: number }
export type ContextFacts = {
  files: LoadedFile[]
  /** Instruction files that can affect the session, loaded or not. */
  filesInScope?: number
  /** Of the files in scope, those the session loaded. */
  filesInScopeLoaded: number
  servers: ServerFact[]
  tools: ToolFact[]
  /** The agent's tool count as the tool reported it at its last model call. */
  toolsAvailable?: number
  skills: SkillFact[]
  /** Copilot reports its skill section as a count only ("Skills: 7 skills"), without names. */
  skillsAvailable?: number
  models: ModelFact[]
  window?: number
  peak?: number
  last?: number
  /** The session detail has been read: the whole-session numbers are known, not only the loaded steps. */
  whole: boolean
}

const MCP_TOOL = /^mcp__([^_].*?)__(.+)$/
const LISTED_SERVER = /^(.*) \(MCP\)(?:: (\d+) tools)?$/
const SKILL_COUNT = /^Skills: (\d+) skills$/

const bump = <K>(map: Map<K, number>, key: K, by = 1) => map.set(key, (map.get(key) ?? 0) + by)
const byName = <T extends { name: string }>(a: T, b: T) => a.name.localeCompare(b.name)

function parts(detail?: DetailAgent) {
  const breakdown = detail?.context?.breakdown
  return records(breakdown?.parts) ?? []
}
const partItems = (detail: DetailAgent | undefined, ...keys: string[]) =>
  parts(detail).filter(part => keys.includes(text(part.key) ?? '')).flatMap(part => records(part.items) ?? [])

/** Files of the session's context: those it was seen loading and those its context breakdown counts, with their tokens. */
function filesOf(detail?: DetailAgent): LoadedFile[] {
  const source = detail?.context_files
  const root = source?.git_root ?? undefined
  const files = new Map<string, LoadedFile>()
  const add = (path: string, row: Record<string, unknown>, observed: boolean, sourceHow?: string): LoadedFile => {
    const known = files.get(path)
    const ts = number(row.ts) || undefined, how = text(row.how) || sourceHow
    if (known) {
      known.observed ||= observed
      if (ts != null && (known.ts == null || ts < known.ts)) { known.ts = ts; known.how = how ?? known.how }
      known.how ??= how
      return known
    }
    const kind = kindOf(path), place = placeOf(path, root)
    const scope = text(row.scope) || (place.scope === 'repository' ? 'project' : place.scope === 'user' ? 'user' : root ? 'outside' : 'not reported')
    const file = { path, name: nameOf(path, kind), kind, folder: place.folder, scope, ts, how, observed }
    files.set(path, file)
    return file
  }
  for (const row of source?.loaded ?? []) { const path = text(row.path); if (path) add(path, row, true) }
  for (const row of source?.files ?? []) { const path = text(row.path); if (path && row.loaded === true) add(path, row, true) }
  // Instruction files in the context breakdown (Claude Code's memory files, Copilot's system prompt sections).
  for (const part of ['memory_files', 'system_prompt']) for (const item of partItems(detail, part)) {
    const path = text(item.path)
    if (!path) continue
    const file = add(path, item, false, part === 'memory_files' ? 'memory' : part)
    const tokens = number(item.tokens)
    if (tokens != null) file.tokens = (file.tokens ?? 0) + tokens
  }
  const result = [...files.values()]
  const subtitles = fileSubtitles(result)
  for (const file of result) file.subtitle = subtitles.get(file.path)
  return result.sort((a, b) => FILE_KINDS.indexOf(a.kind) - FILE_KINDS.indexOf(b.kind)
    || Number(b.scope === 'project') - Number(a.scope === 'project') || (b.tokens ?? -1) - (a.tokens ?? -1)
    || byName(a, b) || a.path.localeCompare(b.path))
}

function serversOf(detail: DetailAgent | undefined, tools: readonly ToolFact[], mcp?: McpRead): ServerFact[] {
  const servers = new Map<string, ServerFact & { called: Set<string> }>()
  const get = (name: string) => {
    let server = servers.get(name)
    if (!server) servers.set(name, server = { name, state: '', called: new Set() })
    return server
  }
  for (const name of mcp?.configured_servers ?? []) get(name).state ||= 'configured'
  // Claude Code lists a server's deferred tools as "server (MCP): 12 tools".
  for (const item of partItems(detail, 'tools_listed')) {
    const match = LISTED_SERVER.exec(text(item.name) ?? '')
    if (match) { const server = get(match[1]); server.tools = Number(match[2] ?? 1); server.state = 'tools listed' }
  }
  for (const item of partItems(detail, 'mcp_instructions')) {
    const name = text(item.name)
    if (name) get(name).state ||= 'instructions loaded'
  }
  for (const row of records(detail?.otel?.mcp_servers) ?? []) {
    const name = text(row.name)
    if (name && text(row.state)) get(name).state = text(row.state)!
  }
  for (const tool of tools) {
    if (!tool.server) continue
    const server = get(tool.server)
    if ((tool.calls ?? tool.loaded) > 0) server.called.add(tool.name)
    server.calls = (server.calls ?? 0) + (tool.calls ?? 0)
    server.failed = (server.failed ?? 0) + (tool.failed ?? 0)
  }
  for (const row of mcp?.servers ?? []) {
    const server = get(row.server_name)
    // The usage read counts every call of the server; it wins over the sum of the tools read so far.
    server.calls = Math.max(server.calls ?? 0, row.call_count)
    server.failed = Math.max(server.failed ?? 0, row.err_count)
  }
  return [...servers.values()].map(({ called, ...server }) => ({
    ...server,
    tools: server.tools ?? (called.size || undefined),
    state: server.state || (server.calls ? 'called' : 'seen'),
  })).sort((a, b) => (b.calls ?? 0) - (a.calls ?? 0) || byName(a, b))
}

/** What the session had loaded and used: from the session detail when it is read, and from the flow's loaded events. */
export function contextFacts(detail: DetailAgent | undefined, events: readonly FlowEvent[], mcp?: McpRead): ContextFacts {
  const toolsLoaded = new Map<string, number>()
  const skillsLoaded = new Map<string, number>()
  const skillsReported = new Set<string>()
  const modelsLoaded = new Map<string, number>()
  for (const event of events) {
    // A stored tool call names its tool in `to`; a telemetry one in `name` (as chartModel.workOf reads them).
    if (event.type === 'tool_use' && (event.to || event.name)) bump(toolsLoaded, (event.to || event.name)!)
    else if (event.type === 'skill_event' && event.name) {
      if (event.phase === 'invoked') bump(skillsLoaded, event.name)
      else if (event.phase === 'reported' || event.phase === 'loaded') skillsReported.add(event.name)
    } else if (event.type === 'api_call' && event.model) bump(modelsLoaded, event.model)
  }

  const tools = new Map<string, ToolFact>()
  for (const row of detail?.tool_totals ?? []) {
    const groups = row.details?.length === 1 && !row.details[0].kind ? undefined : row.details
    tools.set(row.name, { name: row.name, server: row.mcp_server || undefined, calls: row.calls, failed: row.failed, groups,
      loaded: toolsLoaded.get(row.name) ?? 0, listed: false })
  }
  for (const item of partItems(detail, 'tools_listed')) {
    const name = text(item.name)
    if (!name || LISTED_SERVER.test(name)) continue
    const known = tools.get(name)
    if (known) known.listed = true
    else tools.set(name, { name, calls: detail ? 0 : undefined, loaded: toolsLoaded.get(name) ?? 0, listed: true })
  }
  for (const [name, count] of toolsLoaded) {
    if (!tools.has(name)) tools.set(name, { name, server: MCP_TOOL.exec(name)?.[1], loaded: count, listed: false })
  }

  const skills = new Map<string, SkillFact>()
  let skillsAvailable: number | undefined
  for (const row of detail?.skills ?? []) {
    skills.set(row.name, { name: row.name, uses: row.uses, loaded: skillsLoaded.get(row.name) ?? 0, available: true })
  }
  for (const item of partItems(detail, 'skills')) {
    const name = text(item.name)
    if (!name) continue
    const count = SKILL_COUNT.exec(name)
    if (count) { skillsAvailable = Number(count[1]); continue }
    const known = skills.get(name)
    if (known) { known.tokens = number(item.tokens); continue }
    skills.set(name, { name, uses: detail ? 0 : undefined, loaded: 0, available: true, tokens: number(item.tokens) })
  }
  const inContext = detail?.otel?.in_context?.skills
  if (Array.isArray(inContext)) for (const name of inContext) {
    if (typeof name === 'string' && name && !skills.has(name)) skills.set(name, { name, uses: 0, loaded: 0, available: true })
  }
  for (const name of new Set([...skillsLoaded.keys(), ...skillsReported])) {
    if (!skills.has(name)) skills.set(name, { name, loaded: skillsLoaded.get(name) ?? 0, available: skillsReported.has(name) })
  }

  const models = new Map<string, ModelFact>()
  for (const row of detail?.by_model ?? []) {
    if (row.model) models.set(row.model, { model: row.model, calls: row.msgs, tokens: row.tokens, loaded: modelsLoaded.get(row.model) ?? 0 })
  }
  for (const model of detail?.agent?.models ?? []) if (model && !models.has(model)) models.set(model, { model, loaded: modelsLoaded.get(model) ?? 0 })
  for (const [model, count] of modelsLoaded) if (!models.has(model)) models.set(model, { model, loaded: count })

  const toolList = [...tools.values()].sort((a, b) => (b.calls ?? b.loaded) - (a.calls ?? a.loaded) || byName(a, b))
  const context = detail?.context
  const breakdown = context?.breakdown
  const reported = breakdown?.reported
  const files = filesOf(detail)
  // The files found in the project's folders, and how many of them the session loaded: the loaded files also hold
  // files outside the project (the user's own), so "4 loaded of 2 in scope" compared two lists.
  const inScope = new Set((detail?.context_files?.files ?? []).map(row => text(row.path)).filter(Boolean))
  return {
    files,
    filesInScope: detail?.context_files?.read ? detail.context_files.total : undefined,
    filesInScopeLoaded: files.filter(file => inScope.has(file.path)).length,
    servers: serversOf(detail, toolList, mcp),
    tools: toolList,
    toolsAvailable: context?.available_tools ?? undefined,
    skills: [...skills.values()].sort((a, b) => (b.uses ?? b.loaded) - (a.uses ?? a.loaded) || byName(a, b)),
    skillsAvailable,
    models: [...models.values()].sort((a, b) => (b.calls ?? b.loaded) - (a.calls ?? a.loaded) || a.model.localeCompare(b.model)),
    window: context?.prompt_limit ?? number(breakdown?.limit) ??
      (reported && typeof reported === 'object' && !Array.isArray(reported) ? number((reported as Record<string, unknown>).limit) : undefined),
    peak: context?.peak ?? undefined,
    last: context?.last ?? undefined,
    whole: detail != null,
  }
}
