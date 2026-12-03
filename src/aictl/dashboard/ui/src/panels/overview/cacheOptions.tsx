import type { PanelProps } from '../types'
import { createMemo, untrack } from 'solid-js'
import { at } from '../data'
import { Measures } from './aControls'
import { field } from './aFields'
import { splitEntries, usageSplit } from './usageSplit'

/** The cache hit rate of each group (cached input over all its input per bucket; a gap where it had too
 * little input), drawn after the rate of all input. */
export function cacheOptions(props: PanelProps) {
  const ctx = untrack(() => props.ctx)
  const grouped = usageSplit(ctx, { source: untrack(() => props.def.sources[1]), measure: 'cached_share',
    datapoint: 'board.series.cache_rate', label: 'Split cache hit rate by',
    lead: { field: field('all', 'All input', 'board.series.cache_rate'), values: () => ctx.read(props.def.sources[0]).value } })
  const legacy = () => ctx.read(props.def.sources[1]).state === 'unavailable' && ctx.read(props.def.sources[0]).value != null
  const scale = createMemo(() => {
    const all = ctx.read(props.def.sources[0]).value
    const groups = legacy() ? [] : splitEntries(at(ctx.read(props.def.sources[1]).value, `${grouped.split()}.cached_share`)) ?? []
    let primary = Infinity, other = Infinity
    for (const group of [...groups, { key: 'all', values: Array.isArray(all) ? all : [] }]) {
      for (const value of group.values) if (typeof value === 'number' && Number.isFinite(value)) {
        if (group.key === null) other = Math.min(other, value)
        else primary = Math.min(primary, value)
      }
    }
    return { floor: primary > .55 && Number.isFinite(primary) ? Math.min(90, Math.floor((primary * 100 - 5) / 10) * 10) : 0, other }
  })
  return { scale, columns: () => legacy() ? [field('all', 'All input', 'board.series.cache_rate')] : grouped.columns(),
    read: () => legacy() ? { ...ctx.read(props.def.sources[0]), value: { all: ctx.read(props.def.sources[0]).value } } : grouped.read(),
    controls: <>{!legacy() && grouped.controls}</>, colours: () => legacy() ? ['total' as const] : grouped.colours(), summary: <Measures ctx={ctx} items={[
    { field: field('cached_share', 'Cached share', 'board.kpi.cached_share'), value: ctx.board('kpis')?.cached_share,
      detail: 'Auto fits the named series and all input. Dots mark measured buckets. Lines connect observations; missing buckets are not zero.' },
    { field: field('saved_usd', 'Estimated cache savings', 'board.saved_usd'),
      value: ctx.board('saved_usd'), detail: 'Extra cache-write cost is not deducted' },
  ]} /> }
}
