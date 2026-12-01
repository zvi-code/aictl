import type { DetailAgent, DetailCheckpointFiles, DetailMemoryVersions, FlowEvent } from '../data/contract.gen'
import { withProjects } from '../data/filters'
import { contextFacts, type McpRead } from '../drawer/flowContextModel'
import { callGroup, skillOfCall, toolKey } from '../drawer/flowSteps'
import { absentSide, memoryDiffPath } from '../drawer/MemoryViews'
import { errorPath, filePath, promptPath, skillPath, toolPath } from '../drawer/OtherDetail'
import { fileDetail, path } from '../drawer/shared'
import { windowQuery } from '../panels/overview/b/patternsModel'
import type { Detail, PanelContext } from '../panels/types'
import type { Answers } from './bundle'
import { saved } from './derive'
import { answerKey } from './urlKey'

/** The session window a copy is saved from, as the detail reads need it. */
export interface DetailSource {
  ctx: PanelContext
  /** The drawer's entry id (what /api/board/agent reads take). */
  entry: string
  /** The session id the session routes take (/api/board/session/records, /api/session-mcp-usage). */
  session?: string
}

const asRows = <T>(value: unknown) => (Array.isArray(value) ? value : []) as T[]

/** The reads of the drawer a file detail opens (OtherDetail's File): its recorded edits, its versions, its excerpt. */
function fileReads(ctx: PanelContext, detail: Detail) {
  if (detail.type !== 'file' || !detail.path) return []
  return [
    filePath(ctx, detail.path, detail.record),
    path(ctx, '/api/board/memory/versions', { path: detail.path, record: detail.record }),
    ...(ctx.scope() === 'local' && detail.line ? [path(ctx, '/api/board/excerpt', { path: detail.path, line: detail.line })] : []),
  ]
}

/**
 * The reads a session window makes only when the reader opens something in it, for what the saved answers name: the
 * tool, tool group and skill drawers of every step and of the Flow context pane, each MCP server and loaded file there,
 * every memory change's diff and file, each file's consecutive versions' diffs (the version picker's adjacent pairs),
 * and every rewind point's files with their stored content. Each read is the
 * path the drawer itself reads (with the page's project filter), so the copy answers it as saved. Called again on the
 * answers these reads add (the context pane's answers name its files and servers), until nothing new is named.
 * The server's bundle (offline_bundle.py Drawers) names the same reads under the same keys
 * (test/offline_drawer_keys.json): when its end line says so, the page reads only those it neither gave nor tried
 * (exporter.ts drawersLeft).
 */
export function detailReads(source: DetailSource, answers: Answers): string[] {
  const { ctx, entry } = source
  const reads = new Set<string>()
  const add = (url: string | undefined) => { if (url) reads.add(withProjects(url, ctx.filters())) }
  const tool = (name: string, group?: { kind: string; detail: string }) => { if (name) add(toolPath(ctx, name, group)) }
  const skill = (name: string | undefined) => { if (name) add(skillPath(ctx, name)) }
  const file = (detail: Detail) => fileReads(ctx, detail).forEach(add)

  // What a step opens: its skill, and each tool call's tool, its group and its skill (StepInspector).
  const events: FlowEvent[] = []
  let session = source.session
  for (const { body } of saved(answers, '/api/board/agent/flow')) {
    session ||= typeof body.session_id === 'string' ? body.session_id : undefined
    for (const event of asRows<FlowEvent>(body.turns)) {
      events.push(event)
      if (event.type === 'skill_event') skill(event.name ?? undefined)
      if (event.type !== 'tool_use') continue
      const name = toolKey(event)
      tool(name)
      const group = callGroup(event)
      if (group) tool(name, group)
      skill(skillOfCall(event))
    }
  }

  // The Flow context pane: what the session loaded and its MCP servers, read the first time the pane opens.
  const loadedPath = path(ctx, '/api/board/agent', { id: entry, part: 'loaded' })
  const mcpPath = session ? ctx.scope() === 'local' ? path(ctx, '/api/session-mcp-usage', { session_id: session })
    : path(ctx, '/api/board/session/records', { session_id: session, part: 'mcp' }) : undefined
  add(loadedPath)
  add(mcpPath)
  const answer = (url: string | undefined) => {
    if (!url) return
    const kept = answers[answerKey(withProjects(url, ctx.filters()))]
    try { return kept?.status === 200 ? JSON.parse(kept.body) : undefined } catch { return undefined }
  }
  const loaded = answer(loadedPath) as DetailAgent | undefined
  if (loaded) {
    const facts = contextFacts(loaded, events, answer(mcpPath) as McpRead | undefined)
    for (const loadedFile of facts.files) file(fileDetail(ctx, loadedFile.path, entry, 1))
    for (const server of facts.servers) add(path(ctx, '/api/board/mcp/server', { ...Object.fromEntries(windowQuery(ctx)), id: server.name }))
    for (const fact of facts.tools) {
      tool(fact.name)
      for (const group of fact.groups ?? []) tool(fact.name, { kind: group.kind, detail: group.detail })
    }
    for (const fact of facts.skills) skill(fact.name)
  }

  // Memory changes (a step's memory updates and the Changes tab) and rewind points (the Context tab's checkpoints).
  for (const { body } of saved(answers, '/api/board/agent')) {
    const agent = body as DetailAgent
    for (const change of agent.memory_changes ?? []) {
      // A change without either hash still shows its diff, which says why neither side is there.
      add(memoryDiffPath(ctx, change.before_hash, change.after_hash, absentSide(change)))
      file(fileDetail(ctx, change.path, entry))
    }
    for (const point of agent.checkpoints ?? []) {
      if (point.kind === 'rewind_point' && point.message_id)
        add(path(ctx, '/api/board/agent/checkpoint/files', { id: entry, message_id: point.message_id }))
    }
  }
  // A file's versions: the diff of each two adjacent versions, as the version picker asks it (the pair in list order).
  for (const { body } of saved(answers, '/api/board/memory/versions')) {
    const versions = asRows<DetailMemoryVersions['versions'][number]>((body as DetailMemoryVersions).versions)
    for (let i = 1; i < versions.length; i++) add(memoryDiffPath(ctx, versions[i - 1].content_hash, versions[i].content_hash))
  }
  for (const { body } of saved(answers, '/api/board/agent/checkpoint/files')) {
    for (const row of (body as DetailCheckpointFiles).files ?? []) if (row.blob_hash) add(memoryDiffPath(ctx, row.blob_hash, ''))
  }

  // The Failures tab: each failure, and each kind of failure, opens the failures like it (its key). The Turns tab and
  // Flow's prompts: each prompt opens its Prompt drawer (its totals and whole text).
  const prompts = new Set<number>()
  for (const event of events) if (event.type === 'user_message' && typeof event.ts === 'number') prompts.add(event.ts)
  for (const { params, body } of saved(answers, '/api/board/agent')) {
    const failures = params.get('list') === 'errors' ? body.rows : params.get('part') === 'errors' ? body.errors : undefined
    for (const row of asRows<{ key?: string | null }>(failures)) if (row.key) add(errorPath(ctx, row.key))
    if (params.get('part') === 'turns')
      for (const row of asRows<{ ts?: number | null }>(body.turns)) if (typeof row.ts === 'number') prompts.add(row.ts)
  }
  if (session) for (const ts of prompts) add(promptPath(ctx, ts, session))
  return [...reads]
}
