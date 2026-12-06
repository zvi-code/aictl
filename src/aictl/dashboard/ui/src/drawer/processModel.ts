import type { V2SessionProcess, V2TodoItem } from '../data/v2'
import { fmtDur, fmtMs } from '../design/format'

export type TodoStatus = 'in_progress' | 'blocked' | 'pending' | 'done' | 'cancelled'

export const TODO_STATUS_META: Record<TodoStatus, {
  label: string
  symbol: string
  color: string
  tone: 'ok' | 'accent' | 'warn' | 'bad' | 'neutral'
  order: number
}> = {
  in_progress: { label: 'In progress', symbol: '◐', color: 'var(--color-accent)', tone: 'accent', order: 0 },
  blocked: { label: 'Blocked', symbol: '!', color: 'var(--color-danger)', tone: 'bad', order: 1 },
  pending: { label: 'Pending', symbol: '○', color: 'var(--color-muted)', tone: 'neutral', order: 2 },
  done: { label: 'Done', symbol: '✓', color: 'var(--color-success)', tone: 'ok', order: 3 },
  cancelled: { label: 'Cancelled', symbol: '—', color: 'var(--color-muted)', tone: 'neutral', order: 4 },
}

export function statusMeta(status: string | null | undefined) {
  const key = (status || 'pending').toLowerCase() as TodoStatus
  return TODO_STATUS_META[key] ?? {
    label: status || 'Pending',
    symbol: '·',
    color: 'var(--color-muted)',
    tone: 'neutral' as const,
    order: 5,
  }
}

export function formatTodoTiming(item: V2TodoItem): string {
  if (typeof item.active_ms === 'number' && Number.isFinite(item.active_ms) && item.active_ms > 0) {
    return `${fmtMs(item.active_ms)} active`
  }
  if (item.created_at != null && item.updated_at != null && item.updated_at > item.created_at) {
    return `${fmtDur(item.updated_at - item.created_at)} span`
  }
  return ''
}

export function filterTodoItems(
  items: readonly V2TodoItem[],
  statusFilter: string,
  query: string,
  focusIds?: ReadonlySet<string> | null,
): V2TodoItem[] {
  const q = query.trim().toLowerCase()
  return items.filter(it => {
    if (focusIds && focusIds.size > 0 && !focusIds.has(it.id)) return false
    if (statusFilter !== 'all' && (it.status || 'pending').toLowerCase() !== statusFilter) return false
    if (!q) return true
    return `${it.id} ${it.title} ${it.description ?? ''} ${it.status}`.toLowerCase().includes(q)
  })
}

export interface DagNode {
  item: V2TodoItem
  layer: number
  x: number
  y: number
  w: number
  h: number
}

export interface DagEdge {
  from: string
  to: string
  path: string
}

export interface DagLayout {
  nodes: DagNode[]
  edges: DagEdge[]
  width: number
  height: number
  totalNodes: number
  hiddenNodes: number
}

const NODE_W = 196
const NODE_H = 48
const COL_GAP = 54
const ROW_GAP = 14
const PAD_X = 18
const PAD_Y = 18
export const DAG_AUTO_FOCUS_LIMIT = 36

/** Select open/active/blocked items and their immediate dependency neighbors for large graphs. */
export function selectFocusedItems(
  items: readonly V2TodoItem[],
  deps: readonly [string, string][],
): V2TodoItem[] {
  const openIds = new Set(
    items.filter(it => !['done', 'cancelled'].includes((it.status || '').toLowerCase())).map(it => it.id),
  )
  if (!openIds.size) return items.slice(-DAG_AUTO_FOCUS_LIMIT)
  const keep = new Set(openIds)
  for (const [child, parent] of deps) {
    if (openIds.has(child) || openIds.has(parent)) {
      keep.add(child)
      keep.add(parent)
    }
  }
  const subset = items.filter(it => keep.has(it.id))
  return subset.length ? subset : items.slice(-DAG_AUTO_FOCUS_LIMIT)
}

/** Left-to-right layered DAG layout ordered by topological depth and status urgency. */
export function layoutTodoDag(
  allItems: readonly V2TodoItem[],
  deps: readonly [string, string][],
  showAll = false,
): DagLayout {
  const visible = !showAll && allItems.length > DAG_AUTO_FOCUS_LIMIT
    ? selectFocusedItems(allItems, deps)
    : [...allItems]
  const visibleIds = new Set(visible.map(it => it.id))
  const byLayer = new Map<number, V2TodoItem[]>()
  for (const item of visible) {
    const d = typeof item.depth === 'number' && Number.isFinite(item.depth) ? Math.max(0, item.depth) : 0
    const list = byLayer.get(d) ?? []
    list.push(item)
    byLayer.set(d, list)
  }

  const layers = [...byLayer.keys()].sort((a, b) => a - b)
  const nodes: DagNode[] = []
  const pos = new Map<string, DagNode>()
  let maxRows = 1

  layers.forEach((layerKey, colIdx) => {
    const bucket = [...(byLayer.get(layerKey) ?? [])].sort((a, b) => {
      const diff = statusMeta(a.status).order - statusMeta(b.status).order
      return diff !== 0 ? diff : a.id.localeCompare(b.id)
    })
    maxRows = Math.max(maxRows, bucket.length)
    bucket.forEach((item, rowIdx) => {
      const node: DagNode = {
        item,
        layer: colIdx,
        x: PAD_X + colIdx * (NODE_W + COL_GAP),
        y: PAD_Y + rowIdx * (NODE_H + ROW_GAP),
        w: NODE_W,
        h: NODE_H,
      }
      nodes.push(node)
      pos.set(item.id, node)
    })
  })

  const edges: DagEdge[] = []
  for (const [child, parent] of deps) {
    if (!visibleIds.has(child) || !visibleIds.has(parent)) continue
    const src = pos.get(parent)
    const dst = pos.get(child)
    if (!src || !dst) continue
    const x1 = src.x + src.w
    const y1 = src.y + src.h / 2
    const x2 = dst.x
    const y2 = dst.y + dst.h / 2
    const dx = Math.max(24, Math.abs(x2 - x1) * 0.45)
    const path = x2 >= x1
      ? `M${x1} ${y1} C${x1 + dx} ${y1} ${x2 - dx} ${y2} ${x2} ${y2}`
      : `M${x1} ${y1} C${x1 + 36} ${y1 - 32} ${x2 - 36} ${y2 - 32} ${x2} ${y2}`
    edges.push({ from: parent, to: child, path })
  }

  const width = Math.max(320, PAD_X * 2 + Math.max(1, layers.length) * NODE_W + Math.max(0, layers.length - 1) * COL_GAP)
  const height = Math.max(110, PAD_Y * 2 + maxRows * NODE_H + Math.max(0, maxRows - 1) * ROW_GAP)
  return { nodes, edges, width, height, totalNodes: allItems.length, hiddenNodes: Math.max(0, allItems.length - visible.length) }
}

/** Collect all direct + transitive upstream blockers and downstream dependents for a selected todo. */
export function relatedTodoIds(selectedId: string | null, deps: readonly [string, string][]): {
  upstream: Set<string>; downstream: Set<string>; all: Set<string>
} {
  const upstream = new Set<string>()
  const downstream = new Set<string>()
  if (!selectedId) return { upstream, downstream, all: new Set() }

  const parentsOf = new Map<string, string[]>()
  const childrenOf = new Map<string, string[]>()
  for (const [child, parent] of deps) {
    parentsOf.set(child, [...(parentsOf.get(child) ?? []), parent])
    childrenOf.set(parent, [...(childrenOf.get(parent) ?? []), child])
  }

  const walk = (start: string, adj: Map<string, string[]>, out: Set<string>) => {
    const stack = [...(adj.get(start) ?? [])]
    while (stack.length) {
      const cur = stack.pop()!
      if (cur === start || out.has(cur)) continue
      out.add(cur)
      for (const nxt of adj.get(cur) ?? []) stack.push(nxt)
    }
  }
  walk(selectedId, parentsOf, upstream)
  walk(selectedId, childrenOf, downstream)
  return { upstream, downstream, all: new Set([selectedId, ...upstream, ...downstream]) }
}

export interface ProcessHeaderChip {
  label: string
  tone: 'ok' | 'accent' | 'warn' | 'bad' | 'neutral'
  activeTitle?: string
  blockedTitle?: string
  count: number
}

/** Compact status pill for the session drawer header. */
export function processHeaderChip(doc: V2SessionProcess | undefined): ProcessHeaderChip | null {
  if (!doc) return null
  const todos = doc.todos
  const total = todos?.total ?? doc.todos_total ?? 0
  const done = todos?.completed ?? doc.todos_completed ?? 0
  if (total > 0) {
    const blocked = todos?.blocked ?? 0
    const active = todos?.in_progress ?? 0
    const bits = [`Todos ${done}/${total}`]
    if (blocked > 0) bits.push(`${blocked} blocked`)
    else if (active > 0) bits.push(`${active} active`)
    else if (done < total) bits.push(`${total - done} open`)
    const tone: ProcessHeaderChip['tone'] = blocked > 0 ? 'bad'
      : active > 0 ? 'accent'
      : done >= total ? 'ok'
      : 'warn'
    return {
      label: bits.join(' · '),
      tone,
      activeTitle: todos?.current?.[0]?.title,
      blockedTitle: todos?.blocked_items?.[0]?.title,
      count: total,
    }
  }
  if (doc.plan) {
    return { label: 'Plan recorded', tone: 'accent', count: 1 }
  }
  return null
}
