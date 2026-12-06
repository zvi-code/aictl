import { createContext, createEffect, createMemo, createSignal, createUniqueId, For, onCleanup, Show, useContext } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { fmtBytes, fmtMoney, fmtMs, fmtN, fmtNum, fmtPct } from '../../../design/format'
import { fmtCredits, qualifySessionId, type InsightEndpoints, type InsightIdentity, type V2QueryParams } from '../../../data/v2'
import { InfoBadge, InfoCardHead, InfoCardShell, InfoFacts, InfoFooter, InfoMetricGrid } from '../../../ui/InfoCard'
import { V2StateBanner } from '../../v2/V2Visuals'
import { createTelemetryRead } from '../views'
import type { CardProps } from '../InsightCard'
import s from './Studio.module.css'

export type Measure = number | null | undefined
export const known = (n: Measure): n is number => n != null && Number.isFinite(n)
const format = (fn: (n: number) => string) => (n: Measure) => known(n) ? fn(n) : '—'
export const num = format(fmtNum), compact = format(fmtN), pct = format(fmtPct), ms = format(fmtMs)
export const usd = format(fmtMoney), bytes = format(fmtBytes), aiu = format(fmtCredits)
export const share = (v: Measure, total: Measure) => known(v) && known(total) && total > 0 ? 100 * v / total : null
export const iso = (ts: Measure) => known(ts) ? new Date(ts * 1000).toISOString().replace(/\.000Z$/, 'Z') : '—'
export const color = (index: number) => `var(--color-chart-${1 + index % 8})`
const slots: Record<string, number> = { low: 2, medium: 0, high: 1, xhigh: 4, max: 6, minimal: 5, none: 7,
  shell: 0, mcp: 4, edit: 1, read: 2, search: 5, test: 3, '5m': 0, '30m': 1, unknown: 7 }
export function categoryColor(key: string) {
  const hash = [...key].reduce((n, ch) => (Math.imul(n, 31) + ch.charCodeAt(0)) >>> 0, 0)
  return color(Object.hasOwn(slots, key.toLowerCase()) ? slots[key.toLowerCase()] : hash % 8)
}
/** Keep SVG user units matched 1:1 with CSS pixels across phones, desktops, and ultrawide monitors. */
export function createPlotWidth() {
  const [width, setWidth] = createSignal(720)
  const observe = (el: HTMLElement) => {
    const resize = () => { if (el.clientWidth > 0) setWidth(Math.max(320, Math.min(2400, Math.round(el.clientWidth)))) }
    resize()
    const observer = new ResizeObserver(resize)
    observer.observe(el); onCleanup(() => observer.disconnect())
  }
  return { width, observe }
}
export function Takeaway(p: { label: string; value: string; detail: string; tone?: 'warning' | 'danger' | 'success' }) {
  return <div class={s.takeaway} data-tone={p.tone}><span class={s.takeawayLabel}>{p.label}</span>
    <strong class={s.takeawayValue}>{p.value}</strong><span class={s.takeawayDetail}>{p.detail}</span></div>
}
export type LensProps = CardProps & { node?: string }
export function scopeParams(since: number, until: number, node: string | undefined, filters: ReturnType<LensProps['ctx']['filters']>, tools: string[] | null): V2QueryParams {
  // The v2 project predicate matches both project_path and git_root.
  return { since, until, node,
    project: [...new Set([...filters.projects, ...filters.repos])],
    tool: tools === null ? undefined : tools.length ? tools : '-', model: filters.model === 'all' ? undefined : filters.model }
}
export function createScopedRead<T>(props: LensProps, path: string, extra?: () => V2QueryParams) {
  const params = createMemo(() => ({ ...scopeParams(props.since, props.until, props.node, props.ctx.filters(), props.ctx.tools()), ...extra?.() }))
  return createTelemetryRead<T>(path, params, () => props.ctx.revision())
}
export function insightRead<K extends keyof InsightEndpoints>(props: LensProps, name: K, extra?: () => V2QueryParams) {
  return createScopedRead<InsightEndpoints[K]>(props, `/api/v2/insights/${name}`, extra)
}
export function Results<T>(p: { read: ReturnType<typeof createTelemetryRead<T>>; name: string; children: JSX.Element }) {
  return <Show when={p.read.ready() && p.read.rows().length} fallback={<V2StateBanner {...p.read.banner(p.name)} />}>{p.children}</Show>
}
export function Panel(p: { title: string; note: string; children: JSX.Element; id?: string }) {
  return <section class={s.panel} id={p.id}><header><h2>{p.title}</h2><p>{p.note}</p></header>{p.children}</section>
}
export function Choices<T extends string>(p: { label: string; options: readonly T[]; value: T; pick: (v: T) => void }) {
  return <div role="group" aria-label={p.label} class={s.choices}><For each={p.options}>{value =>
    <button type="button" aria-pressed={p.value === value ? 'true' : 'false'} onClick={() => p.pick(value)}>{value}</button>}</For></div>
}
export function Rows<T>(p: { rows: readonly T[]; children: (r: T) => JSX.Element; step?: number; empty?: string }) {
  const [limit, setLimit] = createSignal(8)
  return <><For each={p.rows.slice(0, limit())} fallback={<p class={s.note}>{p.empty ?? 'No observations in this selection.'}</p>}>
    {r => p.children(r)}</For><Show when={limit() < p.rows.length}><button type="button" class={s.more}
      onClick={() => setLimit(n => n + (p.step ?? 8))}>Show more · {limit()} of {p.rows.length}</button></Show></>
}
export function Track(p: { value: Measure; max?: number; ink?: string }) {
  const width = () => share(p.value, p.max ?? 100)
  return <span aria-hidden="true" class={s.track} data-missing={!known(width()) || undefined}>
    <Show when={known(width())}><i style={{ width: `${Math.min(100, Math.max(0, width()!))}%`, background: p.ink ?? color(0) }} /></Show></span>
}
export type Session = InsightIdentity & { title?: string; calls?: number; credits?: Measure; errors?: number; commits?: number; affected?: number }
export type Item = readonly [label: string, value: string]
export type Action = { label: string; run: () => void }
export type Detail = { name: string; badge?: string; metrics?: readonly Item[]; facts?: readonly Item[]
  sessions?: readonly Session[] | null; tab?: string; actions?: readonly Action[]; note?: string }
export function openSession(p: LensProps, r?: InsightIdentity, tab = 'flow', ts?: Measure) {
  if (r?.session_id && r.node_id) p.ctx.openAgent(qualifySessionId(r.session_id, r.node_id), tab,
    ...(known(ts) ? [{ callAt: ts }] : []))
}
type Inspector = { id: string; show: (el: Element, detail: () => Detail) => void; detach: (el: Element) => void; leave: () => void; focus: () => void }
const InspectorContext = createContext<Inspector>()

/** A single top-layer card serves both SVG marks and HTML controls. Its session links remain reachable. */
export function InspectorHost(p: LensProps & { children: JSX.Element }) {
  const [active, setActive] = createSignal<{ el: Element; detail: () => Detail }>()
  const info = createMemo(() => active()?.detail())
  let box!: HTMLDivElement, timer: ReturnType<typeof setTimeout> | undefined
  const cancel = () => clearTimeout(timer)
  const close = () => { cancel(); setActive(undefined) }
  const api: Inspector = { id: createUniqueId(), show(el, detail) { cancel(); setActive(v => v?.el === el ? v : { el, detail }) },
    detach(el) { setActive(v => v?.el === el ? undefined : v) },
    leave() { cancel(); timer = setTimeout(() => { if (!box.contains(document.activeElement)) close() }, 175) },
    focus() { cancel(); (box.querySelector<HTMLElement>('button') ?? box).focus() } }
  createEffect(() => [p.since, p.until, p.node, p.ctx.filters(), p.ctx.tools(), p.ctx.revision()], close)
  createEffect(active, target => {
    if (!target) return
    box.showPopover?.()
    const place = () => {
      if (!target.el.isConnected) { close(); return }
      const a = target.el.getBoundingClientRect(), b = box.getBoundingClientRect(), gap = 6
      const top = a.bottom + b.height + gap < window.innerHeight ? a.bottom + gap : a.top - b.height - gap
      box.style.top = `${Math.max(gap, Math.min(top, window.innerHeight - b.height - gap))}px`
      box.style.left = `${Math.max(gap, Math.min(a.left, window.innerWidth - b.width - gap))}px`
    }
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') {
      e.stopPropagation()
      if (box.contains(document.activeElement) && 'focus' in target.el) (target.el as HTMLElement).focus()
      close()
    } }
    place()
    const observer = new ResizeObserver(place)
    observer.observe(box)
    document.addEventListener('keydown', key, true); document.addEventListener('scroll', place, true); window.addEventListener('resize', place)
    return () => { observer.disconnect(); box.hidePopover?.(); document.removeEventListener('keydown', key, true)
      document.removeEventListener('scroll', place, true); window.removeEventListener('resize', place) }
  })
  onCleanup(cancel)
  return <InspectorContext value={api}>{p.children}<div ref={box} id={api.id} role="dialog" aria-label="Observation details"
    popover="manual" hidden={!active()} tabindex={-1} class={s.popover} onPointerEnter={cancel} onPointerLeave={api.leave}
    onFocusIn={cancel} onFocusOut={api.leave}>
    <Show when={info()}>{get => <InfoCardShell><InfoCardHead title={get().name} meta={<Show when={get().badge}>{badge => <InfoBadge tone="accent">{badge()}</InfoBadge>}</Show>} />
      <InfoMetricGrid items={(get().metrics ?? []).map(([label, value]) => ({ label, value }))} />
      <InfoFacts rows={(get().facts ?? []).map(([label, value]) => ({ label, value }))} />
      <Show when={get().sessions?.length || get().actions?.length || get().note}><InfoFooter>
        <div class={s.actions}><For each={get().actions}>{a => <button type="button" onClick={() => { a.run(); close() }}>{a.label} →</button>}</For></div>
        <Show when={get().sessions?.length}><b>Top sessions</b><div class={s.actions}><For each={get().sessions}>{r =>
          <button type="button" onClick={() => { openSession(p, r, get().tab); close() }}>{r.title || r.session_id} · {r.node_id}
            {r.calls != null ? ` · ${num(r.calls)} calls` : ''}{'credits' in r ? ` · ${aiu(r.credits)}` : ''}
            {r.errors != null ? ` · ${num(r.errors)} errors` : ''}{r.commits != null ? ` · ${num(r.commits)} commits` : ''}
            {r.affected != null ? ` · ${num(r.affected)} affected` : ''} →</button>}</For></div></Show>
        {get().note}</InfoFooter></Show>
    </InfoCardShell>}</Show></div></InspectorContext>
}
function useMark(detail: () => Detail, run: () => void) {
  const inspector = useContext(InspectorContext)!
  let anchor: Element | undefined
  const enter = (event: Event) => { anchor = event.currentTarget as Element; inspector.show(anchor, detail) }
  onCleanup(() => { if (anchor) inspector.detach(anchor) })
  return { 'aria-haspopup': 'dialog' as const, 'aria-controls': inspector.id, 'aria-keyshortcuts': 'Alt+ArrowDown', onPointerEnter: enter, onFocus: enter,
    onPointerLeave: inspector.leave, onBlur: inspector.leave, onClick: (e: MouseEvent) => { enter(e); run() },
    onKeyDown: (e: KeyboardEvent) => {
      if (e.key === 'ArrowDown') { e.preventDefault(); enter(e); inspector.focus() }
      if (e.currentTarget instanceof SVGElement && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); enter(e); run() }
    } }
}
export function Mark(p: { detail: () => Detail; run?: () => void; label: string; class?: string; style?: JSX.CSSProperties;
  tabIndex?: number; move?: (e: KeyboardEvent) => boolean; children: JSX.Element }) {
  const events = useMark(() => p.detail(), () => p.run?.())
  return <button type="button" class={p.class ?? s.row} style={p.style} aria-label={p.label} tabindex={p.tabIndex} {...events}
    onKeyDown={e => { if (!p.move?.(e)) events.onKeyDown(e) }}>{p.children}</button>
}
export function Dot(p: { detail: () => Detail; run?: () => void; label: string; x: number; y: number; r: number; ink: string; muted?: boolean }) {
  const events = useMark(() => p.detail(), () => p.run?.())
  return <circle role="button" tabindex={0} aria-label={p.label} cx={p.x} cy={p.y} r={p.r} fill={p.ink} class={s.dot} data-muted={p.muted ? '' : undefined} {...events} />
}
