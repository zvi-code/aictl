/**
 * The model of the session map: the loaded steps of a flow on one time axis. It answers, at a glance, what the rows
 * below answer one by one: how many turns, who had the clock at each moment (the model or a kind of tool), where the
 * skills came in, how the context grew, and where it failed. Pure, so every rule of the drawing is tested without a browser.
 */
import { contextOf, timingOf, WORK_ORDER, type Segment, type Work } from './chartModel'
import { GAP_S, promptLine, spansOf, type Step } from './flowSteps'

/** A stretch of time with no pause longer than GAP_S in it. */
export interface Piece { from: number; to: number; x: number; w: number }
/** A pause between two pieces: drawn as a narrow break of a fixed width, whatever its length. */
export interface Break { x: number; w: number; seconds: number }

/**
 * The time axis of the map, from 0 to 1. Time with steps in it is drawn to scale; each pause longer than GAP_S is a
 * narrow break, so a night between two turns does not squeeze the work into a few pixels.
 */
export interface Axis { pieces: Piece[]; breaks: Break[]; active: number; paused: number; x: (ts: number) => number }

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
export interface Bin { x: number; w: number; parts: { work: Busy; share: number }[] }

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
export function binsOf(steps: readonly Step[], axis: Axis, count = 240): Bin[] {
  const sums = Array.from({ length: count }, () => new Map<Busy, number>())
  for (const step of steps) {
    for (const segment of timingOf(step).segments) {
      for (const part of partsOf(segment)) {
        const x0 = axis.x(step.start + part.from), x1 = axis.x(step.start + part.to)
        const first = Math.min(count - 1, Math.floor(x0 * count)), last = Math.min(count - 1, Math.floor(x1 * count))
        for (let index = first; index <= last; index++) {
          const overlap = Math.min(x1, (index + 1) / count) - Math.max(x0, index / count)
          if (overlap > 0) sums[index].set(part.key, (sums[index].get(part.key) ?? 0) + overlap)
        }
      }
    }
  }
  const bins: Bin[] = []
  sums.forEach((sum, index) => {
    if (!sum.size) return
    const total = [...sum.values()].reduce((all, value) => all + value, 0)
    const full = Math.max(1 / count, total)
    bins.push({ x: index / count, w: 1 / count, parts: BUSY_ORDER.filter(work => sum.has(work)).map(work => ({ work, share: sum.get(work)! / full })) })
  })
  return bins
}

/** One tool of a kind of work: its name, its calls and their summed time. */
export interface ToolTotal { name: string; count: number; seconds: number }

/**
 * The time of each kind of work, summed over its requests or calls, how many there were, and the tools of the kind
 * (most calls first), so a key can say which tools a colour holds.
 */
export interface WorkTotal { work: Work; seconds: number; count: number; failed: number; tools: ToolTotal[] }

export function workTotals(steps: readonly Step[]): WorkTotal[] {
  const totals = new Map<Work, WorkTotal>()
  const tools = new Map<Work, Map<string, ToolTotal>>()
  for (const step of steps) {
    for (const segment of timingOf(step).segments) {
      // A subagent's whole run, drawn on its end row, is its steps' time counted again: the steps are already here.
      if (segment.event.type !== 'api_call' && segment.event.type !== 'tool_use') continue
      const total = totals.get(segment.work) ?? { work: segment.work, seconds: 0, count: 0, failed: 0, tools: [] }
      const took = segment.to == null ? 0 : Math.max(0, segment.to - segment.from)
      total.seconds += took
      total.count += 1
      total.failed += segment.failed ? 1 : 0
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
  return points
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
