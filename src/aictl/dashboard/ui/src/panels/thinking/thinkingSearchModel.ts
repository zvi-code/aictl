// The thinking search screen: the request it sends, and how a result reads. Every count and page comes from the
// store (/api/board/thinking/search); nothing here counts rows.
import type { DetailThinkingSearch } from '../../data/contract.gen'
import type { AgentEntry } from '../../drawer/shared'
import { fmtNum, fmtShare } from '../../design/format'
import { visibilityClasses, type ThinkingMetadata, type Visibility } from '../../drawer/thinkingModel'

export type SearchBlock = DetailThinkingSearch['blocks'][number] & ThinkingMetadata & { text_state?: string }
type ProviderKind = { provider: string | null; visibility_class: string | null; block_kind: string | null
  blocks: number; chars: number | null; encrypted_bytes: number | null }
export type ThinkingSearch = Omit<DetailThinkingSearch, 'blocks'> & {
  blocks: SearchBlock[]; by_provider_kind?: ProviderKind[]; excluded_hashes?: number
}
export const visibilityFilters = ['all', ...visibilityClasses] as const
export type VisibilityFilter = typeof visibilityFilters[number]
export function searchFilters(search: string) {
  const params = new URLSearchParams(search)
  return { q: params.get('tq')?.trim() ?? '', visibility: visibilityFilters.find(v => v === params.get('visibility')) ?? 'all',
    provider: params.get('provider')?.trim() ?? '' }
}

/** Multiple block kinds can contribute to one provider × visibility segment. Counts are not page counts. */
export function providerBreakdown(rows: readonly ProviderKind[]) {
  const segments = new Map<string, { id: string; provider: string; visibility: Visibility; blocks: number }>()
  for (const row of rows) {
    const provider = row.provider ?? ''
    const visibility = visibilityClasses.find(v => v === row.visibility_class) ?? 'unknown'
    const id = JSON.stringify([provider, visibility])
    const segment = segments.get(id) ?? { id, provider, visibility, blocks: 0 }
    segment.blocks += row.blocks
    segments.set(id, segment)
  }
  return [...segments.values()]
}
export type SearchSort = 'ts' | 'chars'
export type SearchState = { q: string; sort: SearchSort; ascending: boolean; offset: number; visibility?: VisibilityFilter; provider?: string }
export const PAGE_SIZE = 50

/** The query of one page: the search, its order and page, and the page's period, tools and model. */
export function searchQuery(state: SearchState, period: { since: number; until: number },
  tools: readonly string[] | null, model: string): URLSearchParams {
  const query = new URLSearchParams({
    since: String(period.since), until: String(period.until), sort: state.sort, order: state.ascending ? 'asc' : 'desc',
    offset: String(state.offset), limit: String(PAGE_SIZE),
  })
  if (state.q.trim()) query.set('q', state.q.trim())
  if (state.visibility && state.visibility !== 'all') query.set('visibility', state.visibility)
  if (state.provider) query.set('provider', state.provider)
  if (tools) query.set('tool', tools.join(','))
  if (model && model !== 'all') query.set('model', model)
  return query
}

/** What the search looks for: whole terms (as Kusto's has: no letter or digit either side) and quoted phrases. */
export type Needles = Pick<DetailThinkingSearch['search'], 'terms' | 'phrases'>
// The text kept before the first match, so a one-line cell shows the match near its start.
const LEAD = 40

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** One expression that finds any term or phrase of the search, ignoring case; undefined for an empty search. */
export function matcher(search: Needles | undefined): RegExp | undefined {
  const parts = [
    ...(search?.phrases ?? []).filter(Boolean).map(escape),
    ...(search?.terms ?? []).filter(Boolean).map(term => `(?<![\\p{L}\\p{N}])${escape(term)}(?![\\p{L}\\p{N}])`),
  ]
  return parts.length ? new RegExp(parts.join('|'), 'giu') : undefined
}

/** The snippet as it sits in the block, the first match moved near its start: an ellipsis where text before or after
    it is left out. */
export function snippetText(block: SearchBlock, search?: Needles): string {
  if (!block.snippet) return ''
  const start = block.snippet_at ?? 0
  let text = block.snippet.replace(/\s+/g, ' ').trim()
  const found = matcher(search)?.exec(text)
  const cut = found && found.index > LEAD ? text.lastIndexOf(' ', found.index - LEAD) + 1 || found.index - LEAD : 0
  text = text.slice(cut)
  const before = start > 0 || cut > 0 ? '…' : ''
  const after = block.chars != null && start + block.snippet.length < block.chars ? '…' : ''
  return `${before}${text}${after}`
}

/** A text cut into the runs that match the search and those that do not, for marking the matches. */
export function markParts(text: string, search?: Needles): { text: string; match: boolean }[] {
  const find = matcher(search)
  if (!find || !text) return text ? [{ text, match: false }] : []
  const parts: { text: string; match: boolean }[] = []
  let at = 0
  for (const found of text.matchAll(find)) {
    if (!found[0]) continue
    if (found.index > at) parts.push({ text: text.slice(at, found.index), match: false })
    parts.push({ text: found[0], match: true })
    at = found.index + found[0].length
  }
  if (at < text.length) parts.push({ text: text.slice(at), match: false })
  return parts
}

type Day = DetailThinkingSearch['by_day'][number]

/** The per-day chart: one bar per UTC day, a value axis from zero to a round number above the busiest day (so it has
    ticks), and per day its blocks and characters for the tooltip. */
export function dayPlot(days: readonly Day[]) {
  const top = Math.max(0, ...days.map(day => day.blocks))
  return {
    points: days.map(day => ({ x: day.day, values: [day.blocks] })),
    yRange: [0, roundUp(top)] as const,
    tip: (index: number) => {
      const day = days[index]
      return day && { day: day.day, blocks: `${fmtNum(day.blocks)} ${day.blocks === 1 ? 'block' : 'blocks'}`, chars: `${fmtNum(day.chars)} characters` }
    },
  }
}

/** The smallest of 1, 2 or 5 times a power of ten at or above n (at least 1). */
export function roundUp(n: number): number {
  if (!(n > 1)) return 1
  const power = 10 ** Math.floor(Math.log10(n))
  return [1, 2, 5, 10].map(step => step * power).find(value => value >= n)!
}

/** "1,204 blocks · 37%" of one tool or model among all matches. */
export const shareText = (blocks: number, total: number) =>
  `${fmtNum(blocks)} ${blocks === 1 ? 'block' : 'blocks'} · ${total ? fmtShare(blocks / total) : '0%'}`

/** "51–100 of 4,059". */
export function pageText(offset: number, shown: number, total: number) {
  return shown ? `${fmtNum(offset + 1)}–${fmtNum(offset + shown)} of ${fmtNum(total)}` : `0 of ${fmtNum(total)}`
}

/** Where a result opens: its session's flow, at its model call when the block names one. */
export function flowTarget(block: Pick<SearchBlock, 'call_ts' | 'session_id'>, requestId?: string):
  { id: string; extra?: Pick<AgentEntry, 'callAt' | 'flowRef'> } {
  const extra = { ...(block.call_ts != null ? { callAt: block.call_ts } : {}),
    ...(requestId ? { flowRef: { field: 'request_id' as const, id: requestId } } : {}) }
  return block.call_ts != null || requestId ? { id: block.session_id, extra } : { id: block.session_id }
}

/** What the search did, in words: whole terms, quoted phrases, or every block. */
export function searchSummary(search: DetailThinkingSearch['search']): string {
  const parts = [
    search.terms.length ? `whole terms ${search.terms.map(term => `“${term}”`).join(' and ')}` : '',
    search.phrases.length ? `the text ${search.phrases.map(phrase => `“${phrase}”`).join(' and ')}` : '',
  ].filter(Boolean)
  return parts.length ? `Blocks with ${parts.join(' and ')}` : 'Every block'
}
