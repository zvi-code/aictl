import type { DetailAgent } from '../data/contract.gen'
import { kindOf, nameOf } from './instructionFiles'
import { number, records, text } from './shared'

/** A fall of the context between two calls that a compaction (or a new conversation) explains: at least 40 % and 5 k. */
const DROP_SHARE = .6
const DROP_TOKENS = 5_000

/** `freed`: what the compaction of this fall freed, as the tool reported it, when the falls are the compactions. */
export type Drop = { call: number; before: number; after: number; freed?: number }
/** A point of the curve: the highest context of calls `call` to `to` (one call when the series is not sampled). */
export type Point = { call: number; to: number; tokens: number }
export type Curve = { points: Point[]; peak?: Point; drops: Drop[]; calls: number }

/** The context sent by each model call (or the highest of each run of `step` calls), its peak, and its sharp falls. */
export function curveOf(series: readonly (number | null)[] | undefined, step = 1, calls?: number | null): Curve {
  const last = calls ?? (series?.length ?? 0) * step
  const points = (series ?? []).flatMap((tokens, index) => tokens == null ? []
    : [{ call: index * step + 1, to: Math.min(last, (index + 1) * step), tokens }])
  const drops: Drop[] = []
  for (let i = 1; i < points.length; i++) {
    const before = points[i - 1].tokens, after = points[i].tokens
    if (after < before * DROP_SHARE && before - after >= DROP_TOKENS) drops.push({ call: points[i].call, before, after })
  }
  const peak = points.reduce<Curve['peak']>((top, point) => !top || point.tokens > top.tokens ? point : top, undefined)
  return { points, peak, drops, calls: last }
}

/**
 * One freed figure per compaction. The curve's falls are measured between requests (a sampled curve between the
 * highest of runs of requests), the compactions as the tool reported them, before and after: a compaction said it
 * freed 520,013 tokens while its fall on the curve read −422 k. When the falls are the compactions (as many of each),
 * each fall is labelled with its compaction's figure, the one the lead and the Compactions list give.
 */
export function withFreed(curve: Curve, compactions: readonly { freed?: number | null }[]): Curve {
  if (!compactions.length || compactions.length !== curve.drops.length) return curve
  return { ...curve, drops: curve.drops.map((drop, index) => ({ ...drop, freed: compactions[index].freed ?? undefined })) }
}

/** A part of the last request's context: one colour each, the same in the bar and its legend. */
export type Slice = { key: string; label: string; tokens: number; colour: string; items: Item[]; estimated: boolean; scaled?: boolean }
export type Item = { name: string; tokens: number; path?: string; estimated: boolean }

// Blue is the context's size wherever it is drawn (the curve, subagents' peaks, what a compaction kept), so no part
// of a request is blue; green is what the conversation added, also in the additions and tool results below.
const PART_COLOUR: Record<string, string> = {
  tool_definitions: 'var(--color-series-4)', system_prompt: 'var(--color-series-2)', conversation: 'var(--color-series-3)',
  messages: 'var(--color-series-3)', memory_files: 'var(--color-series-5)', tools_listed: 'var(--color-series-6)',
  mcp_instructions: 'var(--color-series-8)', skills: 'var(--color-series-7)', rest: 'var(--color-series-other)',
}
const SPARE = ['var(--color-series-5)', 'var(--color-series-6)', 'var(--color-series-7)', 'var(--color-series-8)']
const colourOf = (key: string, index: number) => PART_COLOUR[key] ?? SPARE[index % SPARE.length]

const itemsOf = (part: Record<string, unknown>): Item[] => (records(part.items) ?? []).map(item => ({
  name: text(item.name) || 'unnamed', tokens: number(item.tokens) ?? 0, path: text(item.path) || undefined, estimated: item.estimated === true,
})).sort((a, b) => b.tokens - a.tokens)

/** The last request's context as parts of the window: each measured part, what was not itemized, and what was free. */
export function compositionOf(detail: DetailAgent | undefined, basis: 'last' | 'reported' = 'last') {
  const breakdown = detail?.context?.breakdown
  const reported = breakdown?.reported
  const source = basis === 'reported' && reported && typeof reported === 'object' && !Array.isArray(reported)
    ? reported as Record<string, unknown> : breakdown
  const parts = records(source?.parts) ?? []
  const slices: Slice[] = parts.map((part, index) => {
    const key = text(part.key) ?? `part-${index}`
    const items = itemsOf(part)
    return { key, label: text(part.label) ?? key, tokens: number(part.tokens) ?? 0, colour: colourOf(key, index), items,
      estimated: items.some(item => item.estimated), scaled: key === 'conversation' && number(part.scaled) != null }
  }).filter(slice => slice.tokens > 0)
  const rest = source?.rest && typeof source.rest === 'object' ? source.rest as Record<string, unknown> : undefined
  const restTokens = number(rest?.tokens) ?? 0
  if (restTokens > 0) slices.push({ key: 'rest', label: 'Not itemized', tokens: restTokens, colour: PART_COLOUR.rest, items: [], estimated: false })
  const total = number(source?.total) ?? slices.reduce((sum, slice) => sum + slice.tokens, 0)
  const window = number(source?.limit) ?? detail?.context?.prompt_limit ?? undefined
  return { slices: slices.sort((a, b) => b.tokens - a.tokens), total, window, at: number(breakdown?.at_ts) }
}

/** The system prompt's sections in groups a reader can weigh: their own files, the skill list, tool guidance, the rest. */
export type PromptGroup = { key: 'files' | 'skills' | 'tools' | 'builtin'; label: string; tokens: number; items: Item[] }
const GROUP_LABEL: Record<PromptGroup['key'], string> = {
  files: 'Your files: instructions and agents', skills: 'The skills list', tools: 'Tool guidance', builtin: 'Built-in sections of the tool',
}
export function promptGroups(items: readonly Item[]): PromptGroup[] {
  const keyOf = (item: Item): PromptGroup['key'] => item.path ? 'files' : /^skills\b/i.test(item.name) ? 'skills'
    : /^tools?$/i.test(item.name) ? 'tools' : 'builtin'
  const groups = new Map<PromptGroup['key'], PromptGroup>()
  for (const item of items) {
    const key = keyOf(item)
    const group = groups.get(key) ?? { key, label: GROUP_LABEL[key], tokens: 0, items: [] }
    group.tokens += item.tokens
    group.items.push(item.path ? { ...item, name: nameOf(item.path, kindOf(item.path)) } : item)
    groups.set(key, group)
  }
  // The reader's own files first: they are what the reader can change.
  const order: PromptGroup['key'][] = ['files', 'skills', 'tools', 'builtin']
  return [...groups.values()].sort((a, b) => order.indexOf(a.key) - order.indexOf(b.key))
}

/** A large addition to the context, with the call that made it when it can be found. */
export type Addition = { ts?: number; kind: string; tool?: string; target?: string; tokens: number }
type Call = DetailAgent['tool_calls'][number]

/** The heaviest additions the tool measured, each with the tool call it came from (same tool, within two minutes). */
export function additionsOf(detail: DetailAgent | undefined): Addition[] {
  const calls = detail?.tool_calls ?? []
  return (records(detail?.context?.breakdown?.heaviest) ?? []).map(row => {
    const ts = number(row.ts), name = text(row.name)
    const call = row.kind === 'Tool results' && name
      ? calls.find(item => item.name === name && ts != null && Math.abs(item.ts - ts) <= 120) : undefined
    return { ts: ts ?? undefined, kind: text(row.kind) ?? 'Context addition', tool: name || undefined, target: call?.target || undefined,
      tokens: number(row.tokens) ?? 0 }
  }).sort((a, b) => b.tokens - a.tokens)
}

/** Tool results by what they read: the same target read again is one row with its reads and bytes added up. */
export type Result = { tool: string; target: string; reads: number; bytes: number; largest: number; last: number; failed: number }
export function resultsOf(calls: readonly Call[] | undefined, limit = 12): Result[] {
  const byTarget = new Map<string, Result>()
  for (const call of calls ?? []) {
    if (call.output_bytes == null) continue
    const key = `${call.name}\u0000${call.target}`
    const row = byTarget.get(key) ?? { tool: call.name, target: call.target, reads: 0, bytes: 0, largest: 0, last: call.ts, failed: 0 }
    row.reads++
    row.bytes += call.output_bytes
    row.largest = Math.max(row.largest, call.output_bytes)
    row.last = Math.max(row.last, call.ts)
    if (call.failed) row.failed++
    byTarget.set(key, row)
  }
  return [...byTarget.values()].sort((a, b) => b.bytes - a.bytes).slice(0, limit)
}

/** The context of each agent of the session: the main agent and its subagents, ranked by peak. */
export type AgentContext = { address: string; name: string; calls: number; first: number; peak: number; last: number; main: boolean }
export function agentsOf(detail: DetailAgent | undefined): { main?: AgentContext; subagents: AgentContext[] } {
  const titles = new Map((detail?.subagents ?? []).map(row => [row.id, row.title]))
  const rows = (detail?.context?.by_agent ?? []).map(row => ({
    address: row.address, name: row.agent_id ? titles.get(row.address) || row.agent_id : 'main agent', calls: row.calls,
    first: row.first, peak: row.peak, last: row.last, main: !row.agent_id,
  }))
  return { main: rows.find(row => row.main), subagents: rows.filter(row => !row.main).sort((a, b) => b.peak - a.peak) }
}

/** The middle value of a list of numbers. */
export function median(values: readonly number[]): number | undefined {
  if (!values.length) return undefined
  const sorted = [...values].sort((a, b) => a - b)
  const mid = sorted.length >> 1
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}
