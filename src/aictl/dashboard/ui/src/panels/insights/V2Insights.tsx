import { For, lazy, Match, Show, Switch } from 'solid-js'
import { mergeSearch } from '../../data/urlState'
import { dateLabel } from '../../design/format'
import { V2StateBanner } from '../v2/V2Visuals'
import type { CardProps } from './InsightCard'
import { createTelemetryScope, insightView, lenses, type InsightView, type LensId } from './views'
import { InspectorHost, iso, type LensProps } from './lenses/studio'
import s from './lenses/Studio.module.css'

const Pulse = lazy(() => import('./lenses/Pulse'))
const Frontier = lazy(() => import('./lenses/Frontier'))
const Cache = lazy(() => import('./lenses/Cache'))
const Friction = lazy(() => import('./lenses/Friction'))
const Orchestration = lazy(() => import('./lenses/Orchestration'))
const Delivery = lazy(() => import('./lenses/Delivery'))
const Process = lazy(() => import('./lenses/Process'))
const related: Record<LensId, InsightView['id'][]> = {
  pulse: ['time', 'problems'], frontier: ['models', 'orchestration'],
  cache: ['pause', 'carry', 'context', 'fixed', 'rereads'], friction: ['failures', 'skills', 'mcp', 'kql'],
  orchestration: ['subagents', 'autonomy', 'flows', 'time', 'durations'], delivery: ['repos', 'changes', 'verified', 'orientation', 'problems'],
  process: ['problems', 'delivery', 'orchestration', 'flows'],
}
const questions: Record<LensId, string> = {
  pulse: 'When does usage peak, and which failure or friction patterns repeat across the fleet?',
  frontier: 'Which models and reasoning efforts give the best speed, cache efficiency, and cost?',
  cache: 'Do prompt caches survive until their advertised TTL, and how much context do compactions reclaim?',
  friction: 'Which tools bloat context or fail repeatedly, and where do hooks and approvals slow agents down?',
  orchestration: 'How does subagent fan-out and fusion routing affect credits and execution paths?',
  delivery: 'Which repositories absorb spend, pass tests, and produce verified code changes?',
  process: 'What tasks are agents planning, executing, completing, or blocked on across sessions?',
}
function windowLabel(since: number, until: number): string {
  const spanH = Math.max(0, (until - since) / 3600)
  const span = spanH < 48 ? `${Math.max(1, Math.round(spanH))} h` : `${Math.round(spanH / 24)} d`
  return `${dateLabel(since)} – ${dateLabel(until)} (${span})`
}
function LensHeader(p: LensProps & { lens: LensId }) {
  const filters = () => p.ctx.filters()
  const exact = () => `[${iso(p.since)}, ${iso(p.until)})`
  return <header class={s.header}>
    <div class={s.headerRow}>
      <div>
        <div class={s.eyebrow}>Insights <span>/</span> View {String(lenses.indexOf(p.lens) + 1).padStart(2, '0')} of {String(lenses.length).padStart(2, '0')}</div>
        <h1 data-insight={p.lens}>{insightView(p.lens).title}</h1>
      </div>
      <nav class={s.links} aria-label="Related analyses"><For each={related[p.lens]}>{id => {
        const patch = { view: id, insight_section: id === 'orchestration' ? 'fusion-cascades' : null }
        return <a href={mergeSearch(location.search, { screen: 'insights', ...patch })} onClick={e => {
          if (e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return
          e.preventDefault(); p.ctx.navigate(patch)
        }}>{id === 'orchestration' ? 'Fusion cascades' : insightView(id).title} →</a>
      }}</For></nav>
    </div>
    <p class={s.headerLead}>{questions[p.lens]}</p>
    <div class={s.scope} aria-label="Applied scope">
      <code title={exact()}>{windowLabel(p.since, p.until)}<span class={s.sr}> {exact()}</span></code>
      <span>Node: {p.node || (p.ctx.scope() === 'fleet' ? 'All' : 'Resolving…')}</span>
      <span>Project: {filters().projects.join(', ') || (filters().repos.length ? 'Selected repository roots' : 'All')}</span><For each={filters().repos}>{r => <span>Repository: {r}</span>}</For>
      <span>Tool: {p.ctx.tools()?.join(', ') ?? 'All'}{p.ctx.tools()?.length === 0 ? 'None' : ''}</span><span>Model: {filters().model === 'all' ? 'All' : filters().model}</span>
    </div>
  </header>
}
export default function V2Insights(p: CardProps & { lens: LensId }) {
  const scope = createTelemetryScope(() => p.ctx)
  return <section class={s.studio} data-lens={p.lens}>
    <LensHeader {...p} node={scope.node()} />
    <Show when={scope.ready()} fallback={<V2StateBanner {...scope.banner()} />}>
      <InspectorHost {...p} node={scope.node()}><Switch>
        <Match when={p.lens === 'pulse'}><Pulse {...p} node={scope.node()} /></Match>
        <Match when={p.lens === 'frontier'}><Frontier {...p} node={scope.node()} /></Match>
        <Match when={p.lens === 'cache'}><Cache {...p} node={scope.node()} /></Match>
        <Match when={p.lens === 'friction'}><Friction {...p} node={scope.node()} /></Match>
        <Match when={p.lens === 'orchestration'}><Orchestration {...p} node={scope.node()} /></Match>
        <Match when={p.lens === 'delivery'}><Delivery {...p} node={scope.node()} /></Match>
        <Match when={p.lens === 'process'}><Process {...p} node={scope.node()} /></Match>
      </Switch></InspectorHost>
    </Show>
  </section>
}
