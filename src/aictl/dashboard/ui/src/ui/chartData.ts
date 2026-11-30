import type uPlot from 'uplot'

export type ChartPoint = { x: number; values: readonly (number | null | undefined)[] }

export function alignChartData(points: readonly ChartPoint[], seriesCount: number): uPlot.AlignedData {
  const byX = new Map<number, ChartPoint['values']>()
  for (const point of points) {
    if (Number.isFinite(point.x)) byX.set(point.x, point.values)
  }
  const xs = [...byX.keys()].sort((a, b) => a - b)
  const series = Array.from({ length: seriesCount }, (_, column) => xs.map(x => {
    const value = byX.get(x)?.[column]
    return value != null && Number.isFinite(value) ? value : null
  }))
  return [xs, ...series]
}

// uPlot pads a flat series by a sliver of its own value, which gives an axis such as
// 16.5-17 with repeated labels. A flat or single-value series gets a range from zero.
export function flatRange(min: number | null, max: number | null): [number, number] | null {
  if (min == null || max == null || min !== max) return null
  if (min === 0) return [0, 1]
  return min > 0 ? [0, min * 1.5] : [min * 1.5, 0]
}

// Values with no neighbour on either side draw no line, so they are drawn as points.
export function isolatedIndices(values: readonly (number | null | undefined)[]): number[] {
  const has = (i: number) => values[i] != null
  return values.flatMap((_, i) => has(i) && !has(i - 1) && !has(i + 1) ? [i] : [])
}

// The x values of a category chart are 1, 2, 3 ...; a tick between two of them has no name.
// A name that does not fit its slot is cut and ends in an ellipsis (the full name is the hover title).
export function categoryLabels(names: readonly string[], xs: readonly number[], slotPx: number, charPx: number): string[] {
  const fit = Math.max(2, Math.floor(slotPx / charPx))
  return xs.map(x => {
    const name = Number.isInteger(x) ? names[x - 1] : undefined
    if (name == null) return ''
    return name.length <= fit ? name : `${name.slice(0, fit - 1)}…`
  })
}

const compact = (digits: number) => new Intl.NumberFormat(undefined, { notation: 'compact', maximumSignificantDigits: digits })
const fixed = (digits: number) => new Intl.NumberFormat(undefined, { minimumFractionDigits: digits, maximumFractionDigits: digits })

// One label per tick, with only the digits that tell neighbouring ticks apart.
export function tickLabels(ticks: readonly number[], unit = ''): string[] {
  const steps = ticks.slice(1).map((tick, i) => Math.abs(tick - ticks[i])).filter(step => step > 0)
  const step = steps.length ? Math.min(...steps) : 1
  const decimals = step < 1 ? Math.min(6, Math.ceil(-Math.log10(step) - 1e-9)) : 0
  const labels = (format: (tick: number) => string) => ticks.map(tick => `${format(tick)}${unit}`)
  let result = decimals ? labels(tick => fixed(decimals).format(tick)) : labels(tick => compact(3).format(tick))
  for (let digits = 4; digits <= 8 && new Set(result).size < ticks.length; digits++) {
    result = labels(tick => compact(digits).format(tick))
  }
  return result
}

/** The bucket a position on the time axis is in: the last x at or before *value* (a bar spans from its x to the next). */
export function bucketAt(xs: readonly number[], value: number): number | null {
  if (!xs.length || value < xs[0]) return null
  let low = 0, high = xs.length - 1
  while (low < high) {
    const mid = (low + high + 1) >> 1
    if (xs[mid] <= value) low = mid
    else high = mid - 1
  }
  return low
}

/** The segment of a stacked bar a value is in. *tops* are the running totals, first series at the bottom;
 * a hidden series or one with no value has no segment. Null above the bar and below zero. */
export function segmentAt(tops: readonly (number | null | undefined)[], visible: readonly boolean[], value: number): number | null {
  if (value < 0) return null
  let below = 0
  for (let i = 0; i < tops.length; i++) {
    const top = tops[i]
    if (top == null || visible[i] === false || top <= below) continue
    if (value <= top) return i
    below = top
  }
  return null
}

/** The line closest to a value, when it is within *reach* of it; else null. */
export function nearestSeries(values: readonly (number | null | undefined)[], visible: readonly boolean[], value: number, reach: number): number | null {
  let best: number | null = null, gap = reach
  values.forEach((own, i) => {
    if (own == null || visible[i] === false) return
    const away = Math.abs(own - value)
    if (away <= gap) { best = i; gap = away }
  })
  return best
}

/** The smallest step between neighbouring x values: the width of one bucket. */
export function stepOf(xs: readonly number[]): number | undefined {
  let step: number | undefined
  for (let i = 1; i < xs.length; i++) {
    const gap = xs[i] - xs[i - 1]
    if (gap > 0 && (step === undefined || gap < step)) step = gap
  }
  return step
}
