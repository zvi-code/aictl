import { createMemo, For, Show, untrack } from 'solid-js'
import { Stat } from '../../ui/Stat'
import { Spark, sparkPoints } from '../../ui/Spark'
import { errorParts } from '../../ui/errorParts'
import type { BoardKpis, BoardRange } from '../../data/contract.gen'
import { fmtMs } from '../../design/format'
import type { PanelProps } from '../types'
import { presentation, scalar } from '../kinds/model'
import { States } from '../kinds/States'
import { monitoredReport } from './monitoredReport'
import { runtimeSummary } from '../../data/runtimeAgents'
import { runningDetail, unlinkedText } from './agentTree'
import { billedCost, copilotBilledText, costTitle } from './copilotCost'
import styles from '../kinds/kinds.module.css'

const metrics = [
  ['running', 'Agents running', 'agents', 'running'],
  ['messages', 'Messages', 'usage', 'messages'],
  ['tokens', 'Tokens', 'usage', 'tokens'],
  ['cached_share', 'Cached', 'usage', 'cached'],
  // The title follows what the figure is: costTitle.
  ['cost_usd', 'Cost', 'usage', 'cost'],
  ['tool_calls', 'Tool calls', 'tools', 'tool_calls'],
  ['failures', 'Failures', 'tools', 'failures'],
  ['p95_ms', 'p95 reply', 'tools', 'p95'],
  ['loops', 'Loops', 'tools', 'loops'],
] as const

/** What each tile counts, where the datapoint catalog has no words for it. */
const COUNTS: Record<string, string> = {
  running: 'Sessions and subagents with a running status in the selected range.',
  cached_share: 'Cache reads as a share of all input tokens (input, cache read and cache write).',
  cost_usd: 'List price of the recorded tokens, or what Copilot billed where it records credits.',
  failures: 'Tool calls that ended in an error.',
  p95_ms: 'The reply time that 95 of 100 model replies stay under.',
  loops: 'Agents that repeated the same call without progress.',
}

/** A tile's hover: its value, what it is (the datapoint catalog, else the board's own words) and how the range began
 *  and ended on its trend, the twelfth of the range at each end. */
export function tileTitle(label: string, value: string | null | undefined, description: string | undefined,
  points: readonly string[]) {
  return [`${label}: ${value ?? 'Not available from this source'}`, description,
    points.length > 1 ? `First twelfth of the range ${points[0]}` : '', points.length > 1 ? `Last twelfth ${points.at(-1)}` : '',
  ].filter(Boolean).join('\n')
}

export default function Kpis(props: PanelProps) {
  const ctx = untrack(() => props.ctx)
  const history = createMemo(() => ctx.read({ field: 'kpis' }))
  const data = () => history().value as BoardKpis | undefined
  const report = monitoredReport(ctx)
  const range = () => ctx.board('range') as BoardRange | undefined
  const runtime = createMemo(() => {
    if (ctx.scope() !== 'local') return
    const index = ctx.client.store.topic('runtime.agent')
    if (!index) return
    return runtimeSummary([...index.values()], ctx.tools())
  })
  const monitored = createMemo(() => {
    if (ctx.scope() !== 'local') return report()
    return runtime() ? { count: runtime()!.sessions, hosts: 1 } : undefined
  })
  const format = (key: string, value: unknown) => {
    const item = scalar(value)
    if (item == null) return null
    if (typeof item === 'number' && (key === 'p95_ms' || key === 'p50_ms')) return fmtMs(item)
    return presentation(ctx, { path: key, datapoint: `board.kpi.${key}` }).format(item)
  }
  return <>
    <Show when={history().state === 'loading' || history().state === 'error' || history().state === 'unavailable'}>
      <Stat label="Sessions live now" value={monitored()?.count} detail="Independent of the selected history range." />
    </Show>
    <States result={history} retry={ctx.refresh} reserveStaleSpace>
      <div class={styles.kpiFrame}><div class={`${styles.stats} ${styles.kpiStats}`}>
        <Stat label="Sessions live now" value={monitored()?.count}
          detail={ctx.scope() === 'local' ? [ctx.paused() ? 'Last received runtime data' : 'Live runtime, independent of filters',
            runtime()?.unlinked ? unlinkedText(runtime()!.unlinked) : ''].filter(Boolean).join(' · ') :
            monitored() ? `${monitored()!.hosts} reporting ${monitored()!.hosts === 1 ? 'node' : 'nodes'}` : 'No fresh monitor report'} />
        <For each={metrics}>{([key, label, section, spark]) => {
        // A node or fleet board reads its tiles from several sections: each tile shows its own figure as
        // soon as its section answers, and says so while it is read or when it could not be read.
        const tile = createMemo(() => ctx.read({ field: 'kpis', path: key }))
        const missing = () => tile().state === 'loading' ? 'Reading…' : tile().state === 'error' ? 'Could not be read' : undefined
        const detail = () => {
          if (tile().state === 'error') return <span title={tile().message}>{errorParts(tile().message ?? '').summary}{' '}
            <button type="button" class={styles.tileRetry} onClick={event => { event.preventDefault(); event.stopPropagation(); ctx.refresh() }}>Retry</button>
          </span>
          if (key === 'cost_usd' && copilotBilledText(ctx.board('credits'))) return copilotBilledText(ctx.board('credits'))
          if (key === 'running') return runningDetail(runtime(), data() as Parameters<typeof runningDetail>[1])
          if (key === 'failures') return format('fail_rate', data()?.fail_rate)
          if (key === 'p95_ms' && tile().state === 'loading') return null
          if (key === 'p95_ms') return `p50: ${format('p50_ms', data()?.p50_ms) ?? 'Not available from this source'}`
          if (key === 'cached_share') {
            const read = ctx.board('by_model')?.flatMap(row => row.cache_read == null ? [] : [row.cache_read])
            if (read?.length) return `${format('tokens', read.reduce((sum, n) => sum + n, 0))} read`
          }
          return null
        }
        const title = () => key === 'cost_usd' ? costTitle(ctx.board('credits')) : label
        const value = () => format(key, (key === 'running' ? runtime()?.running : undefined) ??
          (key === 'cost_usd' ? billedCost(ctx.board('credits')) : undefined) ?? data()?.[key])
        const trend = () => data()?.spark?.[spark] ?? []
        const points = createMemo(() => sparkPoints(trend(), range(), item => format(key, item) ?? ''))
        const describe = () => ctx.metadata(`board.kpi.${key}`)?.description ?? COUNTS[key]
        return <a href={`#sec-${section}`} onClick={event => { event.preventDefault(); ctx.jump(section) }}
          title={tileTitle(title(), value(), describe(), points())}>
          <Stat label={title()} value={value()} missing={missing()}
            detail={<div class={styles.kpiDetail}>
              <span>{detail()}</span><Spark class={styles.spark} values={trend()} points={points()} />
            </div>} />
        </a>
      }}</For></div></div>
    </States>
  </>
}
