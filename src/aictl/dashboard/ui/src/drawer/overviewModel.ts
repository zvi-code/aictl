import { fmtNum, fmtPct } from '../design/format'
/** The call each point of a sampled context series stands for: point *i* is the highest of calls i·step+1 to
 * (i+1)·step, drawn at its first call, so the axis reads model calls (402), not points (200). */
export function contextCalls(series: readonly unknown[] | null | undefined, step?: number | null): number[] {
  const every = Math.max(1, step ?? 1)
  return (series ?? []).map((_value, index) => index * every + 1)
}

export function median(values: readonly (number | null | undefined)[]) {
  const sorted = values.filter((value): value is number => value != null && Number.isFinite(value)).sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return !sorted.length ? undefined : sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

/**
 * A run's figure against the median of the project's earlier runs, as the median (*format*ted) and how far from it:
 * a percentage within twice the median, a multiple past it ("+318972%" read as nothing).
 */
export function runDelta(value?: number | null, base?: number | null, format: (value: number) => string = fmtNum) {
  if (value == null || !base) return undefined
  const delta = (value - base) / base
  const median = `median ${format(base)}`
  if (Math.abs(delta) < .05) return `Within 5% of the ${median}`
  if (value >= 2 * base) return `${fmtNum(Number((value / base).toPrecision(3)))}× the ${median}`
  return `${delta > 0 ? '+' : ''}${fmtPct(delta * 100)} vs the ${median}`
}

export function buckets(
  points: readonly { ts: number; value: number | null }[], since: number, until: number, sum: boolean,
) {
  const step = Math.max(1, (until - since) / 40)
  const values = new Array<number>(40).fill(0)
  const counts = new Array<number>(40).fill(0)
  for (const point of points) {
    if (point.value == null || point.ts < since || point.ts > until) continue
    const index = Math.min(39, Math.floor((point.ts - since) / step))
    values[index] += point.value
    counts[index]++
  }
  return { starts: values.map((_, index) => since + index * step),
    values: values.map((value, index) => !counts[index] ? null : sum ? value : value / counts[index]), step }
}
