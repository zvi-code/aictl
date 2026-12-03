import { createMemo, For, Show } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { fmtBytes, fmtMs, fmtN } from '../design/format'
import { Icon } from '../ui/Icon'
import { Menu } from '../ui/Menu'
import { barLength, barShare, timingOf, type Scales } from './chartModel'
import {
  arrowSide, diagramOf, hiddenNodes, keepModelNames, laneColumns, laneText, laneToolsText, LANE_WEIGHT, modelShort, payloadTier, visibleEdges,
  type DiagramEdge, type DiagramNode, type LaneId, type Lanes,
} from './diagramModel'
import type { Step } from './flowSteps'
import { Highlight } from './FlowEvidence'
import styles from './flow.module.css'

const seconds = (value: number) => fmtMs(value * 1000)
const exactN = (value: number) => value.toLocaleString('en-US')
/** Characters of the least width of a lane of weight 1: seven lanes in use still fit a drawer on a 1440 px screen. */
export const LANE_CH = 6
/** The least width of a diagram row: the time, the lanes, then how long the step took. */
/** The width a row of these lanes wants, in ch: the time column, the lanes by their weights, the step's time. */
export const diagramChars = (lanes: Lanes) => Math.round(8 + lanes.weights.reduce((total, weight) => total + weight, 0) * LANE_CH + 15)
/** A row's width: what it wants, never wider than the drawer. With many lanes they narrow and their text is cut (the
 * whole text is on hover) rather than the last lanes, often the Subagents lane that acts, running out of sight. */
export const diagramWidth = (lanes: Lanes) => `min(${diagramChars(lanes)}ch, 100%)`

/** What a row, a box and an arrow of the diagram are, in one line above it. */
export const DIAGRAM_CAPTION = 'Time goes down, one row per step. A box hangs on the line of who did it and says what was done; ' +
  'an arrow goes from who acted to what it called. The model\'s box is how long its request took and the context it read; ' +
  'the model is named on an arrow where it changes; a reply is the mark at the end of the model\'s box. A call writes its time when it took a second or more.'

export function DiagramCaption() {
  return <div class={styles.dCaption} data-diagram-caption>
    <p>{DIAGRAM_CAPTION}</p>
    <p class={styles.dLegend} title="Widths use a logarithmic scale from 1.25 to 5 pixels. Each lane sums only reported sizes.">
      <span><b aria-hidden="true">──►</b> Call (width = sent bytes)</span>
      <span><b aria-hidden="true">◄──</b> Return (width = returned bytes)</span>
      <span class={styles.dHeavyKey} title="16,384 reported bytes or more">Amber ≥16 KiB</span>
      <span class={styles.dFailedKey}>Red: failed</span>
      <span>Dashed return: size not reported</span>
    </p>
  </div>
}

/** What the reader can do to the lanes from the head of the diagram. */
export interface LaneControls {
  /** The lanes the reader hid, in lane order. */
  hidden: readonly LaneId[]
  /** The reader changed a width. */
  resized: boolean
  resize: (lane: LaneId, weight: number) => void
  hide: (lane: LaneId, hide: boolean) => void
  reset: () => void
}

/** How much one press of an arrow key widens or narrows a lane, in shares of the row. */
const KEY_STEP = 0.2

function LaneResizer(props: { lane: LaneId; weight: number; resize: (lane: LaneId, weight: number) => void }) {
  return <span role="separator" tabindex={0} class={styles.resizer} data-lane-resize={props.lane} aria-orientation="vertical"
    aria-label={`Resize lane ${laneText[props.lane].name}`} aria-valuemin={LANE_WEIGHT.min} aria-valuemax={LANE_WEIGHT.max} aria-valuenow={props.weight}
    title={`Resize lane ${laneText[props.lane].name}: drag, or press the left and right arrow keys`}
    onPointerDown={event => {
      const handle = event.currentTarget
      const head = handle.parentElement
      const px = head?.getBoundingClientRect().width || 0
      // Pixels per share of the row, from the lane as drawn now; a lane not laid out (no width) counts 50 px a share.
      const perShare = px > 0 && props.weight > 0 ? px / props.weight : 50
      const startX = event.clientX, start = props.weight
      handle.setPointerCapture?.(event.pointerId)
      const move = (next: PointerEvent) => props.resize(props.lane, start + (next.clientX - startX) / perShare)
      const up = () => { handle.removeEventListener('pointermove', move); handle.removeEventListener('pointerup', up) }
      handle.addEventListener('pointermove', move)
      handle.addEventListener('pointerup', up)
      event.preventDefault()
      event.stopPropagation()
    }}
    onKeyDown={event => {
      const delta = event.key === 'ArrowLeft' ? -KEY_STEP : event.key === 'ArrowRight' ? KEY_STEP : 0
      if (!delta) return
      event.preventDefault()
      event.stopPropagation()
      props.resize(props.lane, props.weight + delta * (event.shiftKey ? 3 : 1))
    }} />
}

/** The head of one lane: its name, what a box in it is (the Other lane: which tools it holds), hide and resize. */
function LaneHead(props: { lane: LaneId; weight: number; lanes: Lanes; controls?: LaneControls }) {
  const text = () => laneText[props.lane]
  const tools = () => props.lanes.tools?.[props.lane]
  const named = () => laneToolsText(tools(), fmtN)
  // What remains in Other is named in its head: a reader sees which tools have no kind, not a bare "other".
  const small = () => props.lane === 'other' && tools()?.length ? laneToolsText(tools(), fmtN, 3) : text().what
  const only = () => props.lanes.ids.length <= 1
  return <span class={styles.dLaneHead} data-lane-head={props.lane}
    title={`${text().name}: ${text().what}.${named() ? ` Tools here: ${named()}.` : ''} An arrow goes from the lane that acted to the lane it called.`}>
    <strong><i class={styles.swatch} data-work={props.lane} />{text().name}</strong>
    <small>{small()}</small>
    <Show when={props.controls}>{controls => <>
      <button type="button" class={styles.laneHide} data-lane-hide={props.lane} disabled={only()}
        aria-label={`Hide lane ${text().name}`} title={only() ? 'The last lane cannot be hidden' : `Hide lane ${text().name}; show it again from the lanes menu under Time`}
        onClick={event => { event.stopPropagation(); controls().hide(props.lane, true) }}><Icon glyph="eyeOff" small /></button>
      <LaneResizer lane={props.lane} weight={props.weight} resize={controls().resize} />
    </>}</Show>
  </span>
}

/** The head of the diagram: each lane by name, with what a box in it is, and how long the step took at the end of a row. */
/** *day*: the day every loaded step falls on, named in the Time header; undefined when the steps span days, and each row
 * then shows its day in a wider Time column. */
export function DiagramHead(props: { lanes: Lanes; scales: Scales; controls?: LaneControls; day?: string }) {
  const menu = () => {
    const controls = props.controls
    if (!controls) return []
    return [
      ...controls.hidden.map(lane => ({ id: lane, label: `Show ${laneText[lane].name}`, onSelect: () => controls.hide(lane, false) })),
      ...controls.hidden.length > 1 ? [{ id: '#all', label: 'Show all lanes', onSelect: () => { for (const lane of controls.hidden) controls.hide(lane, false) } }] : [],
      ...controls.resized ? [{ id: '#widths', label: 'Reset lane widths', onSelect: () => controls.reset() }] : [],
    ]
  }
  return <div class={styles.dHead} data-diagram-head data-days={props.day ? undefined : 'many'} style={{ 'min-inline-size': diagramWidth(props.lanes) }}>
    <span class={styles.dHeadCell} title={props.day ? `When the step was recorded, on ${props.day}. Time goes down the page.`
      : 'When the step was recorded: the loaded steps span more than one day, so each row names its day. Time goes down the page.'}>
      <strong>{props.day ? `Time · ${props.day}` : 'Time'}</strong>
      <Show when={menu().length}>
        <span class={styles.laneMenu} data-lane-menu>
          <Menu label={props.controls!.hidden.length ? `${props.controls!.hidden.length} hidden` : 'Lanes'} items={menu()} />
        </span>
      </Show>
    </span>
    <span class={styles.dLanes} style={{ 'grid-template-columns': laneColumns(props.lanes) }}>
      <For each={props.lanes.ids}>{(lane, index) =>
        <LaneHead lane={lane} weight={props.lanes.weights[index()]} lanes={props.lanes} controls={props.controls} />
      }</For>
    </span>
    <span class={styles.dHeadCell} title={`How long the whole step took, from its request to its last result. The bar is full at ${seconds(props.scales.time.cap)}; a longer step is cut.`}>
      <strong>Step took</strong><small>bar full at {seconds(props.scales.time.cap)}</small></span>
  </div>
}

/** A call shorter than this, in ms, does not write its time in its box: only the calls that took time say so. */
const TIME_WRITTEN_MS = 1000
const notableReturn = (bytes?: number) => bytes != null && bytes >= 4_096

/** "Context 182,345 tokens: input 2 · cache read 180,000 · cache write 2,343". */
function contextTitle(context: NonNullable<DiagramNode['context']>) {
  const parts = [context.input != null ? `input ${exactN(context.input)}` : '', context.cacheRead != null ? `cache read ${exactN(context.cacheRead)}` : '',
    context.cacheWrite != null ? `cache write ${exactN(context.cacheWrite)}` : ''].filter(Boolean)
  return `context ${exactN(context.total)} tokens${parts.length ? ` (${parts.join(' · ')})` : ''}`
}

const replyTitle = (reply: string) => reply ? `Reply: ${reply}` : 'The model answered here; the text of its reply is not stored.'

function Box(props: { node: DiagramNode; edge?: DiagramEdge; side?: 'start' | 'end'; wide: boolean }) {
  const exact = () => props.node.ms != null ? fmtMs(props.node.ms) : ''
  // The model's box is its time and its context; a call's box is what it did, and its time when that is worth reading.
  const took = () => props.node.ms != null && (props.node.role === 'actor' || props.node.ms >= TIME_WRITTEN_MS) ? exact() : ''
  const context = () => props.node.context
  const returned = () => props.edge?.returnedBytes
  const reported = () => props.edge?.sentBytes != null || returned() != null
  const text = () => props.node.text || (props.node.role === 'actor' && props.node.lane === 'model' && !took() && !context() && !props.node.model ? 'request' : '')
  const title = () => [laneText[props.node.lane].name, props.node.model && `model ${props.node.model}`, props.node.text, exact() && `took ${exact()}`,
    context() && contextTitle(context()!), returned() != null && `${exactN(returned()!)} bytes returned`,
    props.node.failed ? 'failed' : '', props.node.reply != null ? replyTitle(props.node.reply) : ''].filter(Boolean).join(' · ')
  return <span class={styles.dNode} data-node={props.node.lane} data-work={props.node.lane} data-role={props.node.role}
    data-arrow={props.side} data-failed={props.node.failed ? 'true' : undefined} aria-label={title()}
    title={(props.node.lane === 'read' && !reported()) || (props.node.lane === 'model' && props.node.role === 'actor') ? title() : undefined}
    data-wide={props.wide || undefined}>
    <Show when={props.node.failed}><Icon glyph="warn" small /></Show>
    <Show when={props.node.lane === 'skill'}><i class={styles.diamond} /></Show>
    <Show when={props.node.model}>{model => <span class={styles.dModel} data-model title={`Model ${model()}`}>{modelShort(model())}</span>}</Show>
    <Show when={text()}><span class={styles.dText}><Highlight text={text()} /></span></Show>
    <Show when={took()}><span class={styles.dTook}>{took()}</span></Show>
    <Show when={notableReturn(returned())}>
      <span class={styles.dPayload} data-return-size={payloadTier(returned())}>↓ {fmtBytes(returned())}</span>
    </Show>
    <Show when={context()}>{value => <span class={styles.dContext} data-context title={contextTitle(value())}>{fmtN(value().total)}</span>}</Show>
    <Show when={props.node.reply != null}>
      <span class={styles.dReply} data-reply role="img" aria-label="Reply" title={replyTitle(props.node.reply!)}><Icon glyph="reply" small /></span>
    </Show>
  </span>
}

/** A box with nothing to say (the model's end of an arrow to a subagent) is a dot on the lane's line. */
const empty = (node: DiagramNode) => !node.text && node.ms == null && !node.context && node.reply == null && !node.model && !(node.role === 'actor' && node.lane === 'model')

/** "Commands: git status, took 1.3 s": a box of a hidden lane, for the row's mark. */
const hiddenText = (node: DiagramNode) => `${laneText[node.lane].name}: ${[node.text, node.ms != null ? `took ${fmtMs(node.ms)}` : ''].filter(Boolean).join(', ')}`

/**
 * One step of the diagram, inside its row: a box in the lane of each actor, an arrow from the one that acted to what
 * it called (the model named on it where it changes), then how long the step took.
 */
export function DiagramStep(props: { step: Step; lanes: Lanes; scopeAgent: string; scales: Scales; memory?: JSX.Element }) {
  const drawn = createMemo(() => keepModelNames(diagramOf(props.step, props.scopeAgent), props.lanes.ids))
  const segments = createMemo(() => visibleEdges(drawn().edges, props.lanes))
  const took = createMemo(() => timingOf(props.step).span)
  const hidden = createMemo(() => hiddenNodes(drawn(), props.lanes))
  const bar = () => barShare(took(), props.scales.time)
  // The last box of the row: nothing comes after it, so it may use the lanes after its own.
  const lastLane = createMemo(() => Math.max(-1, ...drawn().nodes.map(node => props.lanes.ids.indexOf(node.lane))))
  const edgeTo = (lane: LaneId) => drawn().edges.find(edge => edge.to === lane)
  const cellColumns = (lane: LaneId, index: number) => {
    if (index === lastLane()) return `${index + 1} / -1`
    if (!notableReturn(edgeTo(lane)?.returnedBytes)) return index + 1
    // Let the tool name and size use empty lanes, but stop before the next box (or actor dot).
    const next = props.lanes.ids.findIndex((id, i) => i > index && drawn().nodes.some(node => node.lane === id))
    return `${index + 1} / ${next + 1}`
  }
  // The arrow into a lane that names its model, and the side of the box it comes from.
  const modelOn = (lane: LaneId) => {
    const edge = drawn().edges.find(item => item.to === lane && item.model && props.lanes.ids.includes(item.from))
    return edge && { model: edge.model!, side: props.lanes.ids.indexOf(edge.from) > props.lanes.ids.indexOf(lane) ? 'end' : 'start' }
  }
  return <>
    <span class={styles.dLanes} style={{ 'grid-template-columns': laneColumns(props.lanes) }}>
      <For each={props.lanes.ids}>{(lane, index) =>
        <span class={styles.dCell} style={{ 'grid-column': cellColumns(lane, index()), '--box-anchor': `--flow-${lane}` }}>
          <Show when={modelOn(lane)}>{on =>
            <span class={styles.dModel} data-edge-model data-side={on().side}
              title={`Model ${on().model}: the model that made this call`}>{modelShort(on().model)}</span>}</Show>
          <For each={drawn().nodes.filter(node => node.lane === lane)}>{node =>
            <Show when={!empty(node)} fallback={<i class={styles.dDot} data-arrow={arrowSide(node, drawn().edges, props.lanes.ids)} />}>
              <Box node={node} edge={edgeTo(lane)} side={arrowSide(node, drawn().edges, props.lanes.ids)}
                wide={index() === lastLane()} /></Show>}</For>
        </span>
      }</For>
      <For each={segments()}>{edge =>
        <span class={styles.dEdge} data-edge data-dir={edge.dir} data-dual={edge.hasReturn || undefined}
          data-sent={payloadTier(edge.sentBytes)} data-return={edge.returnTier} data-failed={edge.failed || undefined} aria-hidden="true"
          style={{ 'grid-column': `${edge.first + 1} / ${edge.last + 2}`, '--first-box': `--flow-${props.lanes.ids[edge.first]}`,
            '--last-box': `--flow-${props.lanes.ids[edge.last]}`, '--sent-w': `${edge.sentWidth}px`, '--ret-w': `${edge.returnWidth}px` }}>
          <i class={styles.dCall} />
          <Show when={edge.hasReturn}><i class={styles.dReturn} /></Show>
        </span>}</For>
    </span>
    <span class={styles.dTime} data-memory-step={props.memory ? 'true' : undefined}
      title={took() == null ? 'The source did not report how long this step took.' : `From the start of the step to its last result: ${seconds(took()!)}`}>
      {/* A step that updated a memory file says so in place of its time bar: the time stays as a number. */}
      {props.memory}
      <Show when={hidden().length}>
        <span class={styles.dHiddenMark} data-hidden-calls title={`In hidden lanes, counted in this step's time: ${hidden().map(hiddenText).join('; ')}`}>
          <Icon glyph="eyeOff" small /></span>
      </Show>
      <span class={styles.barTrack}><Show when={bar()}>{value =>
        <span class={styles.fill} data-cut={value().cut ? 'true' : undefined} style={{ 'inline-size': barLength(value().share) }} />}</Show></span>
      <span class={styles.value}>{took() == null ? '' : seconds(took()!)}</span>
    </span>
  </>
}
