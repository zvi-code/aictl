/**
 * The layers of an offline copy of one session: Flow, complete, is always in it; each other layer the reader checks in
 * the save dialog adds its own bulk reads on the server (offline_bundle.py plan). A tab whose layer is not in the copy
 * shows "not included in this copy". The size of each layer is estimated before the save from the counts the session
 * window already shows; the server reads only the layers checked.
 */

export type LayerId = 'flow' | 'thinking' | 'forensics' | 'evidence' | 'memory' | 'timeline' | 'turns' | 'tools' | 'errors' | 'changes' | 'investigation'

/** The counts the session window already has (its header and tab counts). */
export interface SessionCounts {
  /** The session's tool calls, failures, turns, changed files. */
  tools?: number | null
  errors?: number | null
  turns?: number | null
  changes?: number | null
  /** The prompts and the replies (model calls) the session recorded. */
  prompts?: number | null
  replies?: number | null
  /** The session's rewind points and memory files changed (the Context tab's count), when the window knows it. */
  checkpoints?: number | null
}

export interface Layer {
  id: LayerId
  label: string
  description?: string
  /** Always in the copy (Flow). */
  required?: boolean
  /** Checked when the dialog opens. */
  checked?: boolean
  /** The session window's tabs this layer fills. */
  tabs: readonly string[]
  /** Its estimated size in the copy (bytes of saved answers). */
  bytes: (counts: SessionCounts) => number
  /** What the dialog says in place of a size when the layer adds no reads of its own. */
  shares?: string
  /** A hard cap on its reads: past it they are left out and the save says how many. */
  cap?: number
}

const n = (value: number | null | undefined) => Math.max(0, value ?? 0)
/** The events of the session's flow, from its counts: a tool call is one event (its result is on it), a model call one
 * event and its reply one, a prompt one, and the session's lifecycle and context events about 20. */
export const flowEvents = (counts: SessionCounts) => n(counts.tools) + n(counts.prompts) + 2 * n(counts.replies) + 20

/** About the bytes one saved row takes, by layer (JSON as the routes send it): a flow event with its previews, a
 * thinking block, a source step with its text (two per call), a turn row, a tool-call row, a failure row, a changed
 * file row, a memory diff or rewind file. The flow is read twice over (the head again after Load all). */
const PER = { event: 900, thinking: 1500, evidence: 1200, turn: 1200, call: 450, failure: 600, file: 350, content: 6000 }
/** The most memory diffs and rewind-point file reads a copy makes (offline_bundle.py CONTENT_READS). */
export const CONTENT_READS = 300

export const LAYERS: readonly Layer[] = [
  { id: 'flow', label: 'Flow', required: true, checked: true, tabs: ['flow'], bytes: counts => PER.event * flowEvents(counts) + 20_000 },
  { id: 'thinking', label: 'Thinking text', checked: true, tabs: ['thinking'], bytes: counts => PER.thinking * n(counts.replies) },
  { id: 'forensics', label: 'Forensics (v2)', tabs: ['v2', 'process'],
    description: 'Plan & Todos, request waterfall, cache, fusion, hooks, permissions, workflows and lineage',
    bytes: counts => 12_000 + PER.call * n(counts.replies) },
  { id: 'evidence', label: 'Source evidence', tabs: ['evidence'], bytes: counts => PER.evidence * flowEvents(counts) },
  { id: 'memory', label: 'Memory and rewind points', tabs: [], cap: CONTENT_READS,
    bytes: counts => PER.content * Math.min(CONTENT_READS, 4 * n(counts.checkpoints) + 10) },
  { id: 'timeline', label: 'Timeline', tabs: ['timeline'], bytes: () => 0, shares: "no extra size: it reads Flow's saved events" },
  { id: 'turns', label: 'Turns', tabs: ['turns'], bytes: counts => PER.turn * n(counts.turns ?? counts.prompts) },
  { id: 'tools', label: 'Tool calls', tabs: ['tools'], bytes: counts => PER.call * n(counts.tools) },
  { id: 'errors', label: 'Failures and loops', tabs: ['errors'], bytes: counts => PER.failure * n(counts.errors) },
  { id: 'changes', label: 'Changes and files', tabs: ['changes'], bytes: counts => PER.file * n(counts.changes) },
  { id: 'investigation', label: 'Investigation report', tabs: ['investigation'], bytes: () => 60_000 },
]

/** The page an offline copy is written into (the app, inlined): about this many bytes before any answer. */
export const PAGE_BYTES = 2_700_000

/** The layers checked when the dialog opens. */
export const defaultLayers = (): LayerId[] => LAYERS.filter(layer => layer.required || layer.checked).map(layer => layer.id)

/** The layers to save: the ones checked, Flow always. */
export const chosenLayers = (checked: readonly string[]): LayerId[] =>
  LAYERS.filter(layer => layer.required || checked.includes(layer.id)).map(layer => layer.id)

/** The estimated size of a copy with *layers* (bytes): the page and each layer's answers. */
export const estimate = (layers: readonly string[], counts: SessionCounts) =>
  PAGE_BYTES + LAYERS.filter(layer => layer.required || layers.includes(layer.id)).reduce((sum, layer) => sum + layer.bytes(counts), 0)

/** The layer that fills tab *id*, if a layer does. */
export const layerOfTab = (id: string) => LAYERS.find(layer => layer.tabs.includes(id))

/** Whether a copy saved with *layers* holds tab *id*. A copy saved before layers (no list) holds what it holds. */
export function tabIncluded(id: string, layers: readonly string[] | undefined) {
  if (!layers) return true
  const layer = layerOfTab(id)
  return !!layer && layers.includes(layer.id)
}

/** What a view of the copy says when its data is in a layer the copy was saved without. */
export const missingLayerText = (label: string) => `Not included in this copy: save it with the "${label}" layer.`

/** The size line of a layer in the save dialog: its estimate, or why it has none. */
export const layerSize = (layer: Layer, counts: SessionCounts, format: (bytes: number) => string) =>
  [layer.description, layer.shares ?? `about ${format(layer.bytes(counts))}${layer.cap ? `, at most ${layer.cap} reads` : ''}`]
    .filter(Boolean).join(' · ')

/** What a window other than the saved session's says in the copy (a subagent or another session opened from it). No
 * layer holds it: a copy holds one session's window, and a subagent's steps are in that session's Flow. */
export const OTHER_WINDOW = "Not included in this copy: it holds the window of the one session it was saved from, not this " +
  "subagent's or session's own window. A subagent's steps are in that session's Flow: choose the agent in Flow's agent filter."

/** What a tab not in the copy says, naming the layer that would have held it. */
export function notIncluded(id: string) {
  const layer = layerOfTab(id)
  return layer ? `Not included in this copy: save it with the "${layer.label}" layer to see this tab.`
    : 'Not included in this copy: it holds the session\'s Flow and the layers chosen when it was saved.'
}
