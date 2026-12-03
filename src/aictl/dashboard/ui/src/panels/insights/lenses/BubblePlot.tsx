import { createMemo, For, Show } from 'solid-js'
import { categoryColor, Choices, createPlotWidth, Dot, known, Mark, num, Rows, type Detail, type Measure } from './studio'
import s from './Studio.module.css'

export type Bubble = { name: string; group: string; x: Measure; y: Measure; calls: number; detail: () => Detail; run: () => void }
export type PlotScale = 'linear' | 'log'
export const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b), mid = Math.floor(sorted.length / 2)
  return !sorted.length ? 0 : sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}
export function ScaleChoice(p: { value: PlotScale; pick: (v: PlotScale) => void }) {
  return <div class={s.scaleChoice}><Choices label="Plot scale" options={['Log', 'Linear']} value={p.value === 'log' ? 'Log' : 'Linear'}
    pick={v => p.pick(v === 'Log' ? 'log' : 'linear')} /></div>
}
function axis(max: number, scale: PlotScale, divisions: number, format: (v: Measure) => string) {
  const project = (v: number) => scale === 'log' ? Math.log10(1 + Math.max(0, v)) : v
  if (!max) return { fraction: () => 0, ticks: [0] }
  const unit = 10 ** (Math.floor(Math.log10(max)) - 1)
  const end = Number((Math.ceil(max / unit) * unit).toPrecision(2))
  const extent = project(end), fraction = (v: number) => project(v) / extent
  const ticks = [0]
  for (let i = 1; i < divisions; i++) {
    const target = scale === 'log' ? 10 ** (i * extent / divisions) - 1 : i * end / divisions
    const tick = Number(target.toPrecision(1))
    if (fraction(tick) - fraction(ticks.at(-1)!) >= .55 / divisions && 1 - fraction(tick) >= .55 / divisions &&
      format(tick) !== format(ticks.at(-1)!) && format(tick) !== format(end)) ticks.push(tick)
  }
  if (format(end) !== format(0)) ticks.push(end)
  return { fraction, ticks }
}
export default function BubblePlot(p: { points: Bubble[]; xLabel: string; yLabel: string; xScale: PlotScale; yScale: PlotScale; guides?: boolean
  xFormat: (v: Measure) => string; yFormat: (v: Measure) => string }) {
  const plotted = createMemo(() => p.points.filter((r): r is Bubble & {x: number; y: number} => known(r.x) && known(r.y))
    .sort((a, b) => b.calls - a.calls))
  const categories = createMemo(() => [...new Set(p.points.map(r => r.group))].sort())
  const size = createPlotWidth()
  const xAxis = createMemo(() => axis(Math.max(0, ...plotted().map(r => r.x)), p.xScale, size.width() < 460 ? 3 : 5, p.xFormat))
  const yAxis = createMemo(() => axis(Math.max(0, ...plotted().map(r => r.y)), p.yScale, 5, p.yFormat))
  const maxCalls = createMemo(() => Math.max(1, ...plotted().map(r => r.calls)))
  const start = () => size.width() < 500 ? 49 : 82, end = () => size.width() - 40
  const x = (v: number) => start() + xAxis().fraction(v) * (end() - start())
  const y = (v: number) => 218 - yAxis().fraction(v) * 182
  return <><Show when={plotted().length} fallback={<p class={s.note}>No group reports both selected measures.</p>}>
    <figure class={s.figure} ref={size.observe}><div class={s.axisLabel}>{p.yLabel} ↑ · {p.yScale}</div>
      <svg viewBox={`0 0 ${size.width()} 255`} role="group" aria-label={`${p.xLabel} versus ${p.yLabel}`}>
        <For each={yAxis().ticks}>{v => <><line class={s.gridLine} x1={start()} x2={end()} y1={y(v)} y2={y(v)} />
          <text x={start() - 9} y={y(v) + 4} text-anchor="end">{p.yFormat(v)}</text></>}</For>
        <For each={xAxis().ticks}>{v => <><line class={s.gridLine} x1={x(v)} x2={x(v)} y1={36} y2={218} />
          <text x={x(v)} y={245} text-anchor="middle">{p.xFormat(v)}</text></>}</For>
        <Show when={p.guides}><line class={s.guide} x1={x(median(plotted().map(r => r.x)))} x2={x(median(plotted().map(r => r.x)))} y1={36} y2={218} />
          <line class={s.guide} x1={start()} x2={end()} y1={y(median(plotted().map(r => r.y)))} y2={y(median(plotted().map(r => r.y)))} /></Show>
        <For each={plotted()}>{r => <Dot x={x(r.x)} y={y(r.y)} r={Math.max(4, 17 * Math.sqrt(r.calls / maxCalls()))}
          ink={categoryColor(r.group)} label={`${r.name} · ${p.xFormat(r.x)} · ${p.yFormat(r.y)}`} detail={r.detail} run={r.run} />}</For>
      </svg><figcaption>{p.xLabel} → · {p.xScale}</figcaption></figure></Show>
    <div class={s.key}><For each={categories()}>{g => <span><i style={{ background: categoryColor(g) }} />{g}</span>}</For></div>
    <small class={s.note}>{num(plotted().length)} / {num(p.points.length)} groups report both axes. Bubble area scales with calls (minimum marker size).
      {p.xScale === 'log' || p.yScale === 'log' ? ' Log axes use log₁₀(1 + value) so zero stays visible.' : ''}
      {p.guides ? ' Dashed guides mark the median group on each axis.' : ''}</small>
    <details class={s.disclosure}><summary>Inspect all {p.points.length} groups, including missing measurements</summary>
      <Rows rows={p.points}>{r => <Mark label={r.name} detail={r.detail} run={r.run}><b>{r.name}</b>
        <span>{p.xFormat(r.x)} · {p.yFormat(r.y)} · {num(r.calls)} calls</span></Mark>}</Rows></details></>
}
