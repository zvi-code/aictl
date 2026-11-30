import { createMemo, For, Show } from 'solid-js'
import { fmtMs } from '../design/format'
import { Icon } from '../ui/Icon'
import { barLength, barShare, timingOf, type Scales } from './chartModel'
import { arrowSide, diagramOf, edgeSpan, laneColumns, laneText, roomFrom, type DiagramNode, type Lanes } from './diagramModel'
import type { Step } from './flowSteps'
import styles from './flow.module.css'

const seconds = (value: number) => fmtMs(value * 1000)
/** The least width of a diagram row: the time, the lanes, then what the step cost. */
export const diagramWidth = (lanes: Lanes) => `${Math.round(8 + lanes.weights.reduce((total, weight) => total + weight, 0) * 7 + 13)}ch`

/** What a row, a box and an arrow of the diagram are, in one line above it. */
export const DIAGRAM_CAPTION = 'Time goes down, one row per step. A box hangs on the line of who did it and says what was done; ' +
  'an arrow goes from who acted to what it called or answered. The model\'s box is how long it took to reply; a call writes its time when it took a second or more.'

/** The head of the diagram: each lane by name, with what a box in it is, and how long the step took at the end of a row. */
export function DiagramHead(props: { lanes: Lanes; scales: Scales }) {
  return <div class={styles.dHead} data-diagram-head style={{ 'min-inline-size': diagramWidth(props.lanes) }}>
    <span class={styles.dHeadCell} title="When the step was recorded. Time goes down the page.">Time</span>
    <span class={styles.dLanes} style={{ 'grid-template-columns': laneColumns(props.lanes) }}>
      <For each={props.lanes.ids}>{lane =>
        <span class={styles.dLaneHead} data-lane-head={lane}
          title={`${laneText[lane].name}: ${laneText[lane].what}. An arrow goes from the lane that acted to the lane it called or answered.`}>
          <strong><i class={styles.swatch} data-work={lane} />{laneText[lane].name}</strong>
          <small>{laneText[lane].what}</small>
        </span>
      }</For>
    </span>
    <span class={styles.dHeadCell} title={`How long the whole step took, from its request to its last result. The bar is full at ${seconds(props.scales.time.cap)}; a longer step is cut.`}>
      <strong>Step took</strong><small>bar full at {seconds(props.scales.time.cap)}</small></span>
  </div>
}

/** A call shorter than this, in ms, does not write its time in its box: only the calls that took time say so. */
const TIME_WRITTEN_MS = 1000

function Box(props: { node: DiagramNode; side?: 'start' | 'end'; room?: number }) {
  const exact = () => props.node.ms != null ? fmtMs(props.node.ms) : ''
  // The model's box is its time; a call's box is what it did, and its time when that is worth reading.
  const took = () => props.node.ms != null && (props.node.role === 'actor' || props.node.ms >= TIME_WRITTEN_MS) ? exact() : ''
  const text = () => props.node.text || (props.node.role === 'actor' && props.node.lane === 'model' && !took() ? 'request' : '')
  const title = () => [laneText[props.node.lane].name, props.node.text, exact() && `took ${exact()}`, props.node.failed ? 'failed' : ''].filter(Boolean).join(' · ')
  return <span class={styles.dNode} data-node={props.node.lane} data-work={props.node.lane} data-role={props.node.role}
    data-arrow={props.side} data-failed={props.node.failed ? 'true' : undefined} title={title()}
    data-wide={props.room ? 'true' : undefined} style={props.room ? { '--room': `${props.room}` } : undefined}>
    <Show when={props.node.failed}><Icon glyph="warn" small /></Show>
    <Show when={props.node.lane === 'skill'}><i class={styles.diamond} /></Show>
    <Show when={text()}><span class={styles.dText}>{text()}</span></Show>
    <Show when={took()}><span class={styles.dTook}>{took()}</span></Show>
  </span>
}

/** A box with nothing to say (the model's end of an arrow from the person) is a dot on the lane's line. */
const empty = (node: DiagramNode) => !node.text && node.ms == null && !(node.role === 'actor' && node.lane === 'model')

/**
 * One step of the diagram, inside its row: a box in the lane of each actor, an arrow from the one that acted to what
 * it called or answered, then how long the step took, the context it read and what it cost.
 */
export function DiagramStep(props: { step: Step; lanes: Lanes; scopeAgent: string; scales: Scales }) {
  const drawn = createMemo(() => diagramOf(props.step, props.scopeAgent))
  const span = createMemo(() => edgeSpan(drawn().edges, props.lanes))
  const took = createMemo(() => timingOf(props.step).span)
  const bar = () => barShare(took(), props.scales.time)
  // The last box of the row: nothing comes after it, so it may use the lanes after its own.
  const lastLane = createMemo(() => Math.max(-1, ...drawn().nodes.filter(node => !empty(node)).map(node => props.lanes.ids.indexOf(node.lane))))
  return <>
    <span class={styles.dLanes} style={{ 'grid-template-columns': laneColumns(props.lanes) }}>
      <For each={props.lanes.ids}>{(lane, index) =>
        <span class={styles.dCell} style={{ 'grid-column': index() + 1 }}>
          <For each={drawn().nodes.filter(node => node.lane === lane)}>{node =>
            <Show when={!empty(node)} fallback={<i class={styles.dDot} data-arrow={arrowSide(node, drawn().edges, props.lanes.ids)} />}>
              <Box node={node} side={arrowSide(node, drawn().edges, props.lanes.ids)}
                room={index() === lastLane() ? roomFrom(props.lanes, index()) : undefined} /></Show>}</For>
        </span>
      }</For>
      <Show when={span()}>{line =>
        <i class={styles.dEdge} data-edge style={{ 'grid-column': `${line().first + 1} / ${line().last + 1}` }} />}</Show>
    </span>
    <span class={styles.dTime} title={took() == null ? 'The source did not report how long this step took.' : `From the start of the step to its last result: ${seconds(took()!)}`}>
      <span class={styles.barTrack}><Show when={bar()}>{value =>
        <span class={styles.fill} data-cut={value().cut ? 'true' : undefined} style={{ 'inline-size': barLength(value().share) }} />}</Show></span>
      <span class={styles.value}>{took() == null ? '' : seconds(took()!)}</span>
    </span>
  </>
}
