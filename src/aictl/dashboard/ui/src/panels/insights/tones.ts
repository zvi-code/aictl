// ─── The colours of the Insights screen: one tone per meaning, the same on every view ─
// A chart part is coloured by what it is, never by its position in a legend: tool calls are the same orange in "Where the
// time goes" and in "Where session time goes", a committed session the same green in Flows and in "What the agents
// changed". A bar of one measure (calls, sessions, bytes) has no parts to tell apart and is drawn in the neutral ink.
// Entities (repositories: repoSplit.ts) have colours of their own and are shown only when a view is coloured by
// repository. Every fill is a token or a mix of tokens, so both themes follow the tokens.
//
// No two tones share a fill, and no view draws two tones closer than TONE_DISTANCE (CIE76 ΔE, both themes): tested in
// test/ui/insight_tones.test.ts from the token values.

const hue = (token: string, percent = 70) => `color-mix(in srgb, var(${token}) ${percent}%, var(--color-surface))`

export const TONES = {
  model: { fill: hue('--color-chart-1'), meaning: 'The model: model requests and their time, the tokens sent to it' },
  modelCache: { fill: hue('--color-chart-1', 35), meaning: 'Model input written to the prompt cache' },
  thinking: { fill: hue('--color-chart-5'), meaning: 'Thinking: thinking time, reasoning tokens' },
  tools: { fill: hue('--color-chart-2'), meaning: 'Tool calls: their time, a call still running, another tool called next, the tools listed to the model' },
  waiting: { fill: hue('--color-chart-4'), meaning: 'A person: waiting for one, an approval or answer, a session one started' },
  waitingLight: { fill: hue('--color-chart-4', 35), meaning: 'A person, the lighter case: a new prompt' },
  committed: { fill: hue('--color-success'), meaning: 'Committed: a session or write that a commit followed; a commit a passing test saw' },
  changed: { fill: hue('--color-chart-8'), meaning: 'Changed without a commit: files changed after the last test or with no commit, schema or data a query changed' },
  failed: { fill: hue('--color-danger'), meaning: 'Failed or flagged: a failed call or run, a session with two or more problem signals' },
  failedLight: { fill: hue('--color-danger', 35), meaning: 'Failed or flagged, the lighter case: a changed call that failed, one problem signal' },
  repeat: { fill: hue('--color-chart-7'), meaning: 'Repeated: failed calls in a run of 3 or more, a query shape run again' },
  instruction: { fill: hue('--color-chart-6'), meaning: 'Instruction files (CLAUDE.md, AGENTS.md, copilot-instructions.md)' },
  memory: { fill: 'var(--color-memory)', meaning: 'Memory files' },
  codeFiles: { fill: hue('--color-series-7'), meaning: 'Source files: code, query, style and markup' },
  testFiles: { fill: hue('--color-chart-6', 35), meaning: 'Test files' },
  docFiles: { fill: hue('--color-chart-7', 35), meaning: 'Documentation files' },
  configFiles: { fill: hue('--color-chart-2', 35), meaning: 'Config and data files' },
  skills: { fill: hue('--color-chart-5', 35), meaning: 'Skills: their listing to the model' },
  mcp: { fill: hue('--color-chart-3', 35), meaning: 'MCP servers: their instructions to the model' },
  measure: { fill: 'color-mix(in srgb, var(--color-text) 55%, var(--color-surface))',
    meaning: 'The bar\'s own measure, with no parts to tell apart; or the part a split counts' },
  measureLight: { fill: 'color-mix(in srgb, var(--color-text) 34%, var(--color-surface))',
    meaning: 'The rest of that measure: the other part of a split' },
  none: { fill: 'color-mix(in srgb, var(--color-border) 45%, var(--color-surface))',
    meaning: 'Nothing or not known: no change, no next call, not used, too few to compare, not split by repository' },
} as const satisfies Record<string, { fill: string; meaning: string }>

export type Tone = keyof typeof TONES
/**
 * A bar part's colour outside the Insights screen: the session drawer's Tools tab draws the shared Bars with the colour
 * indexes they had before this map (0-3 the first chart tokens, 4-6 their light mixes, 7 grey, 8 danger, 9 success).
 * No Insights view uses an index; a test keeps it so.
 */
export type ToneIndex = number
const INDEXED = [hue('--color-chart-1'), hue('--color-chart-2'), hue('--color-chart-3'), hue('--color-chart-4'), hue('--color-chart-1', 35),
  hue('--color-chart-2', 35), hue('--color-chart-3', 35), 'var(--color-border)', hue('--color-danger', 60), hue('--color-success', 60)]
export const toneFill = (tone: Tone | ToneIndex) => typeof tone === 'number'
  ? INDEXED[((tone % INDEXED.length) + INDEXED.length) % INDEXED.length] : TONES[tone].fill
/** The least CIE76 colour difference between two tones one view draws. */
export const TONE_DISTANCE = 14

/** One entry of a legend: its tone, its name, and the figure it stands for in the card (`value`), with a hover. */
export type LegendItem = { label: string; tone: Tone | ToneIndex; value?: string; hover?: string }

type Drawn = { tone: Tone | ToneIndex; value: number | null; repo?: number }
/**
 * A legend whose figures are the sums of the parts drawn in each tone, over every bar of the chart: `format` writes a
 * sum. The hover says what was summed.
 */
export function summedLegend(items: readonly { label: string; tone: Tone }[], parts: readonly Drawn[], format: (value: number) => string,
  over = 'every bar drawn'): LegendItem[] {
  return items.map(item => {
    const sum = parts.filter(part => part.repo == null && part.tone === item.tone).reduce((total, part) => total + Math.max(0, part.value ?? 0), 0)
    return { ...item, value: format(sum), hover: `${item.label}: ${format(sum)}, summed over ${over}` }
  })
}
