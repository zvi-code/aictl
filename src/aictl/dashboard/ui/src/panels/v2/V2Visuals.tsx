import { createContext, createEffect, createMemo, createSignal, createUniqueId, For, Match, onCleanup, Show, Switch, useContext } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { ago, fmtBytes, fmtMs, fmtN, fmtNum, fmtPct, stampSec } from '../../design/format'
import { fmtCredits, parseDrawerSessionIdentity, parseDynamic, type V2LineageRow, type V2ThinkingTraceRow } from '../../data/v2'
import { CodeView } from '../../ui/CodeView'
import { Icon, type Glyph } from '../../ui/Icon'
import { InfoBadge, InfoCardHead, InfoFacts, InfoMetricGrid, type CardTone } from '../../ui/InfoCard'
import { seriesToken } from '../../ui/seriesColours'
import s from './v2Panels.module.css'

export { fmtN as formatCompact, fmtBytes as formatBytes, fmtCredits as formatCredits, ago as formatAgo }

type Measure = number | null | undefined
const finite = (n: Measure): n is number => n != null && Number.isFinite(n)
const clamp = (n: number, min: number, max: number) => Math.min(max, Math.max(min, n))

export const formatMs = (ms: Measure) => finite(ms) && ms >= 1000 && ms < 10000
  ? `${Number((ms / 1000).toFixed(2))} s` : fmtMs(ms)

export function formatElapsedAxis(seconds: number): string {
  if (!Number.isFinite(seconds)) return '—'
  const s = Math.max(0, Math.round(seconds * 1000) / 1000)
  if (s < 60) return `${s}s`
  const minutes = Math.floor(s / 60), hours = Math.floor(minutes / 60)
  const pair = (a: number, unit: string, b: number, sub: string) => `${a}${unit}${b ? ` ${b}${sub}` : ''}`
  if (hours >= 24) return pair(Math.floor(hours / 24), 'd', hours % 24, 'h')
  if (hours) return pair(hours, 'h', minutes % 60, 'm')
  return pair(minutes, 'm', Math.floor(s % 60), 's')
}

export function V2HoverCard(props: {
  children: JSX.Element; detail: JSX.Element; title?: string; label?: string; class?: string
  style?: JSX.CSSProperties; onClick?: () => void; tabIndex?: number; tone?: CardTone; time?: string
}) {
  const id = createUniqueId()
  let anchor!: HTMLDivElement, tip!: HTMLDivElement
  let timer: ReturnType<typeof setTimeout> | undefined
  const [hover, setHover] = createSignal(false), [focus, setFocus] = createSignal(false)
  const [dismissed, dismiss] = createSignal(false)
  const open = () => !dismissed() && (hover() || focus())
  const enter = () => { clearTimeout(timer); dismiss(false); setHover(true) }
  const leave = () => { clearTimeout(timer); timer = setTimeout(() => setHover(false), 140) }
  onCleanup(() => clearTimeout(timer))

  createEffect(open, visible => {
    if (!visible) return
    tip.showPopover({ source: anchor })
    const place = () => {
      const gap = 8, a = anchor.getBoundingClientRect(), b = tip.getBoundingClientRect()
      const below = window.innerHeight - a.bottom, above = a.top
      const top = below >= b.height + 2 * gap || below >= above ? a.bottom + gap : a.top - b.height - gap
      tip.style.top = `${clamp(top, gap, Math.max(gap, window.innerHeight - b.height - gap))}px`
      tip.style.left = `${clamp(a.left, gap, Math.max(gap, window.innerWidth - b.width - gap))}px`
    }
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.stopPropagation(); dismiss(true) }
    }
    place()
    let frame = 0
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(place)
    })
    observer.observe(tip)
    observer.observe(anchor)
    window.addEventListener('resize', place)
    document.addEventListener('scroll', place, true)
    document.addEventListener('keydown', escape, true)
    return () => {
      observer.disconnect()
      if (frame) cancelAnimationFrame(frame)
      window.removeEventListener('resize', place)
      document.removeEventListener('scroll', place, true)
      document.removeEventListener('keydown', escape, true)
      tip.hidePopover()
    }
  })

  return <>
    <div ref={anchor} class={`${s.v2HoverWrap} ${props.class ?? ''}`} style={props.style}
      role={props.onClick ? 'button' : 'group'} tabindex={props.tabIndex ?? 0} aria-label={props.label ?? props.title} aria-describedby={id}
      onPointerEnter={enter} onPointerLeave={leave} onPointerCancel={leave}
      onFocusIn={() => { dismiss(false); setFocus(true) }} onFocusOut={() => setFocus(false)}
      onClick={() => { dismiss(false); props.onClick?.() }}
      onKeyDown={event => {
        if (props.onClick && (event.key === 'Enter' || event.key === ' ')) {
          event.preventDefault(); props.onClick()
        }
      }}>{props.children}</div>
    <div ref={tip} id={id} role="tooltip" popover="manual" class={s.v2HoverCard} data-tone={props.tone ?? 'neutral'}
      onPointerEnter={enter} onPointerLeave={leave}>
      <Show when={open()}><Show when={props.title}><InfoCardHead title={props.title} time={props.time} /></Show>{props.detail}</Show>
    </div>
  </>
}

const states = {
  loading: ['clock', 'Loading telemetry…'], empty: ['bars', 'No observations in this selection.'],
  offline: ['save', 'Not saved in this offline copy.'], error: ['warn', 'Could not read telemetry.'],
} as const
export function V2StateBanner(props: { state: keyof typeof states; message?: string; onRetry?: () => void }) {
  return <div class={s.v2StateBox} data-state={props.state} role={props.state === 'error' ? 'alert' : 'status'}>
    <Icon glyph={states[props.state][0]} />
    <div><strong>{states[props.state][1]}</strong><Show when={props.message}><p>{props.message}</p></Show>
      <Show when={props.state === 'loading'}><span class={s.v2Skeleton} aria-hidden="true" /></Show>
    </div>
    <Show when={props.onRetry}><button type="button" class={s.v2Button} onClick={() => props.onRetry?.()}>Retry</button></Show>
  </div>
}

export interface V2Segment {
  id: string; label: string; value: number; color: string; detail?: JSX.Element; badge?: string; onClick?: () => void
}
export function V2SegmentedBar(props: { segments: readonly V2Segment[]; total?: number; height?: number; showLegend?: boolean }) {
  const size = (v: number) => finite(v) ? Math.max(0, v) : 0
  const total = createMemo(() => Math.max(size(props.total ?? 0), props.segments.reduce((sum, seg) => sum + size(seg.value), 0)))
  const percent = (seg: V2Segment) => total() > 0 ? 100 * size(seg.value) / total() : null
  const info = (seg: V2Segment) => <>
    <InfoMetricGrid items={[{ label: 'Value', value: fmtNum(seg.value) }, { label: 'Share', value: fmtPct(percent(seg)) }]} />
    <Show when={seg.badge}><InfoBadge>{seg.badge}</InfoBadge></Show>
    <Show when={seg.detail}><div>{seg.detail}</div></Show>
  </>
  return <div class={s.v2SegBar}>
    <div class={s.v2SegTrack} role="group" aria-label="Proportional breakdown" style={{ height: `${props.height ?? 14}px` }}>
      <For each={props.segments}>{(seg, i) =>
        <Show when={size(seg.value) > 0}>
          <V2HoverCard title={seg.label} label={`${seg.label}: ${fmtNum(seg.value)}, ${fmtPct(percent(seg))}`}
            detail={info(seg)} onClick={seg.onClick} class={s.v2SegPiece}
            style={{ width: `${percent(seg) ?? 0}%`, '--segment': seg.color || `var(${seriesToken(undefined, i())})` }}>
            <span class={s.v2SrOnly}>{seg.label}</span>
          </V2HoverCard>
        </Show>
      }</For>
    </div>
    <Show when={props.showLegend !== false}><div class={s.pills}>
      <For each={props.segments}>{(seg, i) => <V2HoverCard class={s.v2LegendPill} title={seg.label} detail={info(seg)} onClick={seg.onClick}>
        <i aria-hidden="true" style={{ background: seg.color || `var(${seriesToken(undefined, i())})` }} />
        {seg.label} <b class={s.v2Mono}>{fmtN(seg.value)}</b>
      </V2HoverCard>}</For>
    </div></Show>
  </div>
}

export function V2Sparkline(props: {
  values: readonly (number | null)[]; color?: string; width?: number; height?: number
  anomalyFlags?: readonly number[]; labels?: readonly string[]; label?: string; connectSamples?: boolean
}) {
  const fill = createUniqueId()
  const w = () => Math.max(12, props.width ?? 156), h = () => Math.max(12, props.height ?? 40)
  const n = () => props.values.length
  const x = (i: number) => n() <= 1 ? w() / 2 : 4 + i * (w() - 8) / (n() - 1)
  const trend = createMemo(() => {
    let low = 0, high = 0, peak = -1, populated = 0
    props.values.forEach((v, i) => {
      if (!finite(v)) return
      populated++
      low = Math.min(low, v); high = Math.max(high, v)
      if (peak < 0 || v > props.values[peak]!) peak = i
    })
    const y = (v: number) => h() - 4 - (v - low) / (high - low || 1) * (h() - 8)
    let line = '', area = '', run = '', first = 0, last = 0
    const markers: number[] = [], points: string[] = []
    const finish = () => {
      if (run) { line += run; area += `${run}L${last},${y(0)}L${first},${y(0)}Z`; run = '' }
    }
    props.values.forEach((v, i) => {
      if (!finite(v)) { if (!props.connectSamples) finish(); return }
      last = x(i)
      if (!run) first = last
      const point = `${last.toFixed(2)},${y(v).toFixed(2)}`
      run += `${run ? 'L' : 'M'}${point}`
      if (props.connectSamples) points.push(point)
      if (populated <= 10 || i === peak || props.anomalyFlags?.[i] || (!finite(props.values[i - 1]) && !finite(props.values[i + 1]))) markers.push(i)
    })
    finish()
    return { line, area, points: points.join(' '), y, markers }
  })
  const [active, setActive] = createSignal<number | null>(null)
  const index = () => clamp(active() ?? 0, 0, Math.max(0, n() - 1))
  const value = () => props.values[index()]
  const readout = () => `${props.labels?.[index()] ?? `Bin ${index() + 1}`} · ${fmtNum(value())}${props.anomalyFlags?.[index()] ? ' · anomaly' : ''}`
  const pick = (event: PointerEvent) => {
    const rect = (event.currentTarget as SVGSVGElement).getBoundingClientRect()
    const px = (event.clientX - rect.left) * w() / (rect.width || 1)
    setActive(clamp(Math.round((px - 4) * (n() - 1) / (w() - 8)), 0, Math.max(0, n() - 1)))
  }
  return <div class={s.v2Spark} style={{ color: props.color ?? 'var(--color-series-1)', width: `${w()}px` }}>
    <Show when={trend().line} fallback={<span class={s.muted}>No samples</span>}>
      <svg viewBox={`0 0 ${w()} ${h()}`} role="slider" tabindex={0} aria-label={props.label ?? 'Trend, use arrow keys to inspect bins'}
        aria-valuemin={1} aria-valuemax={n()} aria-valuenow={index() + 1} aria-valuetext={readout()}
        onFocus={() => setActive(index())} onBlur={() => setActive(null)}
        onPointerMove={pick} onPointerDown={pick} onPointerLeave={e => { if (document.activeElement !== e.currentTarget) setActive(null) }}
        onKeyDown={e => {
          const next = { ArrowLeft: index() - 1, ArrowRight: index() + 1, Home: 0, End: n() - 1 }[e.key]
          if (next != null) { e.preventDefault(); setActive(clamp(next, 0, n() - 1)) }
        }}>
        <defs><linearGradient id={fill} x2="0" y2="1"><stop stop-color="currentColor" stop-opacity={props.connectSamples ? '.24' : '.38'} />
          <stop offset="1" stop-color="currentColor" stop-opacity=".04" /></linearGradient></defs>
        <path d={trend().area} fill={`url(#${fill})`} />
        <Show when={props.connectSamples} fallback={<path d={trend().line} fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />}>
          <polyline points={trend().points} fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" /></Show>
        <For each={trend().markers}>{i => <circle cx={x(i)} cy={trend().y(props.values[i]!)} r={props.anomalyFlags?.[i] ? 3.4 : props.connectSamples ? 1.8 : 2.8}
          fill={props.anomalyFlags?.[i] ? 'var(--color-danger)' : 'currentColor'} stroke="var(--color-surface)" stroke-width=".8" />}</For>
        <Show when={active() != null}>
          <line x1={x(index())} x2={x(index())} y1="1" y2={h() - 1} stroke="currentColor" stroke-dasharray="2 2" />
          <Show when={finite(value())}><circle cx={x(index())} cy={trend().y(value()!)} r="3" fill="var(--color-surface)" stroke="currentColor" /></Show>
        </Show>
      </svg>
      <Show when={active() != null}><output class={s.v2SparkReadout}>{readout()}</output></Show>
    </Show>
  </div>
}

export function V2LatencyTrack(props: {
  p50: Measure; p90: Measure; p95: Measure; p99?: Measure; maxScale: number; unit?: string
  sampleCount: Measure; /** Percentage of calls with this measurement, 0–100. */ coverage?: Measure
  label?: string; sublabel?: string; onClick?: () => void
}) {
  const pos = (v: Measure) => clamp(100 * (v ?? 0) / (props.maxScale > 0 ? props.maxScale : 1), 0, 100)
  const unit = () => props.unit ?? 'ms'
  const formatted = (v: Measure) => !finite(v) ? 'n/a' : `${fmtNum(v)} ${unit()}`
  const metrics = () => [['P50', props.p50], ['P90', props.p90], ['P95', props.p95], ['P99', props.p99]] as const
  return <V2HoverCard title={props.label ?? 'Latency distribution'} class={s.v2LatencyRow} onClick={props.onClick}
    detail={<dl class={s.v2Facts}><For each={metrics()}>{([label, v]) => <><dt>{label}</dt><dd>{formatted(v)}</dd></>}</For>
      <dt>Samples</dt><dd>{fmtNum(props.sampleCount)}</dd>
      <dt>Coverage</dt><dd>{fmtPct(props.coverage)}</dd>
      <dt>Scale</dt><dd>0 – {formatted(props.maxScale)}</dd></dl>}>
    <div><strong>{props.label ?? 'Latency'}</strong><Show when={props.sublabel}><small>{props.sublabel}</small></Show></div>
    <div class={s.v2LatencyTrack} aria-hidden="true">
      <Show when={finite(props.p50)}><i class={s.v2LatencyP50} style={{ width: `${pos(props.p50)}%` }} /></Show>
      <Show when={finite(props.p50) && finite(props.p95)}><i class={s.v2LatencyRange} style={{ left: `${pos(props.p50)}%`,
        width: `${Math.max(0, pos(props.p95) - pos(props.p50))}%` }} /></Show>
      <Show when={finite(props.p95) && finite(props.p99)}><i class={s.v2LatencyTail} style={{ left: `${pos(props.p95)}%`,
        width: `${Math.max(0, pos(props.p99) - pos(props.p95))}%` }} /></Show>
      <For each={[[props.p90, s.v2LatencyP90], [props.p95, s.v2LatencyP95], [props.p99, s.v2LatencyP99]] as const}>
        {([v, cls]) => <Show when={finite(v)}><i class={cls} style={{ left: `${pos(v)}%` }} /></Show>}
      </For>
    </div>
    <span class={s.v2Mono}>P95 {formatted(props.p95)}</span>
  </V2HoverCard>
}

type Position = { x: number; y: number }
type Vertex = Position & { row: V2LineageRow; layer: number }
type Fanout = Position & { count: number; noun: string; singular: string }
type Component = {
  key: string; summary?: V2LineageRow; vertices: V2LineageRow[]; edges: V2LineageRow[]
  machines: Set<string>; surfaces: Set<string>; credits: number | null
}
function components(rows: readonly V2LineageRow[]) {
  const grouped = new Map<string, Component>()
  for (const row of rows) {
    const key = String(row.cc ?? '')
    let c = grouped.get(key)
    if (!c) {
      c = { key, vertices: [], edges: [], machines: new Set(), surfaces: new Set(), credits: null }
      grouped.set(key, c)
    }
    if (row.row_type === 'edge') c.edges.push(row)
    else if (row.row_type === 'component') c.summary = row
    else {
      c.vertices.push(row)
      if (row.node_id) c.machines.add(row.node_id)
      if (row.surface) c.surfaces.add(row.surface)
      // Session totals already include work attributed to their agents.
      if (row.node_kind === 'session' && finite(row.credits)) c.credits = (c.credits ?? 0) + row.credits
    }
  }
  return [...grouped.values()].sort((a, b) => (b.summary?.edges ?? b.edges.length) - (a.summary?.edges ?? a.edges.length) ||
    (b.summary?.vertices ?? b.vertices.length) - (a.summary?.vertices ?? a.vertices.length) || a.key.localeCompare(b.key))
}

const CARD_W = 220, CARD_H = 98, COL = CARD_W + 80, SUB_COL = CARD_W + 36, LANE = CARD_H + 32, PAD = 32, PAD_X = 48
const MAX_COL_ROWS = 8, FANOUT_PREVIEW = 12
const pluralKind: Record<string, string> = { agent: 'agents', alias: 'aliases', session: 'sessions', workflow: 'workflows' }
const vertexName = (r: V2LineageRow) => r.title || r.alias_id || r.session_id || r.id
const significance = (a: Vertex, b: Vertex) => (b.row.credits ?? 0) - (a.row.credits ?? 0) ||
  (b.row.tokens ?? 0) - (a.row.tokens ?? 0) || vertexName(a.row).localeCompare(vertexName(b.row)) || a.row.id.localeCompare(b.row.id)
function layout(sets: readonly Component[], expanded: boolean, focused: (r: V2LineageRow) => boolean) {
  const nodes = new Map<string, Vertex>()
  for (const c of sets) for (const row of c.vertices) nodes.set(row.id, { row, x: 0, y: 0, layer: 0 })
  const ordered = [...nodes.values()].sort((a, b) => a.row.id.localeCompare(b.row.id))
  const out = new Map<Vertex, Vertex[]>(), parents = new Map<Vertex, Vertex[]>()
  const pending = new Map<Vertex, number>()
  const edges = sets.flatMap(c => c.edges).flatMap(row => {
    const from = nodes.get(row.src), to = nodes.get(row.dst)
    if (!from || !to) return []
    if (from !== to) {
      const children = out.get(from) ?? [], inputs = parents.get(to) ?? []
      children.push(to); inputs.push(from); out.set(from, children); parents.set(to, inputs)
      pending.set(to, inputs.length)
    }
    return [{ row, from, to }]
  })

  // The wire depth is undirected distance from a selected session, not a topological rank.
  const ready = ordered.filter(v => !pending.has(v)), done = new Set<Vertex>()
  const columns: Vertex[][] = []
  let head = 0, firstUndone = 0
  while (done.size < ordered.length) {
    // A resume/alias cycle can have no root. Cut a deterministic back edge for layout only.
    if (head === ready.length) {
      while (done.has(ordered[firstUndone])) firstUndone++
      ready.push(ordered[firstUndone])
    }
    const v = ready[head++]
    if (done.has(v)) continue
    done.add(v)
    ;(columns[v.layer] ??= []).push(v)
    for (const next of out.get(v) ?? []) {
      if (done.has(next)) continue
      next.layer = Math.max(next.layer, v.layer + 1)
      const left = pending.get(next)! - 1
      pending.set(next, left)
      if (!left) ready.push(next)
    }
  }
  const hidden = new Map<Vertex, Fanout>(), folds: Fanout[] = []
  let columnX = PAD
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
  for (const col of columns) {
    if (!col) continue
    const center = (v: Vertex) => {
      const placed = (parents.get(v) ?? []).filter(p => p.layer < v.layer)
      return placed.reduce((sum, p) => sum + p.y, 0) / (placed.length || 1)
    }
    const more = new Map<Vertex, Fanout>()
    if (col.length > MAX_COL_ROWS) {
      col.sort(significance)
      if (!expanded && col.length > FANOUT_PREVIEW) {
        const counts = new Map<Vertex, number>()
        for (const v of col) {
          // Use the nearest parent at this depth. Alias leaves point *to* their session.
          const neighbors = parents.get(v) ?? (v.row.node_kind === 'alias' ? out.get(v) : undefined)
          if (!neighbors?.length) continue
          const owner = neighbors.reduce((a, b) => a.layer >= b.layer ? a : b)
          const count = (counts.get(owner) ?? 0) + 1
          counts.set(owner, count)
          if (count <= FANOUT_PREVIEW || focused(v.row)) continue
          const noun = pluralKind[v.row.node_kind] ?? 'vertices'
          const fold = more.get(owner) ?? { noun, singular: v.row.node_kind || 'vertex', count: 0, x: 0, y: 0 }
          if (fold.noun !== noun) fold.noun = 'vertices'
          fold.count++; more.set(owner, fold); hidden.set(v, fold)
        }
      }
    } else col.sort((a, b) => center(a) - center(b) || a.row.id.localeCompare(b.row.id))
    folds.push(...more.values())
    const slots: Position[] = [...col.filter(v => !hidden.has(v)), ...more.values()]
    const subCols = Math.ceil(slots.length / MAX_COL_ROWS), rows = Math.ceil(slots.length / subCols)
    slots.forEach((v, i) => {
      const sub = Math.floor(i / rows), subRows = Math.min(rows, slots.length - sub * rows)
      v.x = columnX + sub * SUB_COL
      v.y = (i % rows - (subRows - 1) / 2) * LANE
      minX = Math.min(minX, v.x); minY = Math.min(minY, v.y)
      maxX = Math.max(maxX, v.x + CARD_W); maxY = Math.max(maxY, v.y + CARD_H)
    })
    columnX += COL + (subCols - 1) * SUB_COL
  }
  function path(from: Position, to: Position, i: number) {
    const x = from.x + CARD_W, y = from.y + CARD_H / 2
    const end = to.x, bottom = to.y + CARD_H / 2
    const mid = (x + end) / 2
    // Long edges travel in a channel above the cards instead of disappearing behind a middle vertex.
    const rail = minY - PAD + 8 + (i % 5) * 4
    return end > x && end - from.x <= COL ? `M${x} ${y} C${mid} ${y} ${mid} ${bottom} ${end} ${bottom}`
      : `M${x} ${y} C${x + 22} ${y} ${x + 8} ${rail} ${x + 24} ${rail} H${end - 24} C${end - 8} ${rail} ${end - 22} ${bottom} ${end} ${bottom}`
  }
  const foldPaths = new Map<string, { d: string; kind: ReturnType<typeof relation> }>()
  const links = edges.flatMap(({ row, from, to }, i) => {
    if (!hidden.has(from) && !hidden.has(to)) return [{ row, d: path(from, to, i), from: from.row, to: to.row }]
    // Keep descendants connected when their individual parents share a summary pill.
    const a = hidden.get(from) ?? from, b = hidden.get(to) ?? to
    if (a !== b) {
      const d = path(a, b, 0), kind = relation(row.rel)
      foldPaths.set(`${kind}:${d}`, { d, kind })
    }
    return []
  })
  const bounds = ordered.length
    ? { x: minX - PAD_X, y: minY - PAD, width: maxX - minX + 2 * PAD_X, height: maxY - minY + 2 * PAD }
    : { x: 0, y: 0, width: 1, height: 1 }
  return { vertices: ordered.filter(v => !hidden.has(v)), links, folds, foldPaths: [...foldPaths.values()],
    vertexCount: ordered.length, edgeCount: edges.length, ...bounds }
}

const glyphFor: Record<string, Glyph> = { session: 'terminal', workflow: 'flow', alias: 'branch', agent: 'bot', boundary: 'external' }
function relation(rel: string) {
  if (/exact.*alias/.test(rel)) return 'exact'
  if (/alias|ahp_chat/.test(rel)) return 'alias'
  if (/workflow|parent_run/.test(rel)) return 'workflow'
  if (rel === 'parent_agent') return 'spawn'
  if (/resume|parent|merg/.test(rel)) return 'continuation'
  return /agent|spawn|owner/.test(rel) ? 'spawn' : 'other'
}
type EdgeKind = ReturnType<typeof relation>
const edgeChoices = { spawn: 'Spawn', continuation: 'Resume/Parent', alias: 'Alias', workflow: 'Workflow' } as const
const edgeCategory = (kind: EdgeKind) => kind === 'exact' ? 'alias' : kind

export function lineageSearch(vertices: V2LineageRow[], edges: V2LineageRow[], text: string) {
  const query = text.trim().toLowerCase()
  const hits = new Set<string>(), path = new Set<string>()
  if (!query) return { hits, path }
  for (const r of vertices) {
    if ([r.title, r.id, r.node_kind, r.model, r.node_id, r.session_id, r.tool, r.surface, r.alias_id]
      .some(value => value?.toLowerCase().includes(query))) hits.add(r.id)
  }
  const parents = new Map<string, string[]>()
  for (const e of edges) {
    const list = parents.get(e.dst)
    if (list) list.push(e.src); else parents.set(e.dst, [e.src])
  }
  const visit = [...hits]
  while (visit.length) {
    const id = visit.pop()!
    if (path.has(id)) continue
    path.add(id)
    for (const parent of parents.get(id) ?? []) if (!path.has(parent)) visit.push(parent)
  }
  return { hits, path }
}

type SpineMetric = 'credits' | 'tokens'
type ExecutionNode = { row: V2LineageRow; out: Arc[]; parents: ExecutionNode[]; group: number; score: number | null; next?: Arc; length: number }
type Arc = { row: V2LineageRow; to: ExecutionNode }
export function lineageSpine(vertices: V2LineageRow[], edges: V2LineageRow[], metric: SpineMetric) {
  const nodes = new Map<string, ExecutionNode>()
  for (const row of vertices) if (row.node_kind !== 'alias') nodes.set(row.id, { row, out: [], parents: [], group: -1, score: null, length: 1 })
  for (const row of edges) {
    const from = nodes.get(row.src), to = nodes.get(row.dst), kind = relation(row.rel)
    if (!from || !to || from === to || !['spawn', 'workflow', 'continuation'].includes(kind)) continue
    from.out.push({ row, to }); to.parents.push(from)
  }
  // Strongly connected components identify exactly the cyclic edges, without losing the branches after a cycle.
  const finished: ExecutionNode[] = [], seen = new Set<ExecutionNode>()
  for (const start of nodes.values()) {
    if (seen.has(start)) continue
    seen.add(start)
    const stack = [{ n: start, i: 0 }]
    while (stack.length) {
      const top = stack[stack.length - 1], child = top.n.out[top.i++]?.to
      if (!child) { finished.push(top.n); stack.pop() }
      else if (!seen.has(child)) { seen.add(child); stack.push({ n: child, i: 0 }) }
    }
  }
  const order: ExecutionNode[] = []
  for (const root of finished.reverse()) {
    if (root.group !== -1) continue
    const group = order.length, stack = [root]
    root.group = group
    while (stack.length) {
      const node = stack.pop()!
      order.push(node)
      for (const parent of node.parents) if (parent.group === -1) { parent.group = group; stack.push(parent) }
    }
  }
  let best: ExecutionNode | undefined
  for (const n of order.reverse()) {
    const own = n.row[metric], amount = finite(own) ? own : null
    const children = n.out.filter(e => e.to.group !== n.group)
    const detailed = (child: ExecutionNode) => (n.row.node_kind === 'session' || n.row.node_kind === 'workflow') &&
      child.row.node_kind !== 'session' && child.row.node_id === n.row.node_id && child.row.session_id === n.row.session_id
    const measuredDetail = children.some(e => detailed(e.to) && e.to.score != null)
    if (!children.length) n.score = amount
    for (const edge of children) {
      const child = edge.to
      // Session/workflow rollups and their included work are alternative levels of detail, not additive measures.
      const contribution = detailed(child) && measuredDetail ? null : amount
      const score = contribution == null && child.score == null ? null : (contribution ?? 0) + (child.score ?? 0)
      if (score == null) continue
      if (n.score == null || score > n.score || score === n.score && (child.length + 1 > n.length ||
        child.length + 1 === n.length && child.row.id < n.next!.to.row.id)) {
        n.score = score; n.next = edge; n.length = child.length + 1
      }
    }
    if (n.score != null && !n.parents.some(parent => parent.group !== n.group) &&
      (!best || n.score > best.score! || n.score === best.score && (n.length > best.length ||
        n.length === best.length && n.row.id < best.row.id))) best = n
  }
  const path = new Set<string>(), links = new Set<V2LineageRow>()
  for (let n = best; n; n = n.next?.to) { path.add(n.row.id); if (n.next) links.add(n.next.row) }
  return { path, links, score: best?.score ?? null }
}

type SessionNavigation = (sessionId: string, nodeId: string, tab: string) => void
export const DrawerLineageNavigation = createContext<SessionNavigation | null>(null)
type Inspection = { row: V2LineageRow; from?: V2LineageRow; to?: V2LineageRow }
export function V2LineageGraph(props: {
  rows: readonly V2LineageRow[]; mode: 'fleet' | 'session'; focusSessionId?: string; scopeLabel?: string
  onOpenSession: (sessionId: string, nodeId: string, tab?: string) => void; onFilterNode?: (nodeId: string) => void
}) {
  const drawerNavigation = useContext(DrawerLineageNavigation)
  const groups = createMemo(() => components(props.rows))
  const [picked, pick] = createSignal<string>()
  const active = createMemo(() => groups().find(g => g.key === picked()) ?? groups()[0])
  const focus = createMemo(() => parseDrawerSessionIdentity(props.focusSessionId ?? ''))
  const isFocus = (r: V2LineageRow) => r.node_kind === 'session' && r.session_id === focus().sessionId &&
    (!focus().nodeId || r.node_id === focus().nodeId)
  const selection = createMemo(() => {
    if (props.mode === 'fleet') return active() ? [active()!] : []
    const matching = focus().sessionId ? groups().filter(g => g.vertices.some(isFocus)) : []
    return matching.length ? matching : groups()
  })
  const [expanded, setExpanded] = createSignal<readonly Component[]>()
  const showAllNodes = () => expanded() === selection()
  const [query, setQuery] = createSignal(''), [metric, setMetric] = createSignal<SpineMetric | 'off'>('off')
  const [hiddenKinds, setHiddenKinds] = createSignal(new Set<EdgeKind>())
  const enabled = (kind: EdgeKind) => !hiddenKinds().has(edgeCategory(kind))
  const toggleKind = (kind: EdgeKind) => setHiddenKinds(prev => {
    const next = new Set(prev); if (!next.delete(kind)) next.add(kind); return next
  })
  const vertices = createMemo(() => selection().flatMap(c => c.vertices))
  const edges = createMemo(() => selection().flatMap(c => c.edges).filter(e => enabled(relation(e.rel))))
  const search = createMemo(() => lineageSearch(vertices(), edges(), query()))
  const spine = createMemo(() => {
    const m = metric()
    return m === 'off' ? undefined : lineageSpine(vertices(), edges(), m)
  })
  const graph = createMemo(() => layout(selection(), showAllNodes(), r =>
    isFocus(r) || search().path.has(r.id) || !!spine()?.path.has(r.id)))
  const anchor = createMemo(() => graph().vertices.find(v => search().hits.has(v.row.id)) ??
    graph().vertices.find(v => isFocus(v.row)) ??
    graph().vertices.filter(v => v.row.node_kind === 'session').sort(significance)[0] ?? graph().vertices[0])
  const relationLabels = { ...edgeChoices, exact: 'Exact alias', other: 'Other relation' }
  const relations = createMemo(() => [...new Set(edges().map(edge => relation(edge.rel)))])
  const arrow = createUniqueId()
  const [zoom, setZoom] = createSignal<number | null>(null)
  const [frame, setFrame] = createSignal({ w: 800, h: 400 })
  const fit = () => clamp(Math.min(frame().w / graph().width, frame().h / graph().height), props.mode === 'fleet' ? 0 : .55, 1.15)
  const scale = () => zoom() ?? fit()
  const magnify = (factor: number) => setZoom(clamp(scale() * factor, Math.min(.25, fit()), 3))
  const [inspection, inspect] = createSignal<Inspection | null>(null)
  const [pinned, pin] = createSignal(false)
  const [inspectorLeft, setInspectorLeft] = createSignal(false)
  const reset = () => { pin(false); inspect(null) }
  const preview = (item: Inspection, mark: SVGGraphicsElement) => {
    if (pinned()) return
    const at = mark.getBoundingClientRect(), view = canvas.getBoundingClientRect()
    setInspectorLeft((at.left + at.right) / 2 > view.left + view.width / 2)
    inspect(item)
  }
  const lock = (item: Inspection) => { inspect(item); pin(true) }
  const key = (e: KeyboardEvent, item: Inspection) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault(); lock(item)
      queueMicrotask(() => canvas.parentElement?.querySelector<HTMLButtonElement>('aside button')?.focus())
    }
  }
  const openSession = (row: V2LineageRow, tab: string) =>
    (drawerNavigation ?? props.onOpenSession)(row.session_id, row.node_id, tab)
  let canvas!: HTMLDivElement
  let drag: { id: number; x: number; y: number; left: number; top: number } | null = null
  const observe = (el: HTMLDivElement) => {
    canvas = el
    const size = () => { if (el.clientWidth && el.clientHeight) setFrame({ w: el.clientWidth, h: el.clientHeight }) }
    size()
    const ro = new ResizeObserver(size)
    ro.observe(el); onCleanup(() => ro.disconnect())
  }
  const centerFit = () => {
    const root = anchor()
    if (!canvas || !root) return
    canvas.scrollLeft = (root.x + CARD_W / 2 - graph().x) * fit() - canvas.clientWidth / 2
    canvas.scrollTop = (root.y + CARD_H / 2 - graph().y) * fit() - canvas.clientHeight / 2
  }
  const refit = () => { setZoom(null); centerFit() }
  createEffect(graph, () => { reset(); setZoom(null) })
  createEffect(() => [graph(), anchor(), frame(), zoom()], () => { if (zoom() == null) centerFit() })
  return <section class={s.v2GraphShell} aria-label="Session lineage">
    <Show when={props.mode === 'fleet' && groups().length}>
      <div class={s.v2Components} role="group" aria-label="Lineage components">
        <For each={groups()}>{(g, i) => <button class={s.v2NodePill} type="button" aria-pressed={g.key === active()?.key ? 'true' : 'false'}
          title={`Machines: ${[...g.machines].join(', ') || 'not reported'} · Session credits: ${fmtCredits(g.credits)} · Surfaces: ${[...g.surfaces].join(', ') || 'not reported'}`}
          onClick={() => pick(g.key)}>
          <strong>Component {i() + 1}</strong>
          <span>{g.summary?.vertices ?? g.vertices.length} vertices · {g.summary?.edges ?? g.edges.length} edges</span>
          <small>{g.credits != null && g.credits >= 1000 ? `${fmtN(g.credits).replace(' ', '')} AIU` : fmtCredits(g.credits)} · {[...g.machines].join(', ') || 'No machine'} · {[...g.surfaces].join(', ') || 'No surface'}</small>
        </button>}</For>
      </div>
    </Show>
    <Show when={graph().vertices.length} fallback={<V2StateBanner state="empty" message="No lineage vertices returned." />}>
      <header class={s.v2GraphToolbar}>
        <strong><Icon glyph="flow" /> Lineage</strong>
        <span class={s.pill}>Scope: {props.scopeLabel ?? (props.mode === 'session' ? `Session neighborhood · ${focus().nodeId || 'All nodes'}` : 'All nodes')}</span>
        <span class={s.muted}>{graph().vertexCount} vertices · {edges().length} edges
          <Show when={graph().folds.length}> · {graph().vertices.length} shown</Show></span>
        <div class={s.v2Zoom}>
          <Show when={showAllNodes()}><button type="button" onClick={() => setExpanded(undefined)}>Show fewer</button></Show>
          <button type="button" aria-label="Zoom out" onClick={() => magnify(1 / 1.4)}>−</button>
          <button type="button" title="Reset zoom to 100%" onClick={() => setZoom(1)}>{Math.round(scale() * 100)}%</button>
          <button type="button" aria-label="Zoom in" onClick={() => magnify(1.4)}>+</button>
          <button type="button" onClick={refit}>Fit</button>
        </div>
      </header>
      <div class={s.v2Explorer} role="group" aria-label="Graph explorer">
        <div class={s.v2GraphSearch}><Icon glyph="search" small />
          <input type="search" aria-label="Search vertices" placeholder="Search vertices (title, agent, model, machine)..."
            value={query()} onInput={e => setQuery(e.currentTarget.value)} />
          <Show when={query().trim()}><output>{search().hits.size} {search().hits.size === 1 ? 'match' : 'matches'}</output></Show>
        </div>
        <div class={s.v2EdgeChoices} role="group" aria-label="Edge types">
          <For each={Object.entries(edgeChoices)}>{([kind, label]) => <button type="button" class={s.v2NodePill}
            data-rel={kind} aria-pressed={enabled(kind as EdgeKind) ? 'true' : 'false'} onClick={() => toggleKind(kind as EdgeKind)}>
            <i aria-hidden="true" />{label}</button>}</For>
        </div>
        <label class={s.v2SpineChoice}>Execution spine
          <select class={s.v2Button} value={metric()} onChange={e => setMetric(e.currentTarget.value as SpineMetric | 'off')}>
            <option value="off">Off</option><option value="credits">Highest AIU</option><option value="tokens">Highest Tokens</option>
          </select>
        </label>
        <Show when={spine()}>{result => <output class={s.spineBadge} title="Highest measured execution chain. Detailed work replaces its containing session or workflow total.">
          {result().score == null ? 'No measured path' : `Spine · ${metric() === 'credits' ? fmtCredits(result().score) : `${fmtNum(result().score)} tokens`}`}
        </output>}</Show>
      </div>
      <div class={s.v2GraphStage} onPointerLeave={e => {
        if (!pinned() && !e.currentTarget.contains(document.activeElement)) inspect(null)
      }} onFocusOut={e => {
        if (!pinned() && !e.currentTarget.contains(e.relatedTarget as Node | null)) inspect(null)
      }} onKeyDown={e => { if (e.key === 'Escape' && inspection()) { e.stopPropagation(); e.preventDefault(); reset(); canvas.focus() } }}>
        <div ref={observe} class={s.v2GraphCanvas} role="region" aria-label="Lineage graph, scroll or drag to pan" tabindex={0}
          onPointerDown={e => {
            if (e.button || e.pointerType === 'touch' || (e.target as Element).closest('[data-mark]')) return
            drag = { id: e.pointerId, x: e.clientX, y: e.clientY, left: canvas.scrollLeft, top: canvas.scrollTop }
            canvas.setPointerCapture(e.pointerId)
          }} onPointerMove={e => {
            if (drag?.id !== e.pointerId) return
            canvas.scrollLeft = drag.left - (e.clientX - drag.x); canvas.scrollTop = drag.top - (e.clientY - drag.y)
          }} onLostPointerCapture={() => { drag = null }}>
          <svg class={s.v2GraphSvg} role="group" aria-label="Directed lineage; arrows point to descendants or alias targets"
            viewBox={`${graph().x} ${graph().y} ${graph().width} ${graph().height}`} width={graph().width * scale()} height={graph().height * scale()}>
            <defs><marker id={arrow} viewBox="0 0 8 8" refX="8" refY="4" markerWidth="6" markerHeight="6" orient="auto">
              <path d="M0 0L8 4L0 8Z" fill="context-stroke" /></marker></defs>
            <For each={graph().foldPaths.filter(f => enabled(f.kind))}>{f => <path d={f.d} data-rel={f.kind} class={s.v2FoldEdge} aria-hidden="true" />}</For>
            <For each={graph().links.filter(e => enabled(relation(e.row.rel)))}>{edge => <g data-mark="" data-rel={relation(edge.row.rel)} class={s.v2Edge}
              data-spine={spine()?.links.has(edge.row) ? 'true' : undefined}
              data-dim={query().trim() && !(search().path.has(edge.from.id) && search().path.has(edge.to.id)) ? 'true' : undefined}
              role="button" tabindex={0} aria-label={`${edge.row.rel}: ${vertexName(edge.from)} to ${vertexName(edge.to)}`}
              onPointerEnter={e => preview(edge, e.currentTarget)} onFocus={e => preview(edge, e.currentTarget)} onClick={() => lock(edge)} onKeyDown={e => key(e, edge)}>
              <path d={edge.d} class={s.v2EdgeHit} /><path d={edge.d} class={s.v2EdgeLine} marker-end={`url(#${arrow})`} />
            </g>}</For>
            <For each={graph().vertices}>{v => <g data-mark="" class={s.v2Vertex} data-kind={v.row.node_kind || 'boundary'}
              data-current={isFocus(v.row) ? 'true' : undefined} data-match={search().hits.has(v.row.id) ? 'true' : undefined}
              data-dim={query().trim() && !search().path.has(v.row.id) ? 'true' : undefined} data-spine={spine()?.path.has(v.row.id) ? 'true' : undefined}
              transform={`translate(${v.x} ${v.y})`}
              role="button" tabindex={0} aria-label={`${v.row.node_kind}, ${vertexName(v.row)}, ${v.row.node_id}`}
              onPointerEnter={e => preview(v, e.currentTarget)} onFocus={e => preview(v, e.currentTarget)} onClick={() => lock(v)} onKeyDown={e => key(e, v)}>
              <foreignObject width={CARD_W} height={CARD_H}>
                <div class={s.v2VertexCard}>
                  <div class={s.v2VertexHead}><span><Icon glyph={glyphFor[v.row.node_kind] ?? 'external'} small /> {v.row.node_kind || 'boundary'}</span>
                    <small>{v.row.node_id || 'No machine'}</small></div>
                  <strong>{vertexName(v.row)}</strong>
                  <div class={s.v2VertexFacts}><span>{fmtCredits(v.row.credits)}</span><span>{fmtN(v.row.tokens)} tokens</span></div>
                </div>
              </foreignObject>
            </g>}</For>
            <For each={graph().folds}>{f => <foreignObject x={f.x} y={f.y + (CARD_H - 56) / 2} width={CARD_W} height={56}>
              <button type="button" data-mark="" class={s.v2FoldButton} onClick={() => setExpanded(selection())}>
                + {f.count} more {f.count === 1 ? f.singular : f.noun}<small>Click to expand</small>
              </button>
            </foreignObject>}</For>
          </svg>
        </div>
        <Show when={inspection()}>{item => <aside class={s.v2GraphInspector} data-left={inspectorLeft() ? 'true' : undefined} aria-label="Lineage inspector">
          <header><span class={s.v2Eyebrow}>{item().row.row_type === 'edge' ? 'Relation' : item().row.node_kind} inspector</span>
            <button type="button" class={s.v2TextButton} aria-pressed={pinned() ? 'true' : 'false'} onClick={() => pin(!pinned())}>{pinned() ? 'Unpin' : 'Pin'}</button>
            <button type="button" class={s.v2TextButton} aria-label="Close inspector" onClick={reset}>×</button></header>
          <Show when={item().row.row_type === 'edge'} fallback={<>
            <strong>{vertexName(item().row)}</strong>
            <p>{[item().row.tool, item().row.surface, item().row.model, item().row.alias_type].filter(Boolean).join(' · ')}</p>
            <Show when={item().row.session_id}><p class={s.mono}>Session: {item().row.session_id}</p></Show>
            <p>{fmtCredits(item().row.credits)} · {fmtN(item().row.tokens)} tokens</p>
            <div class={s.pills}><Show when={item().row.session_id}>
              <For each={[['flow', 'Flow'], ['thinking', 'Thinking'], ['v2', 'Forensics']]}>{([id, label]) =>
                <button class={s.v2Button} type="button" onClick={() => openSession(item().row, id)}>Open {label}</button>}</For></Show>
              <Show when={item().row.node_id}><button class={s.v2Button} type="button" disabled={!props.onFilterNode}
                onClick={() => props.onFilterNode?.(item().row.node_id)}>{item().row.node_id}</button></Show></div>
          </>}>
            <strong>{item().row.rel}</strong><dl class={s.v2Facts}><dt>From</dt><dd>{vertexName(item().from!)} · {item().from!.node_id}</dd>
              <dt>To</dt><dd>{vertexName(item().to!)} · {item().to!.node_id}</dd></dl>
          </Show>
        </aside>}</Show>
      </div>
      <Show when={relations().length}><footer class={s.v2GraphLegend} aria-label="Edge styles">
        <For each={relations()}>{kind => <span data-rel={kind}><i aria-hidden="true" />{relationLabels[kind]}</span>}</For>
      </footer></Show>
    </Show>
  </section>
}

const visStyle = (v: string) => ({
  visible: s.v2VisVisible, encrypted: s.v2VisEncrypted, redacted: s.v2VisRedacted,
  empty: s.v2VisEmpty,
}[v] ?? s.v2VisEmpty)

export function V2ThinkingBadge(props: { visibility_class: string }) {
  const label = () => ({ visible: 'Visible', encrypted: 'Encrypted', redacted: 'Redacted', empty: 'Empty' }[props.visibility_class] ?? 'Unknown')
  return <span class={`${s.v2VisBadge} ${visStyle(props.visibility_class)}`}>
    <Icon small glyph={props.visibility_class === 'visible' ? 'prompts' : props.visibility_class === 'empty' ? 'dots' : 'eyeOff'} />
    {label()}</span>
}

type ThinkingFields = Pick<V2ThinkingTraceRow, 'visibility_class'> & Partial<V2ThinkingTraceRow>
export const hasThinkingText = (b: ThinkingFields) => b.row_type !== 'dropped_request' && b.visibility_class === 'visible' &&
  !['withheld', 'redacted', 'encrypted', 'empty'].includes(b.text_state ?? '') && !!b.text

export type DropReasonGroup = { reason: string; count: number }
export function summarizeDropReasons(raw: unknown): DropReasonGroup[] {
  const counts = new Map<string, number>()
  const add = (label: string, n = 1) => {
    const clean = label.trim()
    if (!clean || clean === 'null') return
    counts.set(clean, (counts.get(clean) ?? 0) + n)
  }
  const walk = (v: unknown): void => {
    const parsed = typeof v === 'string' ? parseDynamic<unknown>(v) ?? v : v
    if (parsed == null || parsed === 'null') return
    if (Array.isArray(parsed)) { for (const item of parsed) walk(item); return }
    if (typeof parsed === 'object') {
      for (const [k, val] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof val === 'number' && Number.isFinite(val) && val > 0) add(k, val)
        else if (typeof val === 'string' && val.trim()) add(`${k}: ${val.trim()}`)
        else walk(val)
      }
      return
    }
    add(String(parsed))
  }
  walk(raw)
  return [...counts.entries()]
    .map(([reason, count]) => ({ reason, count }))
    .sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason))
}
export function formatDropReasons(raw: unknown, maxDistinct = 2): string {
  return formatDropReasonGroups(summarizeDropReasons(raw), maxDistinct)
}
function formatDropReasonGroups(groups: DropReasonGroup[], maxDistinct = 2): string {
  if (!groups.length) return ''
  const shown = groups.slice(0, maxDistinct).map(g => g.count > 1 ? `${g.reason} ×${g.count}` : g.reason)
  if (groups.length > maxDistinct) shown.push(`+${groups.length - maxDistinct} more`)
  return shown.join(' · ')
}
export function dropReasonExplain(reason: string): string {
  const low = reason.toLowerCase()
  if (low.includes('prefix')) {
    return 'Earlier signed thinking blocks were stripped before sending this request because the outgoing prompt prefix changed (for example after a model switch, resume, compaction, or context rewrite).'
  }
  if (low.includes('budget') || low.includes('limit') || low.includes('token')) {
    return 'Earlier thinking blocks were omitted to fit within the outgoing request token budget.'
  }
  if (low.includes('model') || low.includes('provider') || low.includes('unsupported')) {
    return 'Earlier thinking blocks were omitted because the target model or provider does not accept them.'
  }
  return 'Earlier thinking blocks from conversation history were omitted before sending this request.'
}

export function V2ThinkingBlockCard(props: (ThinkingFields | { block: ThinkingFields }) & {
  droppedReasons?: unknown; onOpenFlow?: () => void; onExpandFull?: () => void
  expanded?: boolean; onToggle?: (expanded: boolean) => void
}) {
  const b = () => 'block' in props ? props.block : props
  const id = createUniqueId(), [localExpanded, setExpanded] = createSignal(false)
  const expanded = () => props.expanded ?? localExpanded()
  const dropGroups = createMemo(() => summarizeDropReasons(props.droppedReasons ?? b().thinking_dropped_reasons))
  const reasons = createMemo(() => formatDropReasonGroups(dropGroups()))
  const dropped = () => b().row_type === 'dropped_request'
  const visible = () => hasThinkingText(b())
  return <article class={s.v2ThinkingCard} data-visibility={b().visibility_class}>
    <header class={s.v2ThinkingHead}>
      <Show when={!dropped()} fallback={<span class={s.v2Eyebrow}>Dropped request</span>}><V2ThinkingBadge visibility_class={b().visibility_class} /></Show>
      <strong>{[b().provider, b().model].filter(Boolean).join(' · ') || 'Reasoning'}</strong>
      <Show when={finite(b().ts)}><time title={stampSec(b().ts)}>{ago(b().ts)}</time></Show>
    </header>
    <div class={s.pills}>
      <Show when={b().block_kind}><span class={s.pill}>{b().block_kind}</span></Show>
      <Show when={b().block_title && b().text_state !== 'withheld'}><span class={s.pill}><Icon small glyph="detail" />{b().block_title}</span></Show>
      <Show when={b().has_signature}><span class={s.pill}>
        <svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" stroke="currentColor" fill="none" stroke-width="1.5">
          <path d="M8 1.5 14 4v4c0 3-3.5 5.5-6 6.5C5.5 13.5 2 11 2 8V4zM5 8l2 2 4-4" /></svg>
        Signature present</span></Show>
      <Show when={finite(b().duration_ms)}><span class={s.pill}><Icon small glyph="clock" />{fmtMs(b().duration_ms)}</span></Show>
    </div>
    <Show when={dropped() || reasons() || (b().thinking_dropped_blocks ?? 0) > 0}><div class={s.v2DropAlert}>
      <Icon glyph="warn" /><div><strong>Reasoning blocks dropped</strong>
        <Show when={finite(b().thinking_dropped_blocks)}> · {fmtNum(b().thinking_dropped_blocks)} blocks</Show>
        <Show when={reasons()}>
          {' · '}<V2HoverCard title="Dropped prior thinking blocks" tone="warning" label={reasons()}
            detail={<InfoFacts rows={dropGroups().map(g => ({ label: g.reason, value: `×${g.count}`, mono: true }))} />}>{reasons()}</V2HoverCard>
          <Show when={dropGroups().length > 0}><small class={s.muted} style={{ display: 'block', 'margin-top': '.15rem' }}>
            {dropReasonExplain(dropGroups()[0].reason)}
          </small></Show>
        </Show></div>
    </div></Show>
    <Show when={!dropped()}><Switch fallback={<p>Reasoning visibility was not reported.</p>}>
      <Match when={b().visibility_class === 'encrypted'}><p>Provider-encrypted reasoning
        <Show when={finite(b().encrypted_bytes)}> · {fmtBytes(b().encrypted_bytes)} ciphertext</Show> · no plaintext available.</p></Match>
      <Match when={b().visibility_class === 'redacted'}><p>Redacted by provider.</p></Match>
      <Match when={b().visibility_class === 'empty'}><p>Empty block reported.</p></Match>
      <Match when={b().visibility_class === 'visible'}><p>
        {finite(b().chars) ? `${fmtNum(b().chars)} characters` : 'Visible reasoning'}
        {b().text_state === 'withheld' ? ' · Text withheld by policy or request.'
          : b().text_state === 'missing_blob' ? ' · Full text unavailable; stored fragment shown when present.'
          : !visible() ? ' · No text returned.' : ''}
      </p></Match>
    </Switch></Show>
    <div class={s.pills}>
      <Show when={visible()}><button type="button" class={s.v2Button} aria-controls={id} aria-expanded={expanded() ? 'true' : 'false'}
        onClick={() => (props.onToggle ?? setExpanded)(!expanded())}>{expanded() ? 'Collapse text' : 'Show text'}</button>
        <Show when={props.onExpandFull}><button type="button" class={s.v2Button} onClick={() => props.onExpandFull?.()}>Expand full text</button></Show>
      </Show>
      <Show when={props.onOpenFlow}><button type="button" class={s.v2Button} onClick={() => props.onOpenFlow?.()}>
        <Icon small glyph="flow" />Open flow</button></Show>
    </div>
    <div id={id} hidden={!expanded() || !visible()}><Show when={expanded() && visible()}>
      <CodeView text={b().text!} label={b().block_title || 'Reasoning text'} language="Reasoning" copy wrap />
    </Show></div>
  </article>
}
