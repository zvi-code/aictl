import { fmtPct } from '../design/format'
import { colourSlots, seriesToken } from '../ui/seriesColours'
import { emptyUsage, tokensIn, type UsageBin } from './mapModel'

export const usageName = { cost: 'Cost', 'cached-in': 'Cached in', 'uncached-in': 'Uncached in', out: 'Tokens out' }
export type UsageLane = keyof typeof usageName
export const usageValue = { cost: (bin: UsageBin) => bin.cost, 'cached-in': (bin: UsageBin) => bin.cacheRead,
  'uncached-in': (bin: UsageBin) => bin.cacheWrite + bin.input, out: (bin: UsageBin) => bin.output }

export function totalUsage(bins: readonly UsageBin[]) {
  const sum = emptyUsage(0, 1, bins[0]?.from ?? 0, bins.at(-1)?.to ?? 0)
  for (const bin of bins) {
    for (const key of ['requests', 'priced', 'counted', 'cost', 'mainCost', 'subagentCost', 'cacheRead', 'cacheWrite', 'input', 'output'] as const) sum[key] += bin[key]
    for (const [model, cost] of Object.entries(bin.byModel)) sum.byModel[model] = (sum.byModel[model] ?? 0) + cost
  }
  return sum
}

export const cacheHit = (bin: UsageBin) => fmtPct(tokensIn(bin) ? 100 * bin.cacheRead / tokensIn(bin) : null)
// Keep sub-dollar precision ($0.125, $0.875) while formatting >=$1 cleanly to cents ($10.15).
const dollars = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
const cents = new Intl.NumberFormat('en-US', { maximumFractionDigits: 4 })
export const costText = (usd: number) => usd >= 1 ? `$${dollars.format(usd)}` : `$${cents.format(usd)}`

export interface MapSeries { key: string; label: string; ink: string; value: (bin: UsageBin) => number; group?: 'Agent' | 'Model' }
export const costInk = 'var(--map-cost)'
interface InputSeries extends MapSeries { description: string }
export const cacheRead: InputSeries = { key: 'cacheRead', label: 'Cache read', description: 'input tokens served from cache', ink: 'var(--map-cache-read)', value: usageValue['cached-in'] }
export const cacheWrite: InputSeries = { key: 'cacheWrite', label: 'Cache write', description: 'input tokens written to cache', ink: 'var(--map-cache-write)', value: b => b.cacheWrite }
export const freshInput: InputSeries = { key: 'input', label: 'Fresh in', description: 'input tokens neither read from nor written to cache', ink: 'var(--map-uncached)', value: b => b.input }
export const inputSeries = [cacheRead, cacheWrite, freshInput]
export const outputSeries: MapSeries[] = [
  { key: 'output', label: 'Tokens out', ink: 'var(--map-out)', value: b => b.output },
]

const versionOrder = new Intl.Collator('en', { numeric: true })
export function costSeries(total: UsageBin): MapSeries[] {
  const models = Object.keys(total.byModel).filter(name => total.byModel[name] > 0).sort()
  if (models.length > 1) {
    const slots = colourSlots('model', models)
    // Keep existing colour assignments; list newer versions first within each model family.
    return models.map((name, i): MapSeries => ({ key: name, label: name, ink: `var(${seriesToken(slots[i], i)})`, value: b => b.byModel[name] ?? 0 }))
      .sort((a, b) => {
        const [familyA, versionA = ''] = a.label.split(/(\d+(?:[.-]\d+)*)/, 2)
        const [familyB, versionB = ''] = b.label.split(/(\d+(?:[.-]\d+)*)/, 2)
        return familyA.localeCompare(familyB) || versionOrder.compare(versionB, versionA)
      })
  }
  if (total.mainCost > 0 && total.subagentCost > 0) return [
    { key: 'mainCost', label: 'Main', group: 'Agent', ink: 'var(--work-run)', value: b => b.mainCost },
    { key: 'subagentCost', label: 'Subagents', group: 'Agent', ink: 'var(--work-agent)', value: b => b.subagentCost },
  ]
  return [{ key: 'cost', label: models[0] ?? 'Cost', ink: costInk, value: b => b.cost }]
}

export function stack(series: readonly MapSeries[], bin: UsageBin, max: number) {
  let y = 100
  return series.flatMap(part => {
    const value = part.value(bin)
    if (value <= 0) return []
    const height = 100 * value / max
    y -= height
    return [{ ...part, y, height }]
  })
}
