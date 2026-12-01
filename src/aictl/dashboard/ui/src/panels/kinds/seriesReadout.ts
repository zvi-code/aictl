import type { Aggregate } from '../../data/datapoints.gen'

type Row = { x: number; values: readonly (number | null)[] }

// Counts, tokens and money add up over a range. A share, a gauge, a duration or a percentile does
// not: ten buckets of 60 % are 60 %, not 600 %. A measure of unknown unit is averaged: a sum of
// what may be samples is never shown as a total.
const summed = new Set(['count', 'tokens', 'usd', 'ai_credits'])
/** How a legend reads a measure over the range: the catalog's own aggregation, else the unit's. */
export const aggregateFor = (unit: string | undefined, aggregate?: Aggregate): Aggregate =>
  aggregate ?? (unit !== undefined && summed.has(unit) ? 'sum' : 'mean')

/** One value per column over the whole range, or null where no bucket has a value. */
export function rangeValues(rows: readonly Row[], aggregates: readonly Aggregate[]): (number | null)[] {
  return aggregates.map((aggregate, column) => {
    const values = rows.flatMap(row => row.values[column] == null ? [] : [row.values[column] as number])
    if (!values.length) return null
    const total = values.reduce((sum, value) => sum + value, 0)
    return aggregate === 'mean' ? total / values.length : total
  })
}

/** How the value axis shows its unit: ticks that carry it, or a title for a unit they cannot carry. */
export function axisNaming(units: readonly (string | undefined)[]): { formatTicks?: true; label?: string } {
  const [unit, ...rest] = units
  if (unit === undefined || rest.some(other => other !== unit)) return {}
  if (unit === 'bytes' || unit === 'seconds' || unit === 'usd') return { formatTicks: true }
  return unit === 'tokens' ? { label: 'tokens' } : {}
}
