/** The colours of the series of a chart: eight hues that stay apart, one neutral for the folded
 * "Other" series and one for a total. A named thing (a model, a project) keeps its colour in every
 * chart and through a filter: the colour follows the thing, never its rank. */

export const SERIES_COLOURS = 8
export type SeriesColour = number | 'other' | 'total'

/** The CSS custom property of a series colour; a series with no colour takes its own index. */
export function seriesToken(colour: SeriesColour | undefined, index: number): string {
  if (colour === 'other' || colour === 'total') return `--color-series-${colour}`
  return `--color-series-${((colour ?? index) % SERIES_COLOURS) + 1}`
}

/** Colour slots already given, oldest first. */
export type Saved = readonly (readonly [name: string, slot: number])[]

/** A slot for each of *shown*: the one it had, or the lowest slot no shown name holds.
 *
 * More names than slots exist over time, so two names can hold one slot; when both are shown the
 * older one keeps it. Past SERIES_COLOURS shown names a slot is used twice: a chart folds the rest
 * into "Other" before that. Returns the slots and the list to save. */
export function assignSlots(saved: Saved, shown: readonly string[]): { slots: number[]; saved: Saved } {
  const age = new Map(saved.map(([name], i) => [name, i]))
  const had = new Map(saved)
  const slots = new Map<string, number>()
  const taken = new Set<number>()
  const next = [...saved]
  // Older names choose first, then the new ones in the order shown.
  const order = [...new Set(shown)].sort((a, b) => (age.get(a) ?? Infinity) - (age.get(b) ?? Infinity))
  for (const name of order) {
    let slot = had.get(name)
    if (slot === undefined || taken.has(slot)) {
      slot = Array.from({ length: SERIES_COLOURS }, (_, i) => i).find(i => !taken.has(i)) ?? slots.size % SERIES_COLOURS
      const at = next.findIndex(([known]) => known === name)
      if (at >= 0) next[at] = [name, slot]
      else next.push([name, slot])
    }
    taken.add(slot)
    slots.set(name, slot)
  }
  return { slots: shown.map(name => slots.get(name)!), saved: next }
}

const KEY = 'aictl-pref-series-colours'
// Names remembered per kind of thing; the oldest are forgotten first.
const MAX_SAVED = 200
let memory: Record<string, Saved> | undefined

function load(): Record<string, Saved> {
  if (memory) return memory
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(KEY) ?? '{}')
    memory = parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, Saved> : {}
  } catch {
    memory = {}
  }
  return memory
}

/** The colour of each of *names* of one *kind* ("model", "project" ...); null is the folded "Other". */
export function colourSlots(kind: string, names: readonly (string | null)[]): SeriesColour[] {
  const store = load()
  const known = Array.isArray(store[kind]) ? store[kind].filter(entry => Array.isArray(entry) && typeof entry[0] === 'string' && Number.isInteger(entry[1])) : []
  const { slots, saved } = assignSlots(known, names.flatMap(name => name === null ? [] : [name]))
  if (saved !== known && JSON.stringify(saved) !== JSON.stringify(known)) {
    store[kind] = saved.slice(-MAX_SAVED)
    try { localStorage.setItem(KEY, JSON.stringify(store)) } catch { /* private mode: the colours hold for this page */ }
  }
  let at = 0
  return names.map(name => name === null ? 'other' : slots[at++])
}

/** Forget the colours held in memory (tests). */
export function resetSeriesColours() { memory = undefined }
