/**
 * The turn rows, newest first, each with its number counted from the first prompt of the session.
 * The list holds the newest turns only, so the numbers count back from the session's prompt total when it is known.
 */
/** The turns listed first and the older pages read after them, newest first, each turn once: a page read before the
 * list was read again holds turns the list has. */
export function olderTurns<T extends { ts: number }>(first: readonly T[] | null | undefined, older: readonly T[]): T[] {
  const list = [...first ?? []]
  const oldest = list.length ? Math.min(...list.map(turn => turn.ts)) : Infinity
  return [...list, ...older.filter(turn => turn.ts < oldest)]
}

export function numberedTurns<T extends object>(turns: readonly T[] | null | undefined, prompts?: number | null) {
  if (turns == null) return undefined
  const last = Math.max(turns.length, prompts ?? 0)
  return turns.map((turn, index) => ({ ...turn, n: last - index }))
}
