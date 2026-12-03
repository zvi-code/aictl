import { createEffect, createMemo, createSignal, createUniqueId, For, Show } from 'solid-js'
import { V2HoverCard } from '../panels/v2/V2Visuals'
import { factLabel, InfoBadge, InfoCode, InfoFacts, InfoFooter, type CardTone } from '../ui/InfoCard'
import { causalGraph, causalTurns, type CausalEdge, type CausalTurn } from './flowCausalModel'
import { Highlight, useFlowReading } from './FlowEvidence'
import type { Step } from './flowSteps'
import styles from './flow.module.css'

const TURNS = 8, LANES = 24, PITCH = 206, WIDTH = 170, HEIGHT = 45, GAP = 59, CANVAS = PITCH * 4
const x = (col: number) => 12 + col * PITCH
const tones: Record<string, CardTone> = { model: 'model', reply: 'model', prompt: 'prompt', tool: 'tool', thinking: 'thinking',
  failure: 'error', change: 'change', spawn: 'agent', agent: 'agent', agent_end: 'agent' }

function arrow(edge: CausalEdge, start: number) {
  const a = edge.from, b = edge.to, ax = x(a.col) + WIDTH, bx = x(b.col)
  const ay = 9 + (a.row - start) * GAP + HEIGHT / 2, by = 9 + (b.row - start) * GAP + HEIGHT / 2
  if (b.col <= a.col) return `M${x(a.col)},${ay} h-7 V${by} H${bx}`
  const elbow = bx - 15
  return `M${ax},${ay} H${elbow} V${by} H${bx}`
}

function TurnGraph(props: { turn: CausalTurn; zoom: number; selected?: string; pick: (id: string) => void; reveal?: { id: string } }) {
  const reading = useFlowReading()
  const graph = createMemo(() => causalGraph(props.turn, reading?.keepText !== false))
  const marker = `arrow-${createUniqueId()}`
  const [offset, setOffset] = createSignal(0)
  const max = () => Math.max(0, Math.ceil(graph().rows / LANES) - 1)
  const page = () => Math.min(offset(), max()), start = () => page() * LANES
  const end = () => Math.min(graph().rows, start() + LANES)
  createEffect(() => ({ ref: props.reveal, graph: graph() }), ({ ref, graph }) => {
    const target = ref && graph.nodes.find(n => n.step === ref.id)
    if (target) setOffset(Math.floor(target.row / LANES))
  })
  const nodes = createMemo(() => graph().nodes.filter(n => n.row >= start() && n.row < end()))
  // Only draw edges into this page. A single round can own thousands of calls on later pages.
  const edges = createMemo(() => graph().edges.filter(e => e.to.row >= start() && e.to.row < end()))
  const height = () => Math.max(65, (end() - start()) * GAP + 12)
  return <section class={styles.graphTurn} aria-label={props.turn.label}>
    <header><strong>{props.turn.label}</strong><span>{props.turn.steps.length} loaded steps</span>
      <Show when={max() > 0}>
        <button type="button" class={styles.button} disabled={!page()} onClick={() => setOffset(page() - 1)}>Previous lanes</button>
        <span>Lanes {start() + 1}–{end()} of {graph().rows}</span>
        <button type="button" class={styles.button} disabled={page() >= max()} onClick={() => setOffset(page() + 1)}>Next lanes</button>
      </Show>
    </header>
    <svg role="group" aria-label={`${props.turn.label} causal graph`} viewBox={`0 0 ${CANVAS} ${height()}`}
      width={CANVAS * props.zoom} height={height() * props.zoom}>
      <defs><marker id={marker} viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
        <path d="M0 0 L8 4 L0 8 z" fill="context-stroke" /></marker></defs>
      <For each={edges()}>{edge => <path class={styles.causalEdge} d={arrow(edge, start())} data-keyed={edge.keyed ? 'true' : 'false'}
        marker-end={`url(#${marker})`}><title>{edge.why}</title></path>}</For>
      <For each={nodes()}>{n => <foreignObject x={x(n.col)} y={9 + (n.row - start()) * GAP} width={WIDTH} height={HEIGHT}>
        <V2HoverCard class={styles.causalNode} label={`${n.title}: ${n.sub}`} title={n.title} onClick={() => props.pick(n.step)}
          tone={tones[n.kind] ?? 'neutral'} time={n.detail.time}
          detail={<><div class={styles.hoverBadges}><InfoBadge tone="accent">{factLabel(n.kind)}</InfoBadge>
            <Show when={n.detail.status}>{status => <InfoBadge tone={n.detail.failed ? 'bad' : 'ok'}>{status()}</InfoBadge>}</Show></div>
            <Show when={n.detail.code}>{code => <InfoCode><Highlight text={code()} /></InfoCode>}</Show>
            <Show when={n.detail.text}>{text => <p class={styles.graphDetail}><Highlight text={text()} /></p>}</Show>
            <InfoFacts rows={(n.detail.facts ?? []).map(f => ({ ...f, mono: true }))} />
            <InfoFooter>Select to inspect</InfoFooter></>}>
          <span class={styles.nodeFace} data-kind={n.kind} data-selected={props.selected === n.step ? 'true' : undefined}>
            <strong><Highlight text={n.title} /></strong><small><Highlight text={n.sub} limit={120} /></small>
          </span>
        </V2HoverCard>
      </foreignObject>}</For>
    </svg>
  </section>
}

export function FlowCausalGraph(props: { steps: readonly Step[]; selected?: string; reveal?: { id: string };
  pick: (id: string) => void; diagram: (id: string) => void }) {
  const turns = createMemo(() => causalTurns(props.steps))
  const [filter, setFilter] = createSignal('all'), [offset, setOffset] = createSignal(0), [zoom, setZoom] = createSignal(1)
  let viewport!: HTMLDivElement
  const filtered = createMemo(() => turns().filter(t => filter() === 'all' || (filter() === 'failures' ? t.failed : filter() === 'edits' ? t.edits : filter() === String(t.key))))
  const last = () => Math.max(0, Math.ceil(filtered().length / TURNS) - 1), page = () => Math.min(offset(), last())
  let visited: object | undefined
  createEffect(() => ({ ref: props.reveal, turns: turns() }), ({ ref, turns }) => {
    if (!ref || ref === visited) return
    const index = turns.findIndex(t => t.steps.some(s => s.id === ref.id))
    if (index >= 0) { visited = ref; setFilter('all'); setOffset(Math.floor(index / TURNS)) }
  })
  return <section class={styles.causal} aria-label="Turn causal graph">
    <div class={styles.graphTools}>
      <select class={styles.input} aria-label="Graph turns" value={filter()} onChange={e => { setFilter(e.currentTarget.value); setOffset(0) }}>
        <option value="all">All loaded turns</option><option value="failures">Turns with failures</option><option value="edits">Turns with edits</option>
        <For each={turns()}>{t => <option value={String(t.key)}>{t.label}</option>}</For>
      </select>
      <button type="button" class={styles.button} aria-label="Zoom out" disabled={zoom() <= .25} onClick={() => setZoom(z => Math.max(.25, z / 1.25))}>−</button>
      <span>{Math.round(zoom() * 100)}%</span>
      <button type="button" class={styles.button} aria-label="Zoom in" disabled={zoom() >= 3} onClick={() => setZoom(z => Math.min(3, z * 1.25))}>+</button>
      <button type="button" class={styles.button} onClick={() => setZoom(Math.max(.05, (viewport.clientWidth - 8) / CANVAS))}>Fit width</button>
      <Show when={props.selected}>{id => <button type="button" class={styles.button} onClick={() => props.diagram(id())}>Reveal in Diagram</button>}</Show>
      <Show when={last() > 0}>
        <button type="button" class={styles.button} disabled={!page()} onClick={() => setOffset(page() - 1)}>Previous turns</button>
        <span>{page() + 1} / {last() + 1}</span>
        <button type="button" class={styles.button} disabled={page() === last()} onClick={() => setOffset(page() + 1)}>Next turns</button>
      </Show>
    </div>
    <p class={styles.graphKey}><i /> Recorded link <i /> Sequence or projected grouping</p>
    <div ref={viewport} class={`${styles.list} ${styles.graphScroll}`}>
      <For each={filtered().slice(page() * TURNS, (page() + 1) * TURNS)} keyed={t => t.key}
        fallback={<p class={styles.empty}>No loaded turns match this selection.</p>}>{turn =>
        <TurnGraph turn={turn()} zoom={zoom()} selected={props.selected} pick={props.pick} reveal={props.reveal} />
      }</For>
    </div>
  </section>
}
