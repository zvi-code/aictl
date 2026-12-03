import type { DetailAgent, DetailFile } from '../data/contract.gen'
import type { MemoryChange } from './memoryMarks'

export type FileKind = 'code' | 'doc' | 'script' | 'test' | 'memory' | 'db' | 'data' | 'snapshot'
type Artifact = Record<string, unknown>
type ChangedFile = Partial<DetailAgent['files'][number]> & { path: string; repo_root?: string; worktree_root?: string }
type Folder = NonNullable<DetailAgent['artifacts_folders']>[number]
export type SessionFields = { session_folder?: string | { folder?: string; path?: string; files_total?: number; bytes_total?: number; custom_db_tables?: unknown } | null; custom_db_tables?: unknown }
export type WorkspaceInput = SessionFields & {
  project?: string; files?: readonly ChangedFile[]; memory_changes?: readonly MemoryChange[]
  artifacts?: readonly Artifact[]; artifacts_folders?: readonly Folder[]
}
export type WorkspaceItem = {
  id: string; path: string; name: string; relative: string; fileKind: FileKind; group: string
  file?: ChangedFile; memory: MemoryChange[]; artifact?: Artifact; bytes?: number; modified?: number
  tables?: { name: string; rows?: number }[]
}
export type LocationGroup = {
  id: string; label: string; area: 'Repositories & Worktrees' | 'Memory & Instructions' | 'Session Folder'
  items: WorkspaceItem[]; count: number; bytes?: number; edits: number; collapsedByDefault: boolean
}
const labels = {
  memory: 'Memory & Instructions', plans: 'Plans & Checkpoints', working: 'Scripts & Working Files',
  db: 'Session Databases', runtime: 'Runtime & Logs', snapshots: 'Rewind Snapshots',
} as const
const order = ['repo', ...Object.keys(labels)]
const norm = (s: string) => s.replaceAll('\\', '/').replace(/\/+$/, '')
const absolute = (s: string) => /^(?:[a-z]:\/|\/|[\w-]+:\/\/)/i.test(s)
const key = (s: string) => /^(?:[a-z]:\/|\/\/)/i.test(s) ? s.toLowerCase() : s
const inRoot = (p: string, r: string) => !!r && key(p).startsWith(`${key(r)}/`)
const str = (v: unknown) => typeof v === 'string' ? v : ''
const num = (v: unknown) => typeof v === 'number' && Number.isFinite(v) ? v : undefined
function databaseTables(value: unknown) {
  if (!Array.isArray(value)) return []
  return value.flatMap((t: unknown): NonNullable<WorkspaceItem['tables']> => {
    if (typeof t === 'string') return [{ name: t }]
    if (!t || typeof t !== 'object') return []
    const r = t as Artifact, name = str(r.table) || str(r.name), rows = num(r.rows)
    return name ? [{ name, rows: rows != null && rows >= 0 ? rows : undefined }] : []
  })
}
export const isMarkdown = (p: string) => /\.(?:md|mdown|markdown)$/i.test(p)
const isDb = (p: string) => /\.(?:db|sqlite3?)$/i.test(p)
const snapshot = /^(?:rewind-file-snapshots|rewind-snapshots)(?:\/|$)/i
const isMemory = (p: string) => /(?:^|\/)(?:agents\.md|claude\.md|copilot-instructions\.md|memory\.md|[^/]*\.instructions\.md)$|(?:^|\/)(?:memories|memory)\/|^copilot-memory:\/\//i.test(p)
const runtime = /^(?:recovery|input-request-journal|detached-shells|subagents|logs|events)(?:\/|$)|^(?:workspace\.yaml|events\.jsonl|task-analytics\.json)$/i

function kind(path: string, group: string): FileKind {
  if (group === 'snapshots') return 'snapshot'
  if (group === 'memory') return 'memory'
  if (isDb(path)) return 'db'
  if (/(?:^|\/)(?:tests?|__tests__)\/|(?:^|\/)test_[^/]+$|\.(?:spec|test)\.[^/]+$/i.test(path)) return 'test'
  if (isMarkdown(path) || /\.(?:rst|adoc|txt)$/i.test(path)) return 'doc'
  if (/\.(?:ps1|psm1|sh|bash|zsh|cmd|bat)$/i.test(path) || /\.py$/i.test(path) && (group === 'working' || /(?:^|\/)scripts\//i.test(path))) return 'script'
  if (/\.(?:rs|py|[cm]?[jt]sx?|cs|c|cc|cpp|h|hpp|go|java|rb|kt|swift|css|scss|html|sql|kql|vue|svelte|fs)$/i.test(path)) return 'code'
  return 'data'
}

function workspaceRoot(path: string, project: string, file?: ChangedFile) {
  const stated = [file?.worktree_root, file?.repo_root].map(r => norm(r ?? '')).find(r => inRoot(path, r))
  if (stated) return stated
  const worktree = path.match(/^(.*\/(?:\.?worktrees|git-worktrees)\/[^/]+)\//i)?.[1]
  if (worktree) return worktree
  if (inRoot(path, project)) return project
  if (!absolute(path)) return ''
  const parent = project.slice(0, project.lastIndexOf('/') + 1)
  if (parent && key(path).startsWith(key(parent)) && path.slice(parent.length).includes('/')) return parent + path.slice(parent.length).split('/')[0]
  return path.match(/^(.*\/(?:projects|repos|repositories|src-repos|oss|kusto|work|workspaces?)\/[^/]+)\//i)?.[1]
    ?? path.match(/^(.*?)\/(?:src|tests?|docs|scripts|lib|\.github)\//i)?.[1]
    ?? path.slice(0, Math.max(0, path.lastIndexOf('/')))
}

/** Some older indexes give just the first folder component, not the complete relative path. */
function sessionRelative(path: string, root: string, art?: Artifact) {
  if (inRoot(path, root)) return path.slice(root.length + 1)
  const fromStore = path.match(/(?:^|\/)session-state\/[^/]+\/(.+)$/i)?.[1]
  if (fromStore) return fromStore
  if (!art || art.kind === 'written') return undefined
  if (!absolute(path)) return path
  const folder = art.folder === 'root' ? '' : norm(str(art.folder))
  if (folder) {
    const at = key(path).lastIndexOf(`/${key(folder)}/`)
    if (at >= 0) return path.slice(at + 1)
    return `${folder}/${path.split('/').pop()}`
  }
  return path.match(/\/((?:checkpoints|files|rewind-file-snapshots|rewind-snapshots|recovery|input-request-journal|detached-shells|subagents)\/.+)$/i)?.[1] ?? path.split('/').pop()
}

function sessionGroup(relative: string, art?: Artifact): keyof typeof labels {
  if (snapshot.test(relative) || art?.kind === 'file_snapshot' || art?.kind === 'snapshot_index') return 'snapshots'
  if (isMemory(relative)) return 'memory'
  if (isDb(relative) || art?.kind === 'database') return 'db'
  if (/^checkpoints\//i.test(relative) || /^(?:[^/]*plan[^/]*)\.md$/i.test(relative) || art?.kind === 'checkpoint') return 'plans'
  if (runtime.test(relative) || art?.kind === 'metadata' || art?.kind === 'event_log') return 'runtime'
  if (/^(?:files|research|attachments|media|images)\//i.test(relative) || kind(relative, 'working') !== 'data') return 'working'
  return 'runtime'
}

export function buildChangesTree(input: WorkspaceInput): LocationGroup[] {
  const project = norm(input.project ?? '')
  const folder = input.session_folder
  const root = norm(typeof folder === 'string' ? folder : folder?.folder ?? folder?.path ?? '')
  const items = new Map<string, WorkspaceItem>()
  function item(raw: string, base: string) {
    if (!raw) return
    const src = norm(raw), p = !absolute(src) && base ? `${base}/${src.replace(/^\.\//, '')}` : src
    const id = key(p)
    let value = items.get(id)
    if (!value) {
      value = { id, path: p === src ? raw : /^[a-z]:\//i.test(p) || p.startsWith('//') ? p.replaceAll('/', '\\') : p,
        name: p.split('/').pop() || p, relative: p, fileKind: 'data', group: '', memory: [] }
      items.set(id, value)
    }
    return value
  }
  for (const f of input.files ?? []) { const v = item(f.path, project); if (v) v.file = f }
  for (const m of input.memory_changes ?? []) item(m.path, project)?.memory.push(m)
  for (const a of input.artifacts ?? []) { const v = item(str(a.path), root); if (v) v.artifact = a }
  const groups = new Map<string, LocationGroup>()
  function group(id: string, repo: string = '') {
    let g = groups.get(id)
    if (!g) {
      const isRepo = id.startsWith('repo:')
      g = { id, label: isRepo ? repo.split('/').pop() || 'Workspace' : labels[id as keyof typeof labels],
        area: isRepo ? 'Repositories & Worktrees' : id === 'memory' ? labels.memory : 'Session Folder',
        items: [], count: 0, edits: 0, collapsedByDefault: id === 'snapshots' }
      groups.set(id, g)
    }
    return g
  }
  for (const v of items.values()) {
    const p = norm(v.path), a = v.artifact, relative = sessionRelative(p, root, a)
    const repo = workspaceRoot(p, project, v.file)
    v.group = relative && snapshot.test(relative) ? 'snapshots' : v.memory.length || isMemory(p) ? 'memory'
      : relative ? sessionGroup(relative, a) : `repo:${key(repo)}`
    v.relative = relative ?? (repo && inRoot(p, repo) ? p.slice(repo.length + 1) : p)
    v.fileKind = v.group === 'db' ? 'db' : kind(v.relative, v.group)
    if (v.fileKind === 'db') v.tables = databaseTables(a?.custom_db_tables ?? (relative?.toLowerCase() === 'session.db'
      ? input.custom_db_tables ?? (typeof folder === 'object' ? folder?.custom_db_tables : undefined) : undefined))
    v.bytes = num(a?.size_bytes)
    v.modified = num(a?.mtime) ?? num(a?.last_ts) ?? (v.memory.length ? Math.max(...v.memory.map(m => m.ts)) : undefined)
    const g = group(v.group, repo)
    g.items.push(v); g.count++; g.edits += v.file?.edits ?? (v.memory.length || num(a?.writes) || 0)
    if (v.bytes != null) g.bytes = (g.bytes ?? 0) + v.bytes
  }
  // Snapshot folders are homogeneous. Include their indexed, not-yet-paged rows without inventing file paths.
  const snapshots = input.artifacts_folders?.filter(f => f.folder && snapshot.test(norm(f.folder)))
  if (snapshots?.length) {
    const g = group('snapshots')
    g.count = Math.max(g.count, snapshots.reduce((n, f) => n + f.count, 0))
    if (snapshots.some(f => f.bytes != null)) g.bytes = snapshots.reduce((n, f) => n + (f.bytes ?? 0), 0)
  }
  for (const g of groups.values()) g.items.sort((a, b) => a.relative.localeCompare(b.relative, undefined, { numeric: true }))
  const rank = (g: LocationGroup) => order.indexOf(g.id.split(':')[0])
  return [...groups.values()].sort((a, b) => rank(a) - rank(b) || a.label.localeCompare(b.label))
}

export const changed = (v: WorkspaceItem) => !!v.file || v.memory.length > 0
export const isTextArtifact = (v: WorkspaceItem) => v.fileKind !== 'db' && v.fileKind !== 'snapshot'
  && (v.bytes ?? 0) <= 2 * 1024 * 1024 && v.artifact?.exists !== false
  // Queryable history marks every artifact non-viewable without checking the disk. /api/file
  // independently checks access and text type; callers must only try it in local scope.
  && (v.artifact?.viewable !== false || v.artifact.source === 'kusto.queryable' && v.artifact.exists == null)
  && (['code', 'script', 'doc'].includes(kind(v.name, 'working')) || isMarkdown(v.name)
    || /\.(?:jsonl?|ya?ml|toml|ini|cfg|conf|csv|tsv|log|xml|diff|patch|lock|env|properties)$/i.test(v.name)
    || /^(?:Dockerfile|Makefile|\.gitignore|\.editorconfig)$/i.test(v.name))

type TestRun = DetailAgent['tests'][number] & { tool_call_id?: string | null }
export function uniqueTests(tests: readonly TestRun[]) {
  const ids = new Set<string>(), pairs = new Set<string>()
  return tests.filter(run => {
    const pair = JSON.stringify([run.ts, run.command])
    const duplicate = pairs.has(pair) || !!run.tool_call_id && ids.has(run.tool_call_id)
    pairs.add(pair)
    if (run.tool_call_id) ids.add(run.tool_call_id)
    return !duplicate
  })
}

type Edit = DetailFile['edits'][number] & { action?: string | null; operation?: string | null; tool_name?: string | null; tool?: string | null; tool_call_id?: string | null }
export function editTimeline(edits: readonly Edit[]) {
  const groups = new Map<string, { id: string; agent: string; title: string; action: string; tool?: string; times: Edit[] }>()
  const seen = new Set<string>()
  for (const edit of [...edits].sort((a, b) => b.ts - a.ts)) {
    const action = edit.action || edit.operation || 'Edit', tool = edit.tool_name || edit.tool || undefined
    const id = JSON.stringify([edit.agent_id, action, tool])
    const stamp = JSON.stringify([id, edit.ts, edit.tool_call_id])
    if (seen.has(stamp)) continue
    seen.add(stamp)
    const g = groups.get(id) ?? { id, agent: edit.agent_id, title: edit.title, action, tool, times: [] }
    g.times.push(edit); groups.set(id, g)
  }
  return [...groups.values()]
}
