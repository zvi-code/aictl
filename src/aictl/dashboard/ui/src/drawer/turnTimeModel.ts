/**
 * The wall time of each turn: from its prompt to the next prompt, and for the newest turn to the session's end (or its
 * last activity while it runs). Milliseconds, by the turn's time; a turn with no later time to measure to has none.
 *
 * The listed turns are the newest ones and follow each other, so each one's next prompt is in the list too.
 */
export function wallTimes(turns: readonly { ts: number }[] | null | undefined, end?: number | null) {
  const walls = new Map<number, number>()
  const order = [...new Set((turns ?? []).map(turn => turn.ts))].sort((a, b) => a - b)
  order.forEach((ts, index) => {
    const next = index + 1 < order.length ? order[index + 1] : end
    if (next != null && next > ts) walls.set(ts, (next - ts) * 1000)
  })
  return walls
}

export const TOKEN_PARTS = [
  { key: 'input', label: 'Input', tone: 0 },
  { key: 'output', label: 'Output', tone: 1 },
  { key: 'cache_read', label: 'Cache read', tone: 2 },
  { key: 'cache_write', label: 'Cache write', tone: 3 },
] as const

type TokenRow = Partial<Record<(typeof TOKEN_PARTS)[number]['key'], number | null>>

/** Each token part summed over the turns, undefined for a part no turn recorded. */
export function tokenTotals(turns: readonly TokenRow[] | null | undefined) {
  return TOKEN_PARTS.map(part => {
    const values = (turns ?? []).map(turn => turn[part.key]).filter((value): value is number => value != null)
    return { ...part, total: values.length ? values.reduce((sum, value) => sum + value, 0) : undefined }
  })
}
