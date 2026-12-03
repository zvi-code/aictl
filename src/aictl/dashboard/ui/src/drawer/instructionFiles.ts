import type { DetailAgent } from '../data/contract.gen'
import { number, records, text } from './shared'

/** What a file that can steer an agent is: the kind decides when it reaches the model. */
export type FileKind = 'instructions' | 'agent' | 'skill' | 'prompt' | 'other'

export const FILE_KINDS: readonly FileKind[] = ['instructions', 'agent', 'skill', 'prompt', 'other']
export const KIND_LABEL: Record<FileKind, string> = {
  instructions: 'Instruction files', agent: 'Custom agents', skill: 'Skills', prompt: 'Prompt files', other: 'Other files',
}
/** When a file of the kind is in the model's context. */
export const KIND_WHEN: Record<FileKind, string> = {
  instructions: 'In the system prompt of every request of the session.',
  agent: 'In the system prompt while the agent is the one working.',
  skill: 'Its name and description are listed in the system prompt; its text is read into the conversation when the skill is used.',
  prompt: 'Sent as a prompt when it is run.',
  other: 'Seen loaded by the session.',
}

/** Where a file lives: the session's repository, the user's own folders, or elsewhere. */
export type FileScope = 'repository' | 'user' | 'elsewhere'
export const SCOPE_LABEL: Record<FileScope, string> = { repository: 'repository', user: 'user folder', elsewhere: 'elsewhere' }

/** One time the session was seen loading the file, and how. */
export type FileLoad = { ts: number; how: string; lines?: number }

export type InstructionFile = {
  path: string
  /** What the reader knows the file by: a skill by its folder, an agent without `.agent.md`, else the file name. */
  name: string
  kind: FileKind
  scope: FileScope
  /** The folder, relative to the repository or `~` when it is under one. */
  folder: string
  loads: FileLoad[]
  /** Tokens the file took in the context breakdown of the last request; undefined when it was not itemized there. */
  tokens?: number
  estimated?: boolean
  /** Lines of the file the load reported. */
  lines?: number
  /** Uses of the skill in the session, for a skill. */
  uses?: number
}

export type InstructionFiles = {
  files: InstructionFile[]
  /** The session's start and end, the span the loads are drawn on. */
  span?: [number, number]
  /** Tokens of the system prompt in the last request, the whole the files' tokens are a part of. */
  systemTokens?: number
  root?: string
}

const slashes = (path: string) => path.replaceAll('\\', '/')
// A dot folder right under a home folder: ~/.copilot, ~/.claude, C:\Users\x\.agents ...
const HOME = /^((?:[A-Za-z]:)?\/(?:Users|home)\/[^/]+)\//i

/** The kind of a file, from its path: the folder and suffix each tool reads it by. */
export function kindOf(path: string): FileKind {
  const p = slashes(path).toLowerCase()
  const file = p.slice(p.lastIndexOf('/') + 1)
  if (file === 'skill.md') return 'skill'
  if (file.endsWith('.agent.md') || /\/agents\/[^/]+\.md$/.test(p)) return 'agent'
  if (file.endsWith('.prompt.md') || /\/(prompts|commands)\/[^/]+\.md$/.test(p)) return 'prompt'
  if (file.endsWith('.instructions.md') || ['copilot-instructions.md', 'agents.md', 'claude.md', 'claude.local.md', 'gemini.md'].includes(file)
    || /\/(instructions|rules)\/[^/]+\.mdc?$/.test(p)) return 'instructions'
  return 'other'
}

/** The name a reader knows the file by. */
export function nameOf(path: string, kind = kindOf(path)): string {
  const parts = slashes(path).split('/').filter(Boolean)
  const file = parts.at(-1) ?? path
  if (kind === 'skill') return parts.at(-2) ?? file
  if (kind === 'agent') return file.replace(/\.agent\.md$/i, '').replace(/\.md$/i, '')
  if (kind === 'prompt') return file.replace(/\.prompt\.md$/i, '').replace(/\.md$/i, '')
  return file
}

/** Where the file lives and its folder as the reader reads it. */
export function placeOf(path: string, root?: string): { scope: FileScope; folder: string } {
  const p = slashes(path)
  const folder = p.slice(0, p.lastIndexOf('/') + 1)
  const base = root ? `${slashes(root).replace(/\/+$/, '')}/` : ''
  if (base && folder.toLowerCase().startsWith(base.toLowerCase())) return { scope: 'repository', folder: folder.slice(base.length) || './' }
  if (folder.startsWith('~/')) return { scope: folder.startsWith('~/.') ? 'user' : 'elsewhere', folder }
  const home = HOME.exec(folder)
  if (home) return { scope: folder.slice(home[1].length + 1).startsWith('.') ? 'user' : 'elsewhere', folder: `~${folder.slice(home[1].length)}` }
  return { scope: 'elsewhere', folder }
}

/** Only repeated display names need a qualifier. Two home directories can shorten to the same `~/...`. */
export function fileSubtitles(files: readonly Pick<InstructionFile, 'name' | 'path' | 'folder'>[]) {
  const names = new Map<string, number>(), places = new Map<string, number>()
  const key = (file: typeof files[number]) => `${file.name}\0${file.folder || './'}`
  for (const file of files) {
    names.set(file.name, (names.get(file.name) ?? 0) + 1)
    places.set(key(file), (places.get(key(file)) ?? 0) + 1)
  }
  const subtitles = new Map<string, string>()
  for (const file of files) {
    if (names.get(file.name)! > 1) subtitles.set(file.path, places.get(key(file)) === 1 ? file.folder || './' : file.path)
  }
  return subtitles
}

const LINES = /(\d+)\s+of\s+(\d+)\s+lines/

/**
 * The files that can steer this session, each once: the files in scope, the loads seen, and the tokens the last
 * request's context breakdown gave them (Copilot's system prompt sections, Claude Code's memory files).
 */
export function instructionFiles(detail: DetailAgent | undefined,
  row?: { started_at?: number | null; ended_at?: number | null; last_activity_at?: number | null }): InstructionFiles {
  const source = detail?.context_files
  const root = source?.git_root ?? undefined
  const files = new Map<string, InstructionFile>()
  const key = (path: string) => slashes(path).toLowerCase()
  const get = (path: string) => {
    let file = files.get(key(path))
    if (!file) {
      const kind = kindOf(path)
      files.set(key(path), file = { path, name: nameOf(path, kind), kind, ...placeOf(path, root), loads: [] })
    }
    return file
  }
  for (const row of source?.files ?? []) { const path = text(row.path); if (path) get(path) }
  for (const row of source?.loaded ?? []) {
    const path = text(row.path)
    if (!path) continue
    const file = get(path)
    const ts = number(row.ts)
    const lines = LINES.exec(text(row.detail) ?? '')
    if (lines) file.lines = Number(lines[2])
    if (ts != null) file.loads.push({ ts, how: text(row.how) ?? 'loaded', lines: lines ? Number(lines[1]) : undefined })
  }
  const parts = records(detail?.context?.breakdown?.parts) ?? []
  const system = parts.filter(part => ['system_prompt', 'memory_files'].includes(text(part.key) ?? ''))
  for (const item of system.flatMap(part => records(part.items) ?? [])) {
    const path = text(item.path)
    if (!path) continue
    const file = get(path)
    file.tokens = (file.tokens ?? 0) + (number(item.tokens) ?? 0)
    file.estimated ||= item.estimated === true
  }
  for (const skill of detail?.skills ?? []) {
    for (const file of files.values()) if (file.kind === 'skill' && file.name === skill.name) file.uses = skill.uses
  }
  for (const file of files.values()) file.loads.sort((a, b) => a.ts - b.ts)
  // The span of the session: the detail's agent row when the part has it, else the header's (the record part, which
  // Instructions reads, has no agent row: the marks of each load were then not drawn).
  const agent = detail?.agent ?? row
  const start = agent?.started_at, end = agent?.ended_at ?? agent?.last_activity_at
  const systemTokens = system.reduce((sum, part) => sum + (number(part.tokens) ?? 0), 0) || undefined
  const rank = (file: InstructionFile) => FILE_KINDS.indexOf(file.kind)
  return {
    files: [...files.values()].sort((a, b) => rank(a) - rank(b) || (b.tokens ?? 0) - (a.tokens ?? 0)
      || b.loads.length - a.loads.length || a.name.localeCompare(b.name)),
    span: start != null && end != null && end > start ? [start, end] : undefined,
    systemTokens,
    root,
  }
}

/** The moments a file was loaded: loads within two seconds of each other are one moment (an agent is selected and
 * its text enters the system prompt at once). */
export function loadMoments(loads: readonly FileLoad[]): number[] {
  const moments: number[] = []
  for (const load of loads) if (!moments.length || load.ts - moments.at(-1)! > 2) moments.push(load.ts)
  return moments
}

/**
 * What the "In the last request" column says of a file the breakdown gave no tokens. An instruction file is in the
 * system prompt of every request: when the session loaded it, it was in the last request too, only not counted on
 * its own ("not in the last request" contradicted its kind).
 */
export function untokened(file: Pick<InstructionFile, 'kind' | 'loads'>): { text: string; title: string } {
  if (file.kind === 'instructions' && file.loads.length) return { text: 'in every request, not measured',
    title: "An instruction file is in the system prompt of every request. The last request's context breakdown does not count this file on its own: the tool did not itemize it." }
  return { text: 'not in the last request',
    title: "The last request's context breakdown does not count this file: it was not in that request's system prompt, or the tool did not itemize it." }
}

/** This says how a file was loaded, in words. */
export function howText(how: string): string {
  return ({ system_prompt: 'in the system prompt', custom_agent: 'agent selected', skill: 'skill used', memory: 'memory file',
    instructions: 'instructions' } as Record<string, string>)[how] ?? how.replaceAll('_', ' ')
}
