// One colour for each category of context file and each scope it comes from, the same in every row of every
// panel: a colour names the category or the scope, never a position in a bar. Built on the chart tokens.

const CATEGORY: Readonly<Record<string, string>> = {
  instructions: '--color-chart-1',
  memory: '--color-memory',
  skills: '--color-chart-2',
  agent: '--color-chart-3',
  rules: '--color-chart-4',
  commands: '--color-chart-6',
  workflows: '--color-chart-7',
  prompts: '--color-chart-8',
  other: '--color-series-other',
}

const SCOPE: Readonly<Record<string, string>> = {
  global: '--color-chart-1',
  project: '--color-chart-3',
  session: '--color-chart-2',
  parent: '--color-chart-4',
  plugin: '--color-chart-5',
  policy: '--color-chart-7',
  dynamic: '--color-chart-6',
  external: '--color-series-other',
}

// A name the maps do not hold keeps one series colour of its own, chosen from its letters: the same name, the same
// colour, wherever it is drawn.
const SPARE = Array.from({ length: 8 }, (_, i) => `--color-series-${i + 1}`)
function spare(name: string) {
  let hash = 0
  for (const char of name) hash = (hash * 31 + char.charCodeAt(0)) >>> 0
  return SPARE[hash % SPARE.length]
}

export type ColourKind = 'category' | 'scope'

/** The CSS colour of a category ("memory") or a scope ("project"): `var(--token)`. */
export function colorFor(kind: ColourKind, name: string | null | undefined): string {
  const key = (name ?? '').trim().toLowerCase()
  const token = (kind === 'category' ? CATEGORY : SCOPE)[key] ?? spare(key)
  return `var(${token})`
}

/** The legend of the drawn parts: each name once with its colour and its total over all rows, largest first. */
export function legendTotals(kind: ColourKind, parts: Iterable<{ key: string; tokens: number | null | undefined; files?: number | null }>) {
  const totals = new Map<string, { tokens: number; files: number | null }>()
  for (const part of parts) {
    const entry = totals.get(part.key) ?? { tokens: 0, files: 0 }
    entry.tokens += part.tokens ?? 0
    entry.files = entry.files === null || part.files == null ? null : entry.files + part.files
    totals.set(part.key, entry)
  }
  return [...totals].sort(([a, x], [b, y]) => y.tokens - x.tokens || a.localeCompare(b))
    .map(([key, total]) => ({ key, colour: colorFor(kind, key), ...total }))
}
