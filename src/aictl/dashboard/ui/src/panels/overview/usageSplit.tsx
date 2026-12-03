import { createMemo, createSignal, type Accessor } from 'solid-js'
import { tailPath } from '../../design/format'
import { nodeName } from '../../data/nodeNames'
import { colourSlots, type SeriesColour } from '../../ui/seriesColours'
import { at } from '../data'
import type { Breakdown, FieldRef, PanelContext, Read, Source } from '../types'
import { Choice } from './aControls'
import { field } from './aFields'

/** The one split of the usage panels (Tokens, Cache hit rate, Cost, Messages); the model first. The server
 * sums the groups (board series.split): the page only picks which split to draw. */
export const usageSplits = [['model', 'Model'], ['vendor', 'Vendor'], ['project', 'Project'], ['tool', 'Tool'], ['node', 'Node']] as const
export type UsageSplit = typeof usageSplits[number][0]
export type SplitMeasure = 'tokens' | 'cached_share' | 'cost' | 'requests'
export type SplitEntry = { key: string | null; other?: number; members?: string[]; models?: string[]; values: (number | null)[] }

const NAMED = 3
const listed = (names: readonly string[]) =>
  names.slice(0, NAMED).map(name => name || 'no model id').join(', ') + (names.length > NAMED ? ` and ${names.length - NAMED} more` : '')

/** A group's name on the chart: the folded groups are "Other (n)"; a vendor no rule knows names its models. */
export function splitLabel(split: UsageSplit, entry: SplitEntry, toolLabels?: Readonly<Record<string, string>>) {
  if (entry.key === null) return `Other (${entry.other ?? 0})`
  if (split === 'tool') return toolLabels?.[entry.key] ?? entry.key
  if (split === 'node') return nodeName(entry.key) || 'Node not reported'
  if (split === 'model') return entry.key || 'Model not reported'
  // A project is its path: the last folders tell two worktrees of one repository apart.
  if (split === 'project') return entry.key ? tailPath(entry.key) : 'No project'
  return entry.key === 'Other' && entry.models?.length ? `Other vendor (${listed(entry.models)})` : entry.key
}

/** The request cells of the board summed per bucket, model, project and tool (board series.cross): a row is
 * [bucket, model, project, tool, tokens, requests, cost], the first four as indices of the name lists. */
export type Cross = {
  models: readonly string[]; vendors: readonly string[]; projects: readonly (string | null)[]; tools: readonly string[]
  rows: readonly (readonly (number | null)[])[]; folded_projects?: number; nodes?: readonly string[]
}
const crossValue: Partial<Record<SplitMeasure, number>> = { tokens: 4, requests: 5, cost: 6 }

export function crossOf(value: unknown): Cross | undefined {
  const cross = value as Cross | null | undefined
  return cross && [cross.models, cross.vendors, cross.projects, cross.tools, cross.rows].every(Array.isArray) ? cross : undefined
}

/** One group of a split in one bucket by another dimension: a model, vendor or tool by project, a project by
 * model. *group* is the entry's key, null for the folded "Other" (every key not in *shown*), undefined for
 * the whole bucket. The rows add up to the group's value in that bucket, the largest first. */
export function crossBreakdown(cross: Cross, split: UsageSplit, measure: SplitMeasure, bucket: number,
  group: string | null | undefined, shown: readonly string[]): { label: string; value: number }[] {
  const column = crossValue[measure]
  if (column === undefined || (split === 'node' && !Array.isArray(cross.nodes))) return []
  const keyOf = (row: readonly (number | null)[]) => split === 'model' ? cross.models[row[1]!] : split === 'vendor' ? cross.vendors[row[1]!]
    : split === 'project' ? cross.projects[row[2]!] : split === 'node' ? cross.nodes?.[row[7]!] : cross.tools[row[3]!]
  const named = new Set(shown)
  const sums = new Map<string, number>()
  for (const row of cross.rows) {
    const value = row[column]
    if (row[0] !== bucket || value == null) continue
    const key = keyOf(row)
    if (group !== undefined && (group === null ? key != null && named.has(key) : key !== group)) continue
    const project = cross.projects[row[2]!]
    const label = split === 'project' ? cross.models[row[1]!] || 'Model not reported'
      : project === null ? `Other projects (${cross.folded_projects ?? 0})` : project ? tailPath(project) : 'No project'
    sums.set(label, (sums.get(label) ?? 0) + value)
  }
  return [...sums].filter(([, value]) => value > 0).map(([label, value]) => ({ label, value }))
    .sort((a, b) => b.value - a.value || a.label.localeCompare(b.label))
}

export function splitEntries(value: unknown): SplitEntry[] | undefined {
  if (!Array.isArray(value)) return undefined
  return value.filter((entry): entry is SplitEntry => entry !== null && typeof entry === 'object' && Array.isArray(entry.values))
}

/** The split control and the series it draws. *fallback* is the panel's own series (token kinds, message
 * roles), offered after the reported splits; *lead* is a line drawn before the groups, such as all input. */
export function usageSplit<X extends string = never>(ctx: PanelContext, options: {
  source: Source; measure: SplitMeasure; datapoint: string; label: string
  fallback?: { id: X; name: string; read: Accessor<Read>; columns: Accessor<readonly FieldRef[]> }
  lead?: { field: FieldRef; values: Accessor<unknown> }
}) {
  const [picked, setSplit] = createSignal<UsageSplit | X>('model')
  const base = createMemo(() => ctx.read(options.source))
  const hasNodes = createMemo(() => !!splitEntries(at(base().value, `node.${options.measure}`))?.length)
  const split = () => picked() === 'node' && !hasNodes() ? 'model' : picked()
  const items = () => [...usageSplits.filter(([id]) => id !== 'node' || hasNodes()),
    ...(options.fallback ? [[options.fallback.id, options.fallback.name] as const] : [])]
  const grouped = (): UsageSplit | undefined => usageSplits.some(([id]) => id === split()) ? split() as UsageSplit : undefined
  const entries = createMemo(() => {
    const by = grouped()
    return by ? splitEntries(at(base().value, `${by}.${options.measure}`)) : undefined
  })
  const columns = createMemo<readonly FieldRef[]>(() => {
    const by = grouped()
    if (!by) return options.fallback!.columns()
    const labels = by === 'tool' ? ctx.board('tool_labels') : undefined
    return [...(options.lead ? [options.lead.field] : []),
      ...(entries() ?? []).map((entry, i) => field(String(i), splitLabel(by, entry, labels), options.datapoint))]
  })
  const read = (): Read => {
    if (!grouped()) return options.fallback!.read()
    if (base().state !== 'ready' && base().state !== 'stale') return base()
    const found = entries()
    if (!found) return { state: 'unavailable' }
    return { ...base(), value: {
      ...(options.lead ? { [options.lead.field.path]: options.lead.values() } : {}),
      ...Object.fromEntries(found.map(({ values }, i) => [i, values])),
    } }
  }
  // A model, vendor, project or tool has one colour in all four usage charts; the rate of all input is the total.
  const colours = createMemo<readonly SeriesColour[] | undefined>(() => {
    const by = grouped()
    return by ? [...(options.lead ? ['total' as const] : []), ...colourSlots(by, (entries() ?? []).map(entry => entry.key))] : undefined
  })
  const cross = createMemo(() => crossOf(at(base().value, 'cross')) ?? crossOf(ctx.read({ ...options.source, path: 'cross' } as Source).value))
  const breakdown = (bucket: number, column: number | null): Breakdown | undefined => {
    const by = grouped(), found = entries(), data = cross()
    if (!by || !found || !data) return undefined
    const entry = column == null ? undefined : found[column - (options.lead ? 1 : 0)]
    if (column != null && !entry) return undefined
    const rows = crossBreakdown(data, by, options.measure, bucket, entry ? entry.key : undefined,
      found.flatMap(item => item.key === null ? [] : [item.key]))
    if (!rows.length) return undefined
    const labels = by === 'tool' ? ctx.board('tool_labels') : undefined
    const other = by === 'project' ? 'model' : 'project'
    return { title: `${entry ? splitLabel(by, entry, labels) : 'This bucket'}, by ${other}`, rows }
  }
  return { split, read, columns, colours, breakdown,
    controls: <Choice label={options.label} items={items()} value={split} change={value => setSplit(() => value)} /> }
}
