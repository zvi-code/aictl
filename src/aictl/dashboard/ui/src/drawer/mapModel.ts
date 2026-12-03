/**
 * The model of the session map: the loaded steps of a flow on one time axis. It answers, at a glance, what the rows
 * below answer one by one: how many turns, who had the clock at each moment (the model or a kind of tool), where the
 * skills came in, how the context grew, and where it failed. Pure, so every rule of the drawing is tested without a browser.
 */
import { contextOf, timingOf, WORK_ORDER, type Segment, type Work } from './chartModel'
import { NO_MODEL } from '../design/format'
import { GAP_S, promptLine, spansOf, type Step } from './flowSteps'
import { isShellTool } from './shellCommand'

/** A stretch of time with no pause longer than GAP_S in it. */
export interface Piece { from: number; to: number; x: number; w: number }
/** A pause between two pieces: drawn as a narrow break of a fixed width, whatever its length. */
export interface Break { x: number; w: number; seconds: number }

/**
 * The time axis of the map, from 0 to 1. Time with steps in it is drawn to scale; each pause longer than GAP_S is a
 * narrow break, so a night between two turns does not squeeze the work into a few pixels.
 */
export interface Axis { pieces: Piece[]; breaks: Break[]; active: number; paused: number; x: (ts: number) => number }

/** Clock time at a plot coordinate, including coordinates inside a compressed pause. */
export function timeAt(axis: Axis, x: number) {
  const pieces = axis.pieces
  if (!pieces.length) return 0
  let low = 0, high = pieces.length - 1
  while (low < high) {
    const mid = (low + high) >> 1
    if (pieces[mid].x + pieces[mid].w >= x) high = mid; else low = mid + 1
  }
  const p = pieces[low], prev = pieces[low - 1]
  if (x < p.x && prev) return prev.to + (p.from - prev.to) * (x - prev.x - prev.w) / (p.x - prev.x - prev.w)
  return p.from + (p.to - p.from) * Math.max(0, Math.min(1, (x - p.x) / p.w))
}

/** The width of one break, as a share of the axis; all breaks together take at most BREAKS_MAX. */
const BREAK_W = 0.012
const BREAKS_MAX = 0.3
/** A piece shorter than this is drawn as if it took this long, in seconds, so a lone instant step still has a place. */
const MIN_PIECE_S = 1

/** When a step stopped being active: a prompt's recorded end is the end of its turn, which is not activity. */
const activeEnd = (step: Step) => step.kind === 'prompt' ? step.ts : step.end

export function axisOf(steps: readonly Step[]): Axis {
  const spans: { from: number; to: number }[] = []
  for (const step of steps) {
    const from = step.start, to = Math.max(step.start, activeEnd(step))
    const last = spans.at(-1)
    if (!last || from - last.to > GAP_S) spans.push({ from: Math.max(from, last?.to ?? -Infinity), to: Math.max(to, last?.to ?? -Infinity) })
    else {
      last.to = Math.max(last.to, to)
      last.from = Math.max(spans.at(-2)?.to ?? -Infinity, Math.min(last.from, from))
    }
  }
  const length = (span: { from: number; to: number }) => Math.max(MIN_PIECE_S, span.to - span.from)
  const active = spans.reduce((total, span) => total + length(span), 0)
  const gaps = Math.max(0, spans.length - 1)
  const breakW = gaps ? Math.min(BREAK_W, BREAKS_MAX / gaps) : 0
  const rest = 1 - breakW * gaps
  const pieces: Piece[] = [], breaks: Break[] = []
  let x = 0, paused = 0
  spans.forEach((span, index) => {
    if (index) {
      const seconds = span.from - spans[index - 1].to
      breaks.push({ x, w: breakW, seconds })
      paused += seconds
      x += breakW
    }
    const w = active ? rest * length(span) / active : rest
    pieces.push({ ...span, x, w })
    x += w
  })
  const place = (ts: number) => {
    if (!pieces.length) return 0
    let low = 0, high = pieces.length - 1
    while (low < high) {
      const middle = (low + high) >> 1
      if (pieces[middle].to >= ts) high = middle; else low = middle + 1
    }
    const piece = pieces[low]
    if (ts <= piece.from) return piece.x
    if (ts >= piece.to) return piece.x + piece.w
    return piece.x + piece.w * (ts - piece.from) / (piece.to - piece.from)
  }
  return { pieces, breaks, active, paused, x: place }
}

/** What had the clock: a kind of work, or a request or call that failed. One colour each. */
export type Busy = Work | 'failed'
/** One column of the work band: the share of its time each kind of work had the clock. The rest was idle. */
export interface Bin { x: number; w: number; parts: { work: Busy; share: number; seconds: number }[] }

const BUSY_ORDER: readonly Busy[] = [...WORK_ORDER, 'failed']

/** A segment that took time, under the colour it is drawn in. */
function partsOf(segment: Segment): { key: Busy; from: number; to: number }[] {
  if (segment.to == null || segment.to <= segment.from) return []
  return [{ key: segment.failed ? 'failed' : segment.work, from: segment.from, to: segment.to }]
}

/**
 * The work band: `count` columns over the axis, each holding the share of its time the model and each kind of tool
 * were working. A failed request or call takes the colour of failure. Calls that ran at the same time share the
 * column in proportion. A call with no reported duration takes no time, so it is not in the band (it is in the rows).
 */
export const WORK_BINS = 240
export function binsOf(steps: readonly Step[], axis: Axis, count = WORK_BINS): Bin[] {
  const sums = Array.from({ length: count }, () => new Map<Busy, { width: number; seconds: number }>())
  const edges = Array.from({ length: count + 1 }, (_, i) => timeAt(axis, i / count))
  for (const step of steps) {
    for (const segment of timingOf(step).segments) {
      for (const part of partsOf(segment)) {
        const x0 = axis.x(step.start + part.from), x1 = axis.x(step.start + part.to)
        const first = Math.min(count - 1, Math.floor(x0 * count)), last = Math.min(count - 1, Math.floor(x1 * count))
        for (let index = first; index <= last; index++) {
          const overlap = Math.min(x1, (index + 1) / count) - Math.max(x0, index / count)
          if (overlap <= 0) continue
          const sum = sums[index].get(part.key) ?? { width: 0, seconds: 0 }
          sum.width += overlap
          sum.seconds += Math.max(0, Math.min(step.start + part.to, edges[index + 1]) - Math.max(step.start + part.from, edges[index]))
          sums[index].set(part.key, sum)
        }
      }
    }
  }
  const bins: Bin[] = []
  sums.forEach((sum, index) => {
    if (!sum.size) return
    const total = [...sum.values()].reduce((all, value) => all + value.width, 0)
    const full = Math.max(1 / count, total)
    bins.push({ x: index / count, w: 1 / count, parts: BUSY_ORDER.filter(work => sum.has(work)).map(work =>
      ({ work, share: sum.get(work)!.width / full, seconds: sum.get(work)!.seconds })) })
  })
  return bins
}

/** One tool of a kind of work: its name, its calls and their summed time. */
export interface ToolTotal { name: string; count: number; seconds: number }

/**
 * The time of each kind of work, summed over its requests or calls, how many there were, and the tools of the kind
 * (most calls first), so a key can say which tools a colour holds.
 */
export interface WorkTotal { work: Work; seconds: number; count: number; failed: number; failedSeconds: number; tools: ToolTotal[] }

export function workTotals(steps: readonly Step[]): WorkTotal[] {
  const totals = new Map<Work, WorkTotal>()
  const tools = new Map<Work, Map<string, ToolTotal>>()
  for (const step of steps) {
    for (const segment of timingOf(step).segments) {
      // A subagent's whole run, drawn on its end row, is its steps' time counted again: the steps are already here.
      if (segment.event.type !== 'api_call' && segment.event.type !== 'tool_use') continue
      const total = totals.get(segment.work) ?? { work: segment.work, seconds: 0, count: 0, failed: 0, failedSeconds: 0, tools: [] }
      const took = segment.to == null ? 0 : Math.max(0, segment.to - segment.from)
      total.seconds += took
      total.count += 1
      if (segment.failed) { total.failed++; total.failedSeconds += took }
      totals.set(segment.work, total)
      if (segment.event.type === 'tool_use') {
        const name = segment.event.to || segment.event.name || 'tool name not reported'
        const named = tools.get(segment.work) ?? new Map<string, ToolTotal>()
        const tool = named.get(name) ?? { name, count: 0, seconds: 0 }
        tool.count += 1
        tool.seconds += took
        named.set(name, tool)
        tools.set(segment.work, named)
      }
    }
  }
  return WORK_ORDER.filter(work => totals.has(work)).map(work => ({
    ...totals.get(work)!, tools: [...tools.get(work)?.values() ?? []].sort((a, b) => b.count - a.count || (a.name < b.name ? -1 : 1)),
  }))
}

/** A turn on the map: from its prompt to the next prompt. */
/** `turn`: the number from the session's start; null when the server could not count the turns before the loaded ones. */
export interface MapTurn { step: string; turn: number | null; x: number; w: number; text: string; ts: number }

export function turnsOf(steps: readonly Step[], axis: Axis, scopeAgent = ''): MapTurn[] {
  const prompts = steps.filter(step => step.kind === 'prompt' && (step.agent || '') === scopeAgent)
  return prompts.map((step, index) => {
    const x = axis.x(step.ts)
    const end = index + 1 < prompts.length ? axis.x(prompts[index + 1].ts) : 1
    return { step: step.id, turn: step.lead._turnUnknown ? null : step.lead._turnIndex || index + 1, x, w: Math.max(0, end - x), text: promptLine(step.lead), ts: step.ts }
  })
}

/** One mark on a lane: the skills used, or the failures, at one place of the axis. Marks too close to tell apart are one mark. */
export interface MapMark { step: string; x: number; names: string[]; count: number; ts: number; label?: string; side?: 'start' | 'end' }

/** Marks closer than this share of the axis are drawn as one. */
const NEAR = 0.008

function cluster(points: { step: string; x: number; name: string; ts: number }[], near = NEAR): MapMark[] {
  const marks: MapMark[] = []
  for (const point of [...points].sort((a, b) => a.x - b.x)) {
    const last = marks.at(-1)
    if (last && point.x - last.x <= near) {
      last.count += 1
      if (point.name && !last.names.includes(point.name)) last.names.push(point.name)
    } else marks.push({ step: point.step, x: point.x, names: point.name ? [point.name] : [], count: 1, ts: point.ts })
  }
  return marks
}

/** Every skill use of the loaded steps, where it happened. */
export function skillMarks(steps: readonly Step[], axis: Axis): MapMark[] {
  return cluster(steps.flatMap(step => step.skills.map(use => ({ step: step.id, x: axis.x(use.ts), name: use.name, ts: use.ts }))))
}

/** Every failed step, where it happened. `near`: marks closer than this share of the axis are one mark with their count;
 * the map passes the width a mark and its count take, so the counts of a long session never run together. */
export function failureMarks(steps: readonly Step[], axis: Axis, near = NEAR): MapMark[] {
  return cluster(steps.filter(step => step.failed).map(step => ({ step: step.id, x: axis.x(step.start), name: '', ts: step.start })),
    Math.max(NEAR, near))
}

/** The share of the axis a failure mark with a count of up to three digits takes: the icon and the count, in px. */
export const FAIL_MARK_PX = 36

/**
 * The text beside each mark: its names when they fit before the next mark, else the first name and how many more.
 * A mark with no room after it (the last one, at the end of the axis) takes its text before it, when that is free.
 * With no room on either side it says the count. `capacity` is the width of the axis in characters.
 */
export function labelMarks(marks: readonly MapMark[], capacity: number): MapMark[] {
  let taken = 0
  return marks.map((mark, index) => {
    const all = mark.names.join(', ')
    const short = mark.names.length > 1 ? `${mark.names[0]} +${mark.names.length - 1}` : all
    const fit = (room: number) => all.length <= room ? all : short.length <= room ? short : undefined
    const after = all ? fit(((marks[index + 1]?.x ?? 1) - mark.x) * capacity - 3) : undefined
    const before = all && after == null ? fit((mark.x - taken) * capacity - 3) : undefined
    const label = after ?? before ?? (mark.count > 1 ? String(mark.count) : '')
    const side = after == null && before != null ? 'start' as const : 'end' as const
    taken = side === 'end' ? mark.x + (label.length + 3) / capacity : mark.x
    return { ...mark, label, side }
  })
}

/** The context of the scope agent's requests over the axis, and what a compaction left. */
export interface ContextPoint { x: number; value: number; step: string }

export function contextPoints(steps: readonly Step[], axis: Axis, scopeAgent = ''): ContextPoint[] {
  const points: ContextPoint[] = []
  for (const step of steps) {
    if ((step.agent || '') !== scopeAgent) continue
    const value = step.call ? contextOf(step.call) : step.kind === 'compaction' ? step.lead.after_tokens ?? undefined : undefined
    if (value != null) points.push({ x: axis.x(step.call?.ts ?? step.ts), value, step: step.id })
  }
  return points.sort((a, b) => a.x - b.x)
}

/**
 * The filled outline of the context points as an SVG path in a box `width` by `height`: each value holds until the
 * next request, so growth shows as steps up and a compaction as a drop.
 */
export function contextPath(points: readonly ContextPoint[], max: number, width = 1000, height = 100) {
  if (!points.length || max <= 0) return ''
  const y = (value: number) => +(height - Math.min(1, value / max) * height).toFixed(2)
  const x = (share: number) => +(share * width).toFixed(2)
  let path = `M${x(points[0].x)},${height}`
  points.forEach((point, index) => {
    path += ` L${x(point.x)},${y(point.value)} L${x(points[index + 1]?.x ?? 1)},${y(point.value)}`
  })
  return `${path} L${x(1)},${height} Z`
}

/**
 * One column of the Cost and Tokens lanes: the model requests whose reply arrived in it, every agent's, and what they
 * cost and read and wrote. `from` and `to` are the first and last reply in the column. Tokens in is what a request read:
 * input (not served from the cache) + cache read + cache write.
 */
export interface UsageBin {
  x: number; w: number; from: number; to: number
  requests: number; priced: number; cost: number
  mainCost: number; subagentCost: number; byModel: Record<string, number>
  /** Requests that report token counts: a request without them adds nothing to the tokens. */
  counted: number; input: number; cacheRead: number; cacheWrite: number; output: number
}

/** Tokens in of a column or a total: what the requests read, from the cache or not. */
export const tokensIn = (usage: { input: number; cacheRead: number; cacheWrite: number }) => usage.input + usage.cacheRead + usage.cacheWrite

/** About four pixels per column, with a bound on SVG size on ultra-wide displays. */
export const usageCount = (widthPx: number) => Math.max(48, Math.min(360, Math.floor(widthPx / 4)))

export function emptyUsage(x: number, w: number, from: number, to: number): UsageBin {
  return { x, w, from, to, requests: 0, priced: 0, cost: 0, mainCost: 0, subagentCost: 0, byModel: Object.create(null),
    counted: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0 }
}

/**
 * The Cost and Tokens lanes: `count` columns over the axis, each summing the requests whose reply arrived in it. A
 * request is counted at its reply, so a day of work is a few hundred columns, not one mark per request.
 */
export function usageBins(steps: readonly Step[], axis: Axis, count = 120, scopeAgent = ''): UsageBin[] {
  const bins = new Map<number, UsageBin>()
  for (const step of steps) {
    for (const event of step.events) {
      if (event.type !== 'api_call') continue
      const index = Math.min(count - 1, Math.max(0, Math.floor(axis.x(event.ts) * count)))
      const bin = bins.get(index) ?? emptyUsage(index / count, 1 / count, event.ts, event.ts)
      bin.from = Math.min(bin.from, event.ts)
      bin.to = Math.max(bin.to, event.ts)
      bin.requests += 1
      if (event.cost_usd != null) {
        bin.priced += 1
        bin.cost += event.cost_usd
        if ((event.agent_id || '') === scopeAgent) bin.mainCost += event.cost_usd
        else bin.subagentCost += event.cost_usd
        const model = event.model || NO_MODEL
        bin.byModel[model] = (bin.byModel[model] ?? 0) + event.cost_usd
      }
      const tokens = event.tokens
      if (tokens && [tokens.input, tokens.output, tokens.cache_read, tokens.cache_creation].some(value => value != null)) {
        bin.counted += 1
        bin.input += tokens.input ?? 0
        bin.cacheRead += tokens.cache_read ?? 0
        bin.cacheWrite += tokens.cache_creation ?? 0
        bin.output += tokens.output ?? 0
      }
      bins.set(index, bin)
    }
  }
  return [...bins.values()].sort((a, b) => a.x - b.x)
}

/** A commit of the session, as the session's record gives it. */
export interface MapCommit { sha: string; ts: number; subject: string }

/** The commits of the session's record (the rows the Commits tab lists), with a time: what the map can place. */
export function commitsOf(rows: readonly Record<string, unknown>[] | null | undefined): MapCommit[] {
  return (rows ?? []).flatMap(row => {
    const ts = Number(row.ts), sha = typeof row.sha === 'string' ? row.sha : ''
    return sha && Number.isFinite(ts) && ts > 0 ? [{ sha, ts, subject: typeof row.subject === 'string' ? row.subject : '' }] : []
  }).sort((a, b) => a.ts - b.ts)
}

/** A commit's time is the end of the call that made it, or its reflog time, in whole seconds: this much either side. */
const COMMIT_SLACK_S = 2

/** Commit marks: one or more commits at one place of the axis, and the step a click goes to. */
export interface CommitMark { step: string; x: number; ts: number; commits: MapCommit[] }

/**
 * Each commit at its time, joined with the commits closer than `near` (a share of the axis). Its step is the shell call
 * that ran while it was made: the shortest loaded step whose time holds the commit's, a shell call first; else the
 * nearest step. A commit outside the time of the loaded steps is not drawn: `outside` counts them.
 */
export function commitMarks(commits: readonly MapCommit[], steps: readonly Step[], axis: Axis, near = NEAR): { marks: CommitMark[]; outside: number } {
  const first = axis.pieces[0], last = axis.pieces.at(-1)
  if (!first || !last) return { marks: [], outside: commits.length }
  const inside = commits.filter(commit => commit.ts >= first.from - COMMIT_SLACK_S && commit.ts <= last.to + COMMIT_SLACK_S)
  const shell = (step: Step) => step.tools.some(tool => isShellTool(tool.to ?? tool.name))
  const stepOf = (ts: number) => {
    let best: Step | undefined, score = Infinity
    for (const step of steps) {
      const end = Math.max(step.start, activeEnd(step))
      const holds = ts >= step.start - COMMIT_SLACK_S && ts <= end + COMMIT_SLACK_S
      // A step that holds the commit scores below every step that does not; among them a shell call, then the shortest.
      const distance = holds ? (shell(step) ? 0 : 1) + (end - step.start) / 1e9 : 2 + Math.min(Math.abs(ts - step.start), Math.abs(ts - end))
      if (distance < score) { best = step; score = distance }
    }
    return best?.id ?? ''
  }
  const marks: CommitMark[] = []
  for (const commit of inside) {
    const x = axis.x(commit.ts), mark = marks.at(-1)
    if (mark && x - mark.x <= Math.max(NEAR, near)) mark.commits.push(commit)
    else marks.push({ step: stepOf(commit.ts), x, ts: commit.ts, commits: [commit] })
  }
  return { marks, outside: commits.length - inside.length }
}

/** The share of the axis a commit mark with a count takes, in px, as FAIL_MARK_PX for failures. */
export const COMMIT_MARK_PX = 36

/** A subagent on the map: from its first loaded step to its last. */
export interface MapSpan { agent: string; step: string; x: number; w: number; outcome: string; text: string }

export function spanBars(steps: readonly Step[], axis: Axis, scopeAgent = ''): MapSpan[] {
  return [...spansOf(steps, scopeAgent).values()].map(span => {
    const x = axis.x(Math.min(...span.steps.map(step => step.start)))
    const end = axis.x(Math.max(...span.steps.map(step => step.end)))
    return { agent: span.agent, step: (span.start ?? span.steps[0]).id, x, w: Math.max(0, end - x), outcome: span.outcome, text: span.description }
  })
}

/** The times written under the axis: the start of each piece that has room for a label, and the end. */
export function ticksOf(axis: Axis, room = 0.14, endRoom = room): { x: number; ts: number; end?: boolean }[] {
  const ticks: { x: number; ts: number; end?: boolean }[] = []
  for (const piece of axis.pieces) {
    if (!ticks.length || piece.x - ticks.at(-1)!.x >= room) ticks.push({ x: piece.x, ts: piece.from })
  }
  const last = axis.pieces.at(-1)
  if (last) {
    // The end label is drawn before the end, a tick's label after its tick: `endRoom` holds both labels.
    while (ticks.length > 1 && 1 - ticks.at(-1)!.x < endRoom) ticks.pop()
    ticks.push({ x: 1, ts: last.to, end: true })
  }
  return ticks
}

/** Where each step is on the axis, for finding the step under the pointer. */
export interface Placed { step: Step; x0: number; x1: number }
export const placeSteps = (steps: readonly Step[], axis: Axis): Placed[] =>
  steps.map(step => ({ step, x0: axis.x(step.start), x1: axis.x(Math.max(step.start, activeEnd(step))) }))

/** The step at a place of the axis: the shortest one that covers it, else the nearest. */
export function stepAt(placed: readonly Placed[], x: number): Step | undefined {
  let best: Placed | undefined, score = Infinity
  for (const item of placed) {
    const inside = x >= item.x0 && x <= item.x1
    const distance = inside ? (item.x1 - item.x0) / 1000 : Math.min(Math.abs(x - item.x0), Math.abs(x - item.x1)) + 1
    if (distance < score) { best = item; score = distance }
  }
  return best?.step
}

/** Each skill used in the loaded steps, with the steps that used it, in the order first used. */
export interface SkillSummary { name: string; uses: { step: string; ts: number; failed: boolean }[] }

export function skillsUsed(steps: readonly Step[]): SkillSummary[] {
  const skills = new Map<string, SkillSummary>()
  for (const step of steps) {
    for (const use of step.skills) {
      const key = use.name.toLowerCase()
      const summary = skills.get(key) ?? { name: use.name, uses: [] }
      summary.uses.push({ step: step.id, ts: use.ts, failed: use.failed })
      skills.set(key, summary)
    }
  }
  return [...skills.values()]
}
