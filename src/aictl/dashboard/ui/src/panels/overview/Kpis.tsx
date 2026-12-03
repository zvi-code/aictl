import { createMemo, For, Show, untrack } from 'solid-js'
import type { BoardKpis } from '../../data/contract.gen'
import { runtimeSummary } from '../../data/runtimeAgents'
import { fmtCredits, fmtMs, fmtN, fmtNum, fmtRate, fmtUsd } from '../../design/format'
import { InfoBadge, InfoFacts, InfoFooter, type BadgeTone } from '../../ui/InfoCard'
import { Spark, sparkPoints } from '../../ui/Spark'
import { Stat } from '../../ui/Stat'
import { PanelState } from '../../ui/PanelState'
import { errorParts } from '../../ui/errorParts'
import { V2HoverCard } from '../v2/V2Visuals'
import type { PanelProps } from '../types'
import { billedCost, copilotBilledText, costTitle } from './copilotCost'
import { monitoredReport } from './monitoredReport'
import s from './Overview.module.css'

type Value = number | undefined | null
type Tile = {
  label: string; key: keyof Omit<BoardKpis, 'spark'>; section: string; raw: () => Value; format: (n: number) => string
  chip: () => string | undefined; tone?: () => BadgeTone; trend: () => readonly Value[]; trendName?: string
  trendFormat?: (n: number) => string; detail: () => string; source?: () => string
}
const exact = (n: Value) => n == null ? 'Not reported' : n.toLocaleString('en-US', { maximumFractionDigits: 20 })
const count = (n: Value, label: string) => n == null ? undefined : `${fmtN(n)} ${label}`

export default function Kpis(props: PanelProps) {
  const data = createMemo(() => props.ctx.board('kpis'))
  const sparks = () => data()?.spark
  const credits = () => props.ctx.board('credits')
  const billed = () => billedCost(credits())
  const amount = () => billed() ?? data()?.cost_usd
  const report = monitoredReport(untrack(() => props.ctx))
  const history = createMemo(() => props.ctx.read({ field: 'kpis' }))
  const runtime = createMemo(() => {
    if (props.ctx.scope() !== 'local') return
    const index = props.ctx.client.store.topic('runtime.agent')
    return index && runtimeSummary([...index.values()], props.ctx.tools())
  })
  const monitored = () => props.ctx.scope() === 'local' ? runtime()?.sessions : report()?.count
  const running = () => runtime()?.running ?? data()?.running
  const errors = () => data()?.fail_rate
  const tiles: Tile[] = [
    { key: 'tokens', label: 'Tokens', section: 'usage', raw: () => data()?.tokens, format: fmtN,
      chip: () => data()?.cached_share == null ? undefined : `${fmtRate(data()!.cached_share)} cached`,
      tone: () => (data()?.cached_share ?? 0) >= .8 ? 'ok' : 'warn', trend: () => sparks()?.tokens ?? [],
      detail: () => 'Includes input, cache reads, cache writes and output. Cache share uses input tokens only.' },
    { key: 'cost_usd', label: 'Spend / credits', section: 'usage', raw: () => amount() ?? credits()?.amount,
      format: n => amount() == null ? `${fmtCredits(n)} credits` : fmtUsd(n), trendFormat: fmtUsd, trendName: 'List-price spend',
      chip: () => billed() != null ? ((billed()! - credits()!.usd!) >= .005 ? 'Billed + est.' : 'Billed') :
        amount() == null && credits()?.amount != null ? 'Billed' : 'List est.',
      trend: () => sparks()?.cost ?? [], detail: () => [
        costTitle(credits()), copilotBilledText(credits()), 'List price is an estimate, not a bill.',
        props.ctx.board('unpriced')?.tokens ? `List price excludes ${exact(props.ctx.board('unpriced')!.tokens)} unpriced tokens.` : '',
        props.ctx.board('saved_usd') != null ? `Estimated cache savings: ${fmtUsd(props.ctx.board('saved_usd'))} before extra cache-write costs.` : '',
      ].filter(Boolean).join(' '), source: () => 'Board usage and reported Copilot billing credits' },
    { key: 'tool_calls', label: 'Activity', section: 'tools', raw: () => data()?.tool_calls, format: fmtN,
      chip: () => count(data()?.messages, 'msgs'), trend: () => sparks()?.tool_calls ?? [],
      detail: () => `Recorded tool calls. The selection includes ${exact(data()?.messages)} messages.` },
    { key: 'p95_ms', label: 'Speed (p95)', section: 'tools', raw: () => data()?.p95_ms, format: fmtMs,
      chip: () => data()?.p50_ms == null ? undefined : `p50 ${fmtMs(data()?.p50_ms)}`, trend: () => sparks()?.p95 ?? [],
      detail: () => `Model reply time in milliseconds. Median: ${exact(data()?.p50_ms)} ms.` },
    { key: 'fail_rate', label: 'Reliability', section: 'tools', raw: errors, format: fmtRate,
      chip: () => [count(data()?.failures, 'fail'), count(data()?.loops, data()?.loops === 1 ? 'loop' : 'loops')].filter(Boolean).join(' · '),
      tone: () => errors() == null ? 'neutral' : errors()! >= .05 ? 'bad' : errors()! > 0 ? 'warn' : 'ok',
      trend: () => (sparks()?.failures ?? []).map((n, i) => {
        const calls = sparks()?.tool_calls?.[i]
        return n == null || !calls ? null : n / calls
      }), detail: () => `${exact(data()?.failures)} failed tool calls out of ${exact(data()?.tool_calls)}. Loops: ${exact(data()?.loops)}.` },
    { key: 'running', label: 'Live / active', section: 'agents', raw: monitored, format: n => `${fmtN(n)} live`,
      chip: () => count(running(), 'agents'), trend: () => sparks()?.running ?? [], trendName: 'Sessions active per history bucket',
      trendFormat: fmtNum, detail: () => `Monitored sessions are independent of the history range. Running agents: ${exact(running())}.`,
      source: () => props.ctx.scope() === 'local' ? 'Last received local runtime report' : 'Fresh node monitor reports' },
  ]
  return <div class={s.kpiFrame}><Show when={history().state === 'stale'}>
    <PanelState state="stale" inline message={history().message} updatedAt={history().updatedAt} />
  </Show><div class={s.kpis} aria-label="Overview metrics">
    <For each={tiles}>{tile => {
      const read = createMemo(() => props.ctx.read({ field: 'kpis', path: tile.key }))
      const value = () => tile.raw()
      const missing = () => read().state === 'loading' ? 'Reading…' : read().state === 'error' ? 'Could not be read' : '—'
      const format = tile.trendFormat ?? tile.format
      const trend = createMemo(tile.trend)
      const points = createMemo(() => sparkPoints(trend(), props.ctx.board('range'), format))
      const delta = () => {
        const first = trend()[0], last = trend().at(-1)
        if (trend().length < 2 || first == null || last == null) return 'Endpoints not reported'
        const change = last - first
        return `${format(first)} → ${format(last)} (${change < 0 ? '−' : '+'}${tile.key === 'fail_rate'
          ? `${fmtNum(Math.abs(change) * 100)} pp` : format(Math.abs(change))})`
      }
      return <div class={s.tile} data-metric={tile.key} data-tone={tile.tone?.()}>
        <V2HoverCard title={tile.label} class={s.tileTrigger} onClick={() => props.ctx.jump(tile.section)}
          detail={<><InfoFacts rows={[
            { label: 'Exact value', value: exact(value()) }, { label: 'Measure', value: tile.detail() },
            { label: tile.trendName ?? 'First → last bucket', value: delta() },
          ]} /><InfoFooter>Source: {tile.source?.() ?? `Board history · ${tile.key}`}.</InfoFooter></>}>
          <Stat label={tile.label} value={value() != null ? tile.format(value()!) : null} missing={missing()}
            unit={value() != null && tile.key === 'tool_calls' ? 'calls' : value() != null && tile.key === 'fail_rate' ? 'errors' : undefined}
            detail={<Show when={tile.chip()}>{chip => <InfoBadge tone={tile.tone?.()}>{chip()}</InfoBadge>}</Show>} />
          <Show when={trend().some(n => n != null)}><Spark values={trend()} points={points()} /></Show>
        </V2HoverCard>
        <Show when={read().state === 'error'}><small title={read().message}>{errorParts(read().message ?? '').summary}{' '}
          <button type="button" class={s.textButton} onClick={() => props.ctx.refresh()}>Retry</button></small></Show>
      </div>
    }}</For>
  </div></div>
}
