import { createMemo, createSignal, For, Show } from 'solid-js'
import type { BoardByModel, BoardUsageBy } from '../../data/contract.gen'
import { nodeName } from '../../data/nodeNames'
import { fmtMs, fmtN, fmtNum, fmtRate, fmtUsd } from '../../design/format'
import { InfoBadge, InfoFacts, InfoFooter } from '../../ui/InfoCard'
import { colourSlots, seriesToken } from '../../ui/seriesColours'
import { VendorIcon } from '../../ui/VendorIcon'
import { SeriesView } from '../kinds/Series'
import { rowAction } from '../kinds/model'
import { States } from '../kinds/States'
import type { PanelProps } from '../types'
import { V2HoverCard } from '../v2/V2Visuals'
import { Choice } from './aControls'
import { cacheOptions } from './cacheOptions'
import { bucketAxis } from './aFields'
import s from './Overview.module.css'

type ModelRow = Pick<BoardByModel[number], 'tokens' | 'cost_usd' | 'input' | 'output' | 'cache_read' | 'cache_write' | 'cached_share'> & {
  key: string | null
  p95_ms?: number | null; requests?: number; errors?: number; error_share?: number | null; other?: number
}
const views = [['efficiency', 'Efficiency'], ['trend', 'Cache trend']] as const
const groups = [['model', 'Models'], ['node', 'Nodes']] as const
const scales = [['auto', 'Auto'], ['full', '0–100%']] as const
const reported = (n: number | undefined | null, format = fmtNum) => n == null ? 'Not reported' : format(n)

/** Never sum percentiles or average cache-hit rates across models. A pre-folded server row is
 * already in usage_by; by_model supplies its named rows' latency, not another set of tokens. */
export function rankedModels(usage: BoardUsageBy['model'] | undefined, models: BoardByModel | undefined): ModelRow[] {
  const speed = new Map(models?.map(m => [m.model, m.p95_ms]))
  const byTokens = (models ?? []).map(m => ({ ...m, key: m.model, requests: m.msgs }))
  const rows: ModelRow[] = usage?.length ? usage.map(m => ({ ...m, p95_ms: m.key == null ? null : speed.get(m.key) })) :
    byTokens
  const named = new Map(rows.filter(r => r.key !== null).map(r => [r.key, r]))
  // usage_by folds the least expensive models, not the smallest by tokens. A cheap model can
  // be in that folded row yet still belong in the top six by volume reported by by_model.
  if (rows.some(r => r.key === null)) for (const r of byTokens) if (!named.has(r.key)) named.set(r.key, r)
  const leaders = [...named.values()].sort((a, b) => b.tokens - a.tokens || a.key!.localeCompare(b.key!)).slice(0, 6)
  const other = rows.reduce((n, r) => n + (r.key === null ? r.other ?? 1 : 1), 0) - leaders.length
  if (other <= 0) return leaders
  const rest = rows.filter(r => !leaders.includes(r))
  const unfolded = leaders.filter(r => !rows.includes(r))
  const remaining = (field: 'tokens' | 'cost_usd' | 'input' | 'output' | 'cache_read' | 'cache_write' | 'requests' | 'errors') =>
    [...rest, ...unfolded].some(r => r[field] == null) ? null :
      rest.reduce((n, r) => n + r[field]!, 0) - unfolded.reduce((n, r) => n + r[field]!, 0)
  const input = remaining('input'), read = remaining('cache_read'), write = remaining('cache_write'), requests = remaining('requests'), errors = remaining('errors')
  // An unreported cache-write count is not evidence that no tokens were written.
  const denominator = input != null && read != null && write != null ? input + read + write : null
  return [...leaders, { key: null, other, tokens: remaining('tokens')!, input, output: remaining('output'), cache_read: read, cache_write: write,
    cached_share: rest.length === 1 && !unfolded.length ? rest[0].cached_share : denominator && read != null ? read / denominator : null,
    cost_usd: remaining('cost_usd'), requests: requests ?? undefined, errors: errors ?? undefined,
    error_share: requests && errors != null ? errors / requests : null }]
}

function CacheTrend(props: PanelProps) {
  const setup = cacheOptions(props)
  const [picked, setPicked] = createSignal<typeof scales[number][0]>()
  const mode = () => picked() ?? (setup.scale().floor > 0 ? 'auto' : 'full')
  const floor = () => mode() === 'auto' ? setup.scale().floor : 0
  const clipped = () => setup.scale().other * 100 < floor()
  return <div class={s.cacheTrend}>
    <SeriesView panel={props} {...setup} source={setup.read} axis={() => props.ctx.read(bucketAxis)}
      controls={<><div class={s.cacheControls}>{setup.controls}
        <Choice label="Cache trend scale" items={scales} value={mode} change={setPicked} /></div>
        <Show when={clipped()}><small class={s.note}>▼ Other reaches {fmtRate(setup.scale().other)}, below the {floor()}% scale.</small></Show></>}
      label="Cache trend" description={`Cache hit · ${floor()}–100%. Dots are measured buckets; lines connect observations.`}
      compact time select namedControls sampledLine yRange={[floor(), 100]} />
  </div>
}

export default function ModelEfficiency(props: PanelProps) {
  const [view, setView] = createSignal<typeof views[number][0]>('efficiency')
  const [picked, setGroup] = createSignal<typeof groups[number][0]>('model')
  const nodes = createMemo(() => {
    const usage = props.ctx.board('usage_by') as (BoardUsageBy & { node?: ModelRow[] }) | undefined
    return [...(usage?.node ?? [])].sort((a, b) => Number(a.key === null) - Number(b.key === null) || b.tokens - a.tokens)
  })
  const group = () => nodes().length ? picked() : 'model'
  const byNode = () => group() === 'node'
  const rows = createMemo(() => byNode() ? nodes() : rankedModels(props.ctx.board('usage_by')?.model, props.ctx.board('by_model')))
  const total = createMemo(() => rows().reduce((n, r) => n + r.tokens, 0))
  const maxTokens = createMemo(() => Math.max(1, ...rows().map(r => r.tokens)))
  const colors = createMemo(() => colourSlots(group(), rows().map(r => r.key)))
  const result = () => {
    const reads = [props.ctx.read({ field: 'usage_by' }), props.ctx.read({ field: 'by_model' })]
    if (rows().length) return reads.find(r => r.state === 'stale') ?? { state: 'ready' as const }
    return reads.find(r => r.state === 'loading' || r.state === 'error') ?? { state: 'empty' as const }
  }
  return <>
    <div class={s.cacheControls}>
      <Choice label="Model efficiency view" items={views} value={view} change={setView} />
      <Show when={view() === 'efficiency' && nodes().length}>
        <Choice label="Group efficiency by" items={groups} value={group} change={setGroup} />
      </Show>
    </div>
    <div class={s.efficiencyViews}><div class={s.efficiencyList} inert={view() !== 'efficiency'} aria-hidden={view() === 'trend' ? 'true' : undefined}>
      <States result={result} retry={props.ctx.refresh} empty="No model usage in this selection.">
        <div class={s.ranking}><div class={s.rankLabels}><span>Tokens · relative to largest</span><span>Cache hit</span>
          <span>{rows().some(row => row.p95_ms != null) ? 'p95 / cost' : 'List price'}</span></div>
          <For each={rows()} keyed={r => r.key ?? null}>{(row, i) => {
            const name = () => row().key === null ? `Other (${row().other})` : byNode() ? nodeName(row().key) || 'Node not reported' : row().key || 'Model not reported'
            const hit = () => row().cached_share
            const act = () => !byNode() && row().key ? rowAction(props.def, props.ctx, { model: row().key }) : undefined
            const part = () => total() > 0 ? row().tokens / total() : 0
            return <V2HoverCard title={name()} label={`${name()} · ${fmtN(row().tokens)} tokens`}
              class={`${s.rankRow} ${!byNode() && row().key && props.ctx.filters().model === row().key ? s.selected : ''}`}
              onClick={act()?.run} detail={<><InfoFacts rows={[
                { label: 'Tokens', value: fmtNum(row().tokens) }, { label: 'Share of tokens', value: fmtRate(part()) },
                { label: 'Input', value: reported(row().input) }, { label: 'Cache read', value: reported(row().cache_read) },
                { label: 'Cache write', value: reported(row().cache_write) }, { label: 'Output', value: reported(row().output) },
                { label: 'Requests', value: reported(row().requests) }, { label: 'List price', value: reported(row().cost_usd, fmtUsd) },
                { label: 'p95 reply', value: reported(row().p95_ms, fmtMs) },
                { label: 'Request error rate', value: reported(row().error_share, fmtRate) },
              ]} /><InfoFooter>Board usage by {group()} · list prices are estimates.</InfoFooter></>}>
              <span class={s.rankName}><b><Show when={!byNode() && row().key}><VendorIcon model={row().key} /></Show>{name()}</b> <small>{fmtN(row().tokens)}</small>
                <span class={s.track}><i style={{ width: `${100 * row().tokens / maxTokens()}%`, '--bar-color': `var(${seriesToken(colors()[i()], i())})` }} /></span>
              </span>
              <Show when={hit() != null} fallback={<span class={s.note}>—</span>}><InfoBadge tone={hit()! >= .8 ? 'ok' : hit()! >= .5 ? 'warn' : 'bad'}>{fmtRate(hit())}</InfoBadge></Show>
              <span class={s.rowValue}><Show when={row().p95_ms != null}>{fmtMs(row().p95_ms)}<br /></Show>
                {row().cost_usd != null ? fmtUsd(row().cost_usd) : '—'}</span>
            </V2HoverCard>
          }}</For>
        </div>
      </States>
    </div><Show when={view() === 'trend'}><CacheTrend {...props} /></Show></div>
  </>
}
