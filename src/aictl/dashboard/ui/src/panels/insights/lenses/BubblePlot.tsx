import { createMemo, For, Show } from 'solid-js'
import { categoryColor, Choices, createPlotWidth, Dot, known, Mark, num, Rows, type Detail, type Measure } from './studio'
import s from './Studio.module.css'

export type Bubble = {
  name: string; shortLabel?: string; group: string; x: Measure; y: Measure; calls: number; detail: () => Detail; run: () => void
}
export type PlotScale = 'linear' | 'log'
export type PlotCorners = { topLeft?: string; topRight?: string; bottomLeft?: string; bottomRight?: string }
export const median = (values: number[]) => {
  const sorted = [...values].sort((a, b) => a - b), mid = Math.floor(sorted.length / 2)
  return !sorted.length ? 0 : sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}
export function ScaleChoice(p: { value: PlotScale; pick: (v: PlotScale) => void }) {
  return <div class={s.scaleChoice}><span class={s.controlTag}>Scale</span><Choices label="Plot scale" options={['Log', 'Linear']} value={p.value === 'log' ? 'Log' : 'Linear'}
    pick={v => p.pick(v === 'Log' ? 'log' : 'linear')} /></div>
}
function axis(minVal: number, max: number, scale: PlotScale, divisions: number, format: (v: Measure) => string, useFloor = false) {
  const rawProject = (v: number) => scale === 'log' ? Math.log10(1 + Math.max(0, v)) : v
  if (!max) return { fraction: () => 0, ticks: [0], floor: 0 }
  const floor = scale === 'log' && useFloor && minVal >= 16 ? 10 ** Math.floor(Math.log10(minVal)) : 0
  const unit = 10 ** (Math.floor(Math.log10(max)) - 1)
  const end = Number((Math.ceil(max / unit) * unit).toPrecision(2))
  const lo = rawProject(floor), hi = rawProject(end), span = Math.max(1e-9, hi - lo)
  const fraction = (v: number) => Math.max(0, Math.min(1, (rawProject(Math.max(floor, v)) - lo) / span))
  const ticks = [floor]
  for (let i = 1; i < divisions; i++) {
    const target = scale === 'log' ? 10 ** (lo + i * span / divisions) - 1 : floor + i * (end - floor) / divisions
    const tick = Number(target.toPrecision(1))
    if (fraction(tick) - fraction(ticks.at(-1)!) >= .55 / divisions && 1 - fraction(tick) >= .55 / divisions &&
      format(tick) !== format(ticks.at(-1)!) && format(tick) !== format(end)) ticks.push(tick)
  }
  if (format(end) !== format(floor)) ticks.push(end)
  return { fraction, ticks, floor }
}
type Plotted = Bubble & { x: number; y: number }
type LabelPlacement = { text: string; x: number; y: number; anchor: 'start' | 'middle' | 'end' }

function pickAnnotations(
  points: Plotted[],
  xOf: (v: number) => number,
  yOf: (v: number) => number,
  rOf: (calls: number) => number,
  xStart: number,
  xEnd: number,
  yTop: number,
  yBottom: number,
  corners?: PlotCorners,
): LabelPlacement[] {
  if (points.length < 2) return []
  const maxLabels = xEnd - xStart >= 900 ? 10 : xEnd - xStart >= 640 ? 7 : 5
  const picked: Plotted[] = []
  const seen = new Set<string>()
  const add = (r?: Plotted) => {
    if (!r || seen.has(r.name) || picked.length >= maxLabels) return
    seen.add(r.name)
    picked.push(r)
  }
  const byCalls = [...points].sort((a, b) => b.calls - a.calls)
  const byY = [...points].sort((a, b) => b.y - a.y || b.calls - a.calls)
  const byX = [...points].sort((a, b) => b.x - a.x || b.calls - a.calls)
  for (const r of byCalls.slice(0, 4)) add(r)
  for (const r of byY.slice(0, 3)) if (r.y > 0) add(r)
  for (const r of byX.slice(0, 3)) add(r)

  const placed: Array<{ x1: number; y1: number; x2: number; y2: number }> = []
  // Reserve corner-cue label boxes so direct bubble labels never collide with them.
  if (corners?.topLeft) placed.push({ x1: xStart, y1: yTop, x2: xStart + corners.topLeft.length * 6.2 + 12, y2: yTop + 18 })
  if (corners?.topRight) placed.push({ x1: xEnd - corners.topRight.length * 6.2 - 12, y1: yTop, x2: xEnd, y2: yTop + 18 })
  if (corners?.bottomLeft) placed.push({ x1: xStart, y1: yBottom - 20, x2: xStart + corners.bottomLeft.length * 6.2 + 12, y2: yBottom })
  if (corners?.bottomRight) placed.push({ x1: xEnd - corners.bottomRight.length * 6.2 - 12, y1: yBottom - 20, x2: xEnd, y2: yBottom })

  const out: LabelPlacement[] = []
  for (const r of picked) {
    const raw = (r.shortLabel || r.name.split(' · ')[0]).trim()
    const text = raw.length > 22 ? `${raw.slice(0, 21)}…` : raw
    const cx = xOf(r.x), cy = yOf(r.y), rad = rOf(r.calls)
    const w = text.length * 6.2 + 8, h = 13
    const nearRight = cx + w * 0.55 > xEnd
    const nearLeft = cx - w * 0.55 < xStart
    const anchor: 'start' | 'middle' | 'end' = nearRight ? 'end' : nearLeft ? 'start' : 'middle'
    const lx = anchor === 'end' ? Math.min(xEnd, cx - rad - 3) : anchor === 'start' ? Math.max(xStart, cx + rad + 3) : cx
    const x1 = anchor === 'end' ? lx - w : anchor === 'start' ? lx : lx - w / 2
    const candidates = [cy - rad - 5, cy + rad + 12].filter(ly => ly - h >= yTop && ly <= yBottom)
    const chosen = candidates.find(ly => {
      const box = { x1, y1: ly - h, x2: x1 + w, y2: ly + 2 }
      return !placed.some(b => !(box.x2 < b.x1 || box.x1 > b.x2 || box.y2 < b.y1 || box.y1 > b.y2))
    })
    if (chosen == null) continue
    placed.push({ x1, y1: chosen - h, x2: x1 + w, y2: chosen + 2 })
    out.push({ text, x: lx, y: chosen, anchor })
  }
  return out
}

export default function BubblePlot(p: {
  points: Bubble[]; xLabel: string; yLabel: string; xScale: PlotScale; yScale: PlotScale; guides?: boolean
  xFormat: (v: Measure) => string; yFormat: (v: Measure) => string
  groupOrder?: readonly string[]; colorOf?: (group: string) => string; xMinFloor?: boolean
  corners?: PlotCorners; muteZeroY?: boolean; annotate?: boolean
}) {
  const plotted = createMemo(() => p.points.filter((r): r is Plotted => known(r.x) && known(r.y))
    .sort((a, b) => b.calls - a.calls))
  const categories = createMemo(() => {
    const unique = [...new Set(p.points.map(r => r.group))]
    const order = p.groupOrder
    if (!order?.length) return unique.sort()
    const rank = (g: string) => { const idx = order.indexOf(g); return idx === -1 ? order.length : idx }
    return unique.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))
  })
  const inkOf = (group: string) => (p.colorOf ?? categoryColor)(group)
  const size = createPlotWidth()
  const xMin = createMemo(() => plotted().length ? Math.min(...plotted().map(r => r.x)) : 0)
  const xDivisions = () => size.width() < 460 ? 3 : size.width() >= 960 ? 7 : 5
  const xAxis = createMemo(() => axis(xMin(), Math.max(0, ...plotted().map(r => r.x)), p.xScale, xDivisions(), p.xFormat, !!p.xMinFloor))
  const yAxis = createMemo(() => axis(0, Math.max(0, ...plotted().map(r => r.y)), p.yScale, 5, p.yFormat))
  const maxCalls = createMemo(() => Math.max(1, ...plotted().map(r => r.calls)))
  const start = () => size.width() < 500 ? 48 : 66, end = () => size.width() - 22
  const yTop = 26, yBottom = 216
  const x = (v: number) => start() + xAxis().fraction(v) * (end() - start())
  const y = (v: number) => yBottom - yAxis().fraction(v) * (yBottom - yTop)
  const rOf = (calls: number) => Math.max(3.5, 16 * Math.sqrt(calls / maxCalls()))
  const labels = createMemo(() => p.annotate === false ? [] : pickAnnotations(plotted(), x, y, rOf, start(), end(), yTop, yBottom, p.corners))
  return <><Show when={plotted().length} fallback={<p class={s.note}>No group reports both selected measures.</p>}>
    <figure class={s.figure} ref={size.observe}><div class={s.axisLabel}>{p.yLabel} ↑ · {p.yScale}</div>
      <svg viewBox={`0 0 ${size.width()} 252`} role="group" aria-label={`${p.xLabel} versus ${p.yLabel}`}>
        <For each={yAxis().ticks}>{v => <><line class={s.gridLine} x1={start()} x2={end()} y1={y(v)} y2={y(v)} />
          <text x={start() - 8} y={y(v) + 4} text-anchor="end">{p.yFormat(v)}</text></>}</For>
        <For each={xAxis().ticks}>{v => <><line class={s.gridLine} x1={x(v)} x2={x(v)} y1={yTop} y2={yBottom} />
          <text x={x(v)} y={238} text-anchor="middle">{p.xFormat(v)}</text></>}</For>
        <Show when={p.guides}><line class={s.guide} x1={x(median(plotted().map(r => r.x)))} x2={x(median(plotted().map(r => r.x)))} y1={yTop} y2={yBottom} />
          <line class={s.guide} x1={start()} x2={end()} y1={y(median(plotted().map(r => r.y)))} y2={y(median(plotted().map(r => r.y)))} /></Show>
        <Show when={p.corners?.topLeft}><text class={s.quadrantLabel} x={start() + 6} y={yTop + 12} text-anchor="start">{p.corners!.topLeft}</text></Show>
        <Show when={p.corners?.topRight}><text class={s.quadrantLabel} x={end() - 6} y={yTop + 12} text-anchor="end">{p.corners!.topRight}</text></Show>
        <Show when={p.corners?.bottomLeft}><text class={s.quadrantLabel} x={start() + 6} y={yBottom - 6} text-anchor="start">{p.corners!.bottomLeft}</text></Show>
        <Show when={p.corners?.bottomRight}><text class={s.quadrantLabel} x={end() - 6} y={yBottom - 6} text-anchor="end">{p.corners!.bottomRight}</text></Show>
        <For each={plotted()}>{r => <Dot x={x(r.x)} y={y(r.y)} r={rOf(r.calls)}
          ink={inkOf(r.group)} muted={!!p.muteZeroY && r.y === 0 && r.calls < maxCalls() * 0.15}
          label={`${r.name} · ${p.xFormat(r.x)} · ${p.yFormat(r.y)}`} detail={r.detail} run={r.run} />}</For>
        <For each={labels()}>{lbl => <text class={s.bubbleLabel} x={lbl.x} y={lbl.y} text-anchor={lbl.anchor}>{lbl.text}</text>}</For>
      </svg><figcaption>{p.xLabel} → · {p.xScale}</figcaption></figure></Show>
    <div class={s.key}><For each={categories()}>{g => <span><i style={{ background: inkOf(g) }} />{g}</span>}</For></div>
    <small class={s.note}>{num(plotted().length)} / {num(p.points.length)} groups report both axes · bubble area scales with call count.{p.guides ? ' Dashed lines mark median X and Y.' : ''}</small>
    <details class={s.disclosure}><summary>Inspect all {p.points.length} groups, including missing measurements</summary>
      <Rows rows={p.points}>{r => <Mark label={r.name} detail={r.detail} run={r.run}><b>{r.name}</b>
        <span>{p.xFormat(r.x)} · {p.yFormat(r.y)} · {num(r.calls)} calls</span></Mark>}</Rows></details></>
}
