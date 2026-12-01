import { rowId } from './shared'

type Event = { ts: number; kind: string; tool?: string | null; seq?: number | string | null; sequence?: string | null; detail?: unknown }

/** An event's detail as an object: in All nodes scope the store sends it as JSON text. */
export function detailObject(detail: unknown): Record<string, unknown> | undefined {
  let value = detail
  if (typeof value === 'string') {
    try { value = JSON.parse(value) } catch { return undefined }
  }
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

/** The tool an event is about: the one it names in its detail, a hook's tools joined, or none. */
export function calledTool(detail: unknown): string | undefined {
  const fields = detailObject(detail) ?? {}
  for (const key of ['gen_ai.tool.name', 'tool_name', 'tool.name']) {
    const value = fields[key]
    if (typeof value === 'string' && value) return value
  }
  const hooked = fields['github.copilot.hook.tool_names']
  try {
    const names = typeof hooked === 'string' ? JSON.parse(hooked) : hooked
    if (Array.isArray(names) && names.length) return names.filter((name): name is string => typeof name === 'string').join(', ') || undefined
  } catch { /* a value that is no list names no tool */ }
  return undefined
}

/** The called tool of an event and its detail as text to read: an object pretty-printed, text that is JSON too. */
export function eventDetail(row: { detail?: unknown }) {
  const parsed = detailObject(row.detail)
  return { called_tool: calledTool(row.detail) ?? '',
    text: parsed ? JSON.stringify(parsed, null, 2) : typeof row.detail === 'string' ? row.detail : JSON.stringify(row.detail ?? null, null, 2) }
}

/** The tool's own sequence number of an event (event.sequence), as text; else the store's key of it, as the server
 * sent it (a 64-bit key comes as text: as a number JavaScript rounds its last digits). */
export function eventSequence(row: Event): string | undefined {
  if (row.sequence != null && row.sequence !== '') return String(row.sequence)
  const value = detailObject(row.detail)?.['event.sequence']
  if (value != null && value !== '') return String(value)
  return row.seq == null || row.seq === '' ? undefined : String(row.seq)
}

export const eventKey = (row: Event) => rowId(row.seq == null ? null : String(row.seq), row.ts, row.kind, row.tool)

/** The rows loaded and an older page after them, each event once: a page read with until holds the events at that
 * time again. */
export function mergePage<T extends Event>(loaded: readonly T[], page: readonly T[]): T[] {
  const seen = new Set(loaded.map(eventKey))
  return [...loaded, ...page.filter(row => !seen.has(eventKey(row)))]
}
