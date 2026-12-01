// ─── Bars split by repository: one colour per repository for the whole Insights screen ─
// Every card answer carries `repo_order`: the 8 repositories of the period with the highest list-price cost, in rank
// order, and `repo_others` (every other repository, summed). Each of the first REPO_COLOURS repositories of repo_order
// has a colour of its own (REPO_TOKENS, in rank order, chosen apart from each other in both themes); every other
// repository is drawn grey, as "Other repositories". A bar the server split carries `repos`: its segments in repo_order
// order, "other" (repo '') last, each with the bar's measures, `share` (of this bar) and `of_repo` (of the repository's
// own total, where the card knows it), per measure.
//
// To split one more card's bars: the server gives its bar rows `repos` (insights.attach_repos); the card builds the
// bar's parts with repoParts(...) (Bars.tsx draws them) and places <RepoLegend> once above its charts. A chart drawn
// by another component colours a segment with repoColourVar(repoColour(order, repo)).
import { fmtNum, fmtShare, fmtUsd } from '../../design/format'
import type { BarPart } from './Bars'

export type RepoRef = { repo: string; name: string | null; cost_usd?: number; requests?: number; sessions?: number }
export type RepoOthers = { repos: number; cost_usd: number; requests: number; sessions: number } | null
type Shares = Record<string, number | null>
/** One repository's part of a bar: the bar's measures under their own names, and their shares. */
export type RepoSegment = { repo: string; name: string | null; share: Shares; of_repo: Shares } & Record<string, unknown>
export type RepoSplit = { repo_order?: RepoRef[]; repo_others?: RepoOthers }

/** The chart tokens of the repository colours, in rank order: six hues apart from each other in both themes (the teal
 * and the magenta of the chart tokens read as twins of the green and the purple, so they are left out). */
export const REPO_TOKENS = ['--color-chart-1', '--color-chart-2', '--color-chart-3', '--color-chart-4', '--color-chart-5', '--color-chart-8'] as const
export const REPO_COLOURS = REPO_TOKENS.length
/** The colour index of "Other repositories". */
export const OTHER = -1
export const OTHER_REPOS = 'Other repositories'

/** A repository's colour index: its position in repo_order, or OTHER for every other repository ('' included). */
export function repoColour(order: readonly RepoRef[] | undefined, repo: string): number {
  const at = repo ? (order ?? []).slice(0, REPO_COLOURS).findIndex(item => item.repo === repo) : -1
  return at < 0 ? OTHER : at
}
/** The CSS colour of a colour index, for an SVG fill or an inline style: a token, never a literal colour. */
export const repoColourVar = (colour: number) => colour === OTHER || !REPO_TOKENS[colour] ? 'var(--color-border)' : `var(${REPO_TOKENS[colour]})`

/** The last folder of a repository root. */
const lastFolder = (repo: string) => repo.split(/[/\\]/).filter(Boolean).at(-1) || repo
/** The last two folders of a repository root ("work/design-session"), to tell apart two repositories of one name. */
const lastTwo = (repo: string) => repo.split(/[/\\]/).filter(Boolean).slice(-2).join('/') || repo

/**
 * The name a repository is shown by: the last folder of its root, or "Other repositories". When two ranked repositories
 * share that name (two clones named design-session), each is named with its parent folder too, so the views never draw
 * one name for two repositories.
 */
export function repoName(order: readonly RepoRef[] | undefined, repo: string): string {
  if (!repo) return OTHER_REPOS
  const found = (order ?? []).find(item => item.repo === repo)
  const name = found?.name || lastFolder(repo)
  const twins = (order ?? []).filter(item => item.repo !== repo && (item.name || lastFolder(item.repo)) === name)
  return twins.length ? lastTwo(repo) : name
}

/** Whether any bar of a card has an "other" segment (repositories outside the ranked ones, or sessions with no folder). */
export const hasOther = (bars: readonly { repos?: readonly RepoSegment[] }[]) => bars.some(bar => bar.repos?.some(segment => !segment.repo))

const sumOf = (rows: readonly RepoRef[], key: 'cost_usd' | 'requests' | 'sessions') => rows.reduce((sum, row) => sum + (row[key] ?? 0), 0)
const count = (value: number, one: string, many: string) => `${fmtNum(value)} ${value === 1 ? one : many}`
/** A repository's figures for the legend's hover: list-price cost, requests and sessions in the period, where known. */
function repoFigures(item: { cost_usd?: number; requests?: number; sessions?: number }) {
  const parts = [item.cost_usd == null ? '' : `${fmtUsd(item.cost_usd)} at list price`,
    item.requests == null ? '' : count(item.requests, 'request', 'requests'),
    item.sessions == null ? '' : count(item.sessions, 'session', 'sessions')].filter(Boolean)
  return parts.length ? `\n${parts.join(' · ')}` : ''
}

/**
 * The legend of a card: each repository with a colour, its list-price cost written after its name, its cost, requests
 * and sessions in its hover; then "Other repositories" (the same figures, summed) when the period has repositories
 * without a colour or a card's bar has an "other" segment (`other`). No legend without a ranked repository.
 */
export function repoLegend(split: RepoSplit, other = false): { key: string; label: string; colour: number; title: string; value: string }[] {
  const ranked = split.repo_order ?? []
  const order = ranked.slice(0, REPO_COLOURS)
  const items = order.map((item, i) => ({
    key: item.repo, label: repoName(ranked, item.repo), colour: i, value: item.cost_usd == null ? '' : fmtUsd(item.cost_usd),
    title: `${item.repo}${item.cost_usd == null ? '' : `: rank ${i + 1} by list-price cost of its requests in the period`}${repoFigures(item)}`,
  }))
  const unranked = ranked.slice(REPO_COLOURS)
  const rest = split.repo_others
  const others = (rest?.repos ?? 0) + unranked.length
  // With no ranked repository every segment is "other": a legend of one grey item says nothing.
  if (!order.length || (!others && !other)) return items
  const summed = rest || unranked.length ? { cost_usd: (rest?.cost_usd ?? 0) + sumOf(unranked, 'cost_usd'),
    requests: (rest?.requests ?? 0) + sumOf(unranked, 'requests'), sessions: (rest?.sessions ?? 0) + sumOf(unranked, 'sessions') } : null
  return [...items, {
    key: '', label: OTHER_REPOS, colour: OTHER, value: summed ? fmtUsd(summed.cost_usd) : '',
    title: `${others ? `${count(others, 'repository', 'repositories')} outside the ${order.length} with the ` +
      'highest list-price cost, summed' : 'No repository outside the ranked ones'}; sessions with no folder are counted here too` +
      (summed ? repoFigures(summed) : ''),
  }]
}

/** The hover of one segment: repository · value · share of this bar · share of the repository's own total where known. */
export function repoHover(p: {
  bar: string; repo: string; name: string; value: string; share: number | null; ofRepo?: number | null; measure: string
}) {
  const own = p.ofRepo == null ? '' : ` · ${fmtShare(p.ofRepo)} of ${p.repo ? p.name : 'their'} own ${p.measure}`
  const where = p.repo ? ` (${p.repo})` : ' (every repository outside the 8 with the highest cost, summed)'
  return `${p.bar} — ${p.name}${where}: ${p.value}${p.share == null ? '' : ` · ${fmtShare(p.share)} of this bar`}${own}.`
}

/** What a hover says of a bar that is not split: its measure is not a sum, so its parts per repository do not add up. */
export const notSplitNote = (measure: string) =>
  `Not split by repository: the ${measure} of a whole is not the sum of the ${measure}s of its parts.`

/**
 * The parts of one bar, one per repository, for one measure of its segments: coloured by repo_order, valued by the
 * measure, with the hover of repoHover. `bar` names the bar in the hover; `measure` names the measure there; `detail`,
 * the bar's own hover (its whole figures, its formula), follows on every segment.
 */
export function repoParts(segments: readonly RepoSegment[] | undefined, key: string, order: readonly RepoRef[] | undefined,
  format: (value: number) => string, bar: string, measure: string, detail = ''): BarPart[] {
  return (segments ?? []).flatMap(segment => {
    const value = segment[key]
    if (typeof value !== 'number' || value <= 0) return []
    const name = repoName(order, segment.repo)
    return [{
      key: `repo:${segment.repo}`, label: name, value, text: format(value), tone: 'none' as const, repo: repoColour(order, segment.repo),
      hover: repoHover({ bar, repo: segment.repo, name, value: format(value), share: segment.share?.[key] ?? null,
        ofRepo: segment.of_repo?.[key] ?? null, measure }) + (detail ? ` ${detail}` : ''),
    }]
  })
}
