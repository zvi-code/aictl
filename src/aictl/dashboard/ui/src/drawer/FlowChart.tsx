import { createEffect, createMemo, createSignal, For, Match, onCleanup, Show, Switch, untrack } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { fmtBytes, fmtMs, fmtN, fmtUsd } from '../design/format'
import { Icon } from '../ui/Icon'
import { fullTime, rowTime } from './flowModel'
import {
  aliveAt, barLength, barShare, resultOf, rowOffsets, rowRange, ROW_PX, segmentTitle, stepContext, stepHeadline, timingOf, workLabels,
  type ChartRow, type Run, type Scale, type Scales, type Segment, type Tracks, type TurnFacts,
} from './chartModel'
import { GapRow, MemoryChip, memoryAria, SpanRow, StepPreview, stepColor, stepKindLabels, type GapRowData, type Hover, type SpanRowData } from './FlowParts'
import type { MemoryMark } from './memoryMarks'
import { skillTitle, stepTitle, type Step } from './flowSteps'
import { columnGrid, type Column } from './flowWidths'
import { DiagramHead, DiagramStep, diagramWidth, type LaneControls } from './FlowDiagram'
import { diagramOf, emptyLanePrefs, hideLane, readLanePrefs, resizeLane, shownLanes, writeLanePrefs, type LanePrefs, type Lanes } from './diagramModel'
import styles from './flow.module.css'
import { Highlight, Outcomes, ThinkingStripe, useFlowReading } from './FlowEvidence'
import { changesOf, showThinking } from './flowEvidenceModel'

/** One column of the chart: what it shows, its default width, and what its header says on hover. */
export interface ChartColumn extends Column { name: string; label: string; title: string; fixed?: boolean }

/** Px per agent track. */
export const TRACK_PX = 7

const pct = (value: number) => `${+(Math.min(1, Math.max(0, value)) * 100).toFixed(3)}%`
const capText = (scale: Scale, format: (value: number) => string) => scale.cut
  ? `The full width is ${format(scale.cap)}, the ${Math.round((scale.quantile ?? 1) * 100)}th percentile of the loaded steps; longer ones (up to ${format(scale.max)}) are drawn full and cut, with their value beside them.`
  : `Linear: the full width is ${format(scale.cap)}, the largest value loaded.`
const seconds = (value: number) => fmtMs(value * 1000)

/** The columns of the chart for these scales; the agent column only when more than one agent ran. */
export function chartColumns(scales: Scales, tracks: number): ChartColumn[] {
  return [
    { id: 'time', name: 'Time', width: 8, min: 8, max: 12, label: 'Time', title: 'When the step was recorded: a model round when its reply arrived (its bar starts when the request was sent), any other step at its time. Hover a row for both.' },
    ...tracks > 1 ? [{ id: 'agents', name: 'Agents', width: Math.ceil((tracks * TRACK_PX + 10) / 7), fixed: true, label: '', title:
      'Agents: the main agent on the first track, each subagent on its own track from its first step to its handback. A dot marks the agent of the row.' }] : [],
    { id: 'step', name: 'Step', width: 34, min: 12, flex: true, label: 'Step', title: 'What the step did: the skills it used, the program and its first argument, the tool and what it worked on, the prompt, or the reply. The square is the kind of work, in the colours of the map above.' },
    { id: 'duration', name: 'Took', width: 22, min: 12, label: `Took ≤ ${seconds(scales.time.cap)}`, title:
      `Who had the clock in this step: first the wait for the model's reply, then each tool call from its start, in the colour of its kind; calls that overlap take a line each. ${capText(scales.time, seconds)}` },
    { id: 'context', name: 'Context', width: 13, label: `Context ≤ ${fmtN(scales.context.cap)}`, title:
      `Context: the tokens the model read for the request (input, cache read and cache write), or what a compaction left. The dark end of a bar is what this request added since the request before it. ${capText(scales.context, fmtN)}` },
    { id: 'output', name: 'Output', width: 10, label: 'Output', title: `Output tokens the model wrote. ${capText(scales.output, fmtN)}` },
    { id: 'result', name: 'Result', width: 10, label: 'Result', title: `Size of what the tool calls returned, in bytes. ${capText(scales.result, fmtBytes)}` },
    { id: 'cost', name: 'Cost', width: 7, label: 'Cost', title: 'Cost of the request in US dollars, as priced by aictl from the token counts.' },
  ]
}

/** A bar to a column's scale; a dashed box when the value was not reported (never a zero-length bar). */
function Bar(props: { value: number | null | undefined; scale: Scale; text: string; title: string; mark?: number; missing?: string; added?: number }) {
  const share = () => barShare(props.value, props.scale)
  const before = () => props.added && props.value != null ? barShare(props.value - props.added, props.scale) : undefined
  // An unreported value is said in words across the cell, never drawn as a bar of any length.
  return <Show when={share()} fallback={<span class={styles.cellBar} title={props.missing ? 'The source did not report this value; it is not zero.' : props.title}>
    <span class={styles.value} data-missing="true">{props.missing ?? ''}</span></span>}>{bar =>
    <span class={styles.cellBar} title={props.title}>
      <span class={styles.barTrack}>
        <span class={styles.fill} data-cut={bar().cut ? 'true' : undefined} style={{ 'inline-size': barLength(bar().share) }} />
        <Show when={before()}>{old => <span class={styles.fillAdded} data-added
          style={{ 'inset-inline-start': pct(old().share), 'inline-size': barLength(Math.max(0, bar().share - old().share)) }} />}</Show>
        <Show when={props.mark != null && barShare(props.mark, props.scale)}>{mark =>
          <span class={styles.tick} style={{ 'inset-inline-start': pct(mark().share) }} />}</Show>
      </span>
      <span class={styles.value}>{props.text}</span>
    </span>}</Show>
}

function TimeBars(props: { step: Step; scale: Scale }) {
  const timing = createMemo(() => timingOf(props.step))
  const lines = () => Math.min(4, timing().lines)
  const position = (segment: Segment): JSX.CSSProperties => {
    const left = Math.min(1, segment.from / props.scale.cap)
    const share = segment.to == null ? 0 : Math.max(0, Math.min(1 - left, (segment.to - segment.from) / props.scale.cap))
    // The reply comes before the calls it asks for, never beside them: it takes the whole height; parallel calls share it.
    const whole = segment.event.type === 'api_call' || lines() === 1
    const line = Math.min(lines() - 1, segment.line)
    return { 'inset-inline-start': pct(left), 'inline-size': segment.to == null ? undefined : barLength(share),
      'inset-block-start': whole ? '0%' : pct(line / lines()), 'block-size': whole ? '100%' : pct(1 / lines()) }
  }
  const total = () => timing().span
  const text = () => total() == null ? (timing().segments.length ? 'not reported' : '') : seconds(total()!)
  return <span class={styles.cellBar}>
    <span class={styles.barTrack} data-lines={lines()}>
      <For each={timing().segments}>{segment =>
        <span class={segment.to == null ? styles.segMissing : styles.seg} data-work={segment.work} data-failed={segment.failed ? 'true' : undefined}
          style={position(segment)} title={segmentTitle(segment, { ms: fmtMs })} />
      }</For>
      <Show when={total() != null && total()! > props.scale.cap}><span class={styles.cut} title={`Cut: ${seconds(total()!)}, longer than the scale`} /></Show>
    </span>
    <span class={styles.value} data-missing={total() == null ? 'true' : undefined}
      title={total() == null ? 'The source did not report how long this step took.' : `From the start of the step to its last result: ${seconds(total()!)}${timing().lines > 1 ? `; ${timing().lines} calls overlapped at most` : ''}`}>{text()}</span>
  </span>
}

function Tracks(props: { tracks: Tracks; step: Step; scopeAgent: string }) {
  const own = () => props.tracks.of.get(props.step.agent === props.scopeAgent ? '' : props.step.agent)
  const alive = createMemo(() => aliveAt(props.tracks, props.step.ts))
  const edge = () => props.step.kind === 'agent' ? 'start' : props.step.kind === 'agent_end' ? 'end' : undefined
  return <span class={styles.tracks} aria-hidden="true">
    <For each={alive()}>{track =>
      <span class={styles.track} data-edge={track === own() ? edge() : undefined} style={{ 'inset-inline-start': `${track * TRACK_PX + 4}px` }} />
    }</For>
    <Show when={own() != null}><span class={styles.trackDot} data-main={own() === 0 ? 'true' : undefined} style={{ 'inset-inline-start': `${own()! * TRACK_PX + 4}px` }} /></Show>
  </span>
}

/** How many skills of one step a row names before "+2". */
const SKILLS_SHOWN = 3

/** The skills a step used, each a chip in the colour kept for skills; its hover lists every record of the use. */
function SkillChips(props: { step: Step }) {
  return <>
    <For each={props.step.skills.slice(0, SKILLS_SHOWN)}>{use =>
      <span class={styles.skillChip} data-skill data-failed={use.failed ? 'true' : undefined} title={skillTitle(use)}><i class={styles.diamond} />{use.name}</span>
    }</For>
    <Show when={props.step.skills.length > SKILLS_SHOWN}>
      <span class={styles.keyCount} title={props.step.skills.slice(SKILLS_SHOWN).map(use => use.name).join(', ')}>+{props.step.skills.length - SKILLS_SHOWN}</span>
    </Show>
  </>
}

/** What the row says it did: a swatch of its kind of work, the skills it used, its title, and whether it failed, repeated or retried. */
function StepCell(props: { step: Step; repeat?: { count: number; retry: boolean }; memory?: readonly MemoryMark[] }) {
  const headline = createMemo(() => stepHeadline(props.step))
  return <span class={styles.stepCell} data-work={headline().work}>
    <span class={styles.swatch} data-work={headline().work} title={workLabels[headline().work]} />
    <Show when={props.step.failed}><span class={styles.failMark} role="img" aria-label="Failed" title="A call or the request of this step failed"><Icon glyph="warn" small /></span></Show>
    <Show when={props.repeat}>{repeat =>
      <span class={styles.repeat} title={repeat().retry ? 'Retry: the same calls as the step before, which failed'
        : `Repeat ${repeat().count}: the same calls with the same arguments as the step before`}>{repeat().retry ? 'retry' : `↻${repeat().count}`}</span>}</Show>
    <Show when={props.step.modelChanged}><span class={styles.modelLabel} data-changed="true" title={`Model changed to ${props.step.model}`}>{props.step.model}</span></Show>
    <SkillChips step={props.step} />
    <Show when={props.memory}>{marks => <MemoryChip marks={marks()} />}</Show>
    <span class={styles.headline}><Highlight text={headline().text} /></span>
    <Show when={headline().detail}><span class={styles.headDetail}><Highlight text={headline().detail} /></span></Show>
  </span>
}

const count = (value: number, one: string, many: string) => `${fmtN(value)} ${value === 1 ? one : many}`
/** "9 min 58 s · 27 requests · context up to 182 k · 121 tool calls · 5 skills · 2 failed · $8.20": what one turn did. */
export function turnText(facts: TurnFacts) {
  return [seconds(facts.seconds), count(facts.requests, 'request', 'requests'), facts.context != null ? `context up to ${fmtN(facts.context)}` : '',
    count(facts.tools, 'tool call', 'tool calls'),
    facts.skills ? count(facts.skills, 'skill', 'skills') : '', facts.failed ? `${fmtN(facts.failed)} failed` : '',
    facts.cost == null ? '' : facts.cost < 0.01 ? '<$0.01' : fmtUsd(facts.cost)].filter(Boolean).join(' · ')
}

/** The longest prompt text a turn's row holds: two lines of the widest drawer. The step panel has all of it. */
const TURN_PROMPT_CHARS = 600
/** The prompt of a turn as its row shows it: the text on one line, its line breaks as spaces; else its first line. */
export function turnPrompt(step: Step) {
  const text = step.lead.redacted ? '' : (step.lead.message || step.lead.preview || '').replace(/\s+/g, ' ').trim()
  return text ? (text.length > TURN_PROMPT_CHARS ? `${text.slice(0, TURN_PROMPT_CHARS - 1)}…` : text) : stepTitle(step)
}

const costText = (step: Step) => step.call ? step.call.cost_usd == null ? '' : step.call.cost_usd < 0.01 ? '<$0.01' : fmtUsd(step.call.cost_usd) : ''

function stepCell(id: string, step: Step, props: ChartProps) {
  switch (id) {
    case 'time': return <time class={styles.clock} title={step.call?.duration_ms ? `Request sent ${fullTime(step.start)}, reply ${fullTime(step.call.ts)}` : `At ${fullTime(step.ts)}`}>{rowTime(step.ts, props.day)}</time>
    case 'agents': return <Tracks tracks={props.tracks} step={step} scopeAgent={props.scopeAgent} />
    case 'step': return <StepCell step={step} repeat={props.repeats.get(step.id)} memory={props.memory?.get(step.id)} />
    case 'duration': return <TimeBars step={step} scale={props.scales.time} />
    case 'context': {
      const value = stepContext(step)
      const compaction = step.kind === 'compaction'
      const added = props.growth?.get(step.id)
      return <Bar value={value} scale={props.scales.context} mark={compaction ? step.lead.before_tokens ?? undefined : undefined} added={added}
        text={compaction && step.lead.before_tokens != null ? `↓${fmtN(value)}` : fmtN(value)}
        title={value == null ? '' : compaction ? `Compacted from ${fmtN(step.lead.before_tokens)} to ${fmtN(value)} tokens`
          : `Context ${value.toLocaleString('en-US')} tokens${added ? `; ${added.toLocaleString('en-US')} more than the request before it` : ''}`}
        missing={step.call && value == null ? 'not reported' : undefined} />
    }
    case 'output': {
      const value = step.call?.tokens?.output
      return <Bar value={value} scale={props.scales.output} text={fmtN(value)} title={value == null ? '' : `Output ${value.toLocaleString('en-US')} tokens`}
        missing={step.call && value == null ? 'not reported' : undefined} />
    }
    case 'result': {
      const result = resultOf(step)
      const partial = result.reported && result.reported < result.calls ? ` (${result.reported} of ${result.calls} calls reported a size)` : ''
      return <Bar value={result.bytes} scale={props.scales.result} text={`${fmtBytes(result.bytes)}${partial ? '*' : ''}`}
        title={result.bytes == null ? '' : `Results returned: ${result.bytes.toLocaleString('en-US')} bytes${partial}`}
        missing={result.calls && result.bytes == null ? 'not reported' : undefined} />
    }
    case 'cost': return <span class={styles.cost} title={step.call ? step.call.cost_usd == null ? 'Not priced' : `$${step.call.cost_usd}` : ''}>{costText(step)}</span>
    default: return <span />
  }
}

/** The memory updates of the steps of a collapsed run, in their order. */
const runMemory = (run: Run, props: ChartProps) => {
  const marks = run.steps.flatMap(step => props.memory?.get(step.id) ?? [])
  return marks.length ? marks : undefined
}

function runCell(id: string, run: Run, props: ChartProps) {
  const sum = (read: (step: Step) => number | undefined) => {
    const values = run.steps.map(read).filter((value): value is number => value != null)
    return values.length ? values.reduce((total, value) => total + value, 0) : undefined
  }
  switch (id) {
    case 'time': return <time class={styles.clock} title={`From ${fullTime(run.steps[0].start)}`}>{rowTime(run.steps[0].ts, props.day)}</time>
    case 'agents': return <Tracks tracks={props.tracks} step={run.steps[0]} scopeAgent={props.scopeAgent} />
    case 'step': return <span class={styles.stepCell}>
      <Icon glyph={run.expanded ? 'down' : 'chev'} small />
      <span class={styles.swatch} data-work={run.work} title={workLabels[run.work]} />
      <Show when={run.failed}><span class={styles.failMark} role="img" aria-label={`${run.failed} failed`} title={`${run.failed} of ${run.steps.length} steps failed`}><Icon glyph="warn" small /></span></Show>
      <Show when={runMemory(run, props)}>{marks => <MemoryChip marks={marks()} />}</Show>
      <span class={styles.headline}>{run.title}</span></span>
    case 'duration': {
      const total = sum(step => timingOf(step).span)
      return <Bar value={total} scale={props.scales.time} text={seconds(total ?? 0)} title={`Summed time of ${run.steps.length} steps`} missing="not reported" />
    }
    case 'context': { const value = stepContext(run.steps.at(-1)!); return <Bar value={value} scale={props.scales.context} text={fmtN(value)} title="Context of the last step of the run" /> }
    case 'output': { const value = sum(step => step.call?.tokens?.output ?? undefined); return <Bar value={value} scale={props.scales.output} text={fmtN(value)} title="Summed output tokens of the run" /> }
    case 'result': { const value = sum(step => resultOf(step).bytes); return <Bar value={value} scale={props.scales.result} text={fmtBytes(value)} title="Summed result bytes of the run" /> }
    case 'cost': { const value = sum(step => step.call?.cost_usd ?? undefined); return <span class={styles.cost}>{value == null ? '' : fmtUsd(value)}</span> }
    default: return <span />
  }
}

type StepItem = Extract<ChartRow, { type: 'step' }>

/** One row of the chart: a pause, a subagent summary, a collapsed run, or a step. `lanes`: the diagram's lanes as drawn. */
function ChartLine(props: { row: ChartRow; chart: ChartProps; style: JSX.CSSProperties; lanes?: Lanes }) {
  const run = () => props.row.type === 'run' ? props.row : undefined
  const item = () => props.row.type === 'step' ? props.row : undefined
  return <Switch>
    <Match when={props.row.type === 'gap'}><GapRow row={props.row as GapRowData} /></Match>
    <Match when={props.row.type === 'span'}><SpanRow row={props.row as SpanRowData} toggle={props.chart.toggleSpan} /></Match>
    <Match when={run()}>{current => <RunLine run={current()} chart={props.chart} style={props.style} />}</Match>
    <Match when={item()}>{current => <StepLine item={current()} chart={props.chart} style={props.style} lanes={props.lanes} />}</Match>
  </Switch>
}

function RunLine(props: { run: Run; chart: ChartProps; style: JSX.CSSProperties }) {
  const run = () => props.run
  return <button type="button" class={styles.chartRow} data-step-row aria-expanded={run().expanded ? 'true' : 'false'}
    data-kind={run().failed ? 'error' : 'tool'} style={props.style}
    aria-label={`${run().title}: ${run().steps.length} similar steps from ${fullTime(run().steps[0].start)}${run().failed ? `, ${run().failed} failed` : ''}${memoryAria(runMemory(run(), props.chart))}; ${run().expanded ? 'collapse' : 'expand'}`}
    onClick={() => props.chart.toggleRun(run().id)}>
    <For each={props.chart.columns}>{column => runCell(column.id, run(), props.chart)}</For>
  </button>
}

function StepLine(props: { item: StepItem; chart: ChartProps; style: JSX.CSSProperties; lanes?: Lanes }) {
  const step = () => props.item.step
  const reading = useFlowReading()
  const turn = () => props.item.span ? undefined : props.chart.turns?.get(step().id)
  const memory = () => props.chart.memory?.get(step().id)
  // A prompt of the main agent starts a turn: its row spans the columns, with the prompt and what the turn did.
  return <Show when={turn()} fallback={<Show when={props.lanes} fallback={<StepColumns item={props.item} chart={props.chart} style={props.style} />}>
    {lanes => <DiagramLine item={props.item} chart={props.chart} lanes={lanes()} />}</Show>}>{facts =>
    <button type="button" class={styles.turnRow} data-step-row data-turn-row data-kind="prompt"
      aria-pressed={props.chart.selected === step().id ? 'true' : 'false'}
      aria-label={`Turn ${facts().turn ?? '(number not known)'} at ${fullTime(step().start)}, step ${step().n ?? ''}: ${stepTitle(step())}${memoryAria(memory())}. ${turnText(facts())}`}
      {...props.chart.hover.bind(() => <StepPreview step={step()} memory={memory()} />)} onClick={() => props.chart.select(step().id)}>
      <time class={styles.clock} title={fullTime(step().ts)}>{rowTime(step().ts, props.chart.day)}</time>
      <strong class={styles.turnNo} title={facts().turn == null ? 'The turns before the loaded ones could not be counted: Load all numbers them' : undefined}>Turn {facts().turn ?? '–'}</strong>
      {/* Two lines of the prompt; the whole text on hover, and a click opens the step panel with all of it. */}
      <span class={styles.turnPrompt} data-turn-prompt title={step().lead.redacted ? stepTitle(step()) : step().lead.message || step().lead.preview || stepTitle(step())}>
        <Highlight text={reading?.match && !step().lead.redacted ? step().lead.message || turnPrompt(step()) : turnPrompt(step())} limit={TURN_PROMPT_CHARS} /></span>
      <Show when={memory()}>{marks => <MemoryChip marks={marks()} />}</Show>
      <span class={styles.turnFacts} title={`What this turn did, counted over the loaded steps from this prompt to the next.${facts().context != null
        ? ` The largest context of a request of this agent in the turn: ${facts().context!.toLocaleString('en-US')} tokens.` : ''}`}>{turnText(facts())}</span>
    </button>}</Show>
}

function StepColumns(props: { item: StepItem; chart: ChartProps; style: JSX.CSSProperties }) {
  const step = () => props.item.step
  const request = () => step().call?.request_n
  const memory = () => props.chart.memory?.get(step().id)
  return <button type="button" class={styles.chartRow} data-step-row data-kind={stepColor(step())} data-span={props.item.span?.place}
    aria-pressed={props.chart.selected === step().id ? 'true' : 'false'} style={props.style}
    aria-label={`Step ${step().n ?? ''}${request() != null ? `, request ${request()}` : ''} at ${fullTime(step().start)}: ${stepKindLabels[step().kind]}${props.item.span ? `, subagent ${props.item.span.agent}` : ''}, ${stepTitle(step())}${memoryAria(memory())}`}
    {...props.chart.hover.bind(() => <StepPreview step={step()} memory={memory()} />)} onClick={() => props.chart.select(step().id)}>
    <For each={props.chart.columns}>{column => stepCell(column.id, step(), props.chart)}</For>
  </button>
}

/** A step of the diagram: the same row, selection and hover as the table, drawn as boxes in lanes with an arrow. */
function DiagramLine(props: { item: StepItem; chart: ChartProps; lanes: Lanes }) {
  const step = () => props.item.step
  const request = () => step().call?.request_n
  const memory = () => props.chart.memory?.get(step().id)
  return <button type="button" class={styles.dRow} data-step-row data-diagram-row data-kind={stepColor(step())} data-span={props.item.span?.place}
    data-days={props.chart.day ? undefined : 'many'}
    aria-pressed={props.chart.selected === step().id ? 'true' : 'false'} style={{ 'min-inline-size': diagramWidth(props.lanes) }}
    aria-label={`Step ${step().n ?? ''}${request() != null ? `, request ${request()}` : ''} at ${fullTime(step().start)}: ${stepKindLabels[step().kind]}${props.item.span ? `, subagent ${props.item.span.agent}` : ''}, ${stepTitle(step())}${memoryAria(memory())}`}
    {...props.chart.hover.bind(() => <StepPreview step={step()} memory={memory()} lanePayloads={diagramOf(step(), props.chart.scopeAgent).edges} />)}
    onClick={() => props.chart.select(step().id)}>
    <time class={styles.clock} title={fullTime(step().ts)}>{rowTime(step().ts, props.chart.day)}</time>
    <DiagramStep step={step()} lanes={props.lanes} scopeAgent={props.chart.scopeAgent} scales={props.chart.scales}
      memory={memory() && <MemoryChip marks={memory()!} />} />
  </button>
}

export interface ChartProps {
  rows: readonly ChartRow[]; columns: readonly ChartColumn[]; widths: Record<string, number>
  tracks: Tracks; scales: Scales; repeats: ReadonlyMap<string, { count: number; retry: boolean }>; scopeAgent: string
  /** What each turn did, by the id of its prompt's step: such a row spans the columns as the head of its turn. */
  turns?: ReadonlyMap<string, TurnFacts>
  /** What each request added to the context since the request before it, by step id. */
  growth?: ReadonlyMap<string, number>
  /** Draw the steps as a diagram of lanes and arrows (FlowDiagram), not as columns of numbers. */
  diagram?: { lanes: Lanes }
  /** The memory and instruction file updates of each step, by step id (memoryMarks). */
  memory?: ReadonlyMap<string, readonly MemoryMark[]>
  /** The day every loaded step falls on ("Dec 1"): the Time column's header names it and its rows show the clock
   * alone. Undefined when the steps span days: each row then shows its day. */
  day?: string
  selected?: string; select: (id: string) => void; hover: Hover; reveal?: { id: string }
  onStart: () => void; onRange: (first: number, last: number) => void; initial: (rows: readonly ChartRow[]) => number | undefined
  toggleSpan: (agent: string) => void; toggleRun: (id: string) => void; close: () => void
  moveColumn: (id: string, to: number) => void; hideColumn: (id: string) => void; resize: (id: string, width: number) => void
}

const COLUMN_DRAG = 'application/x-aictl-flow-column'

function Resizer(props: { column: ChartColumn; width: number; resize: (id: string, width: number) => void }) {
  return <span role="separator" tabindex={0} class={styles.resizer} aria-orientation="vertical" aria-label={`Resize ${props.column.label || props.column.id}`}
    aria-valuemin={props.column.min ?? 4} aria-valuemax={props.column.max ?? 80} aria-valuenow={props.width}
    onPointerDown={event => {
      const handle = event.currentTarget
      const ch = parseFloat(getComputedStyle(handle).fontSize) * 0.55 || 7
      const startX = event.clientX, startWidth = props.width
      handle.setPointerCapture(event.pointerId)
      const move = (next: PointerEvent) => props.resize(props.column.id, startWidth + (next.clientX - startX) / ch)
      const up = () => { handle.removeEventListener('pointermove', move); handle.removeEventListener('pointerup', up) }
      handle.addEventListener('pointermove', move)
      handle.addEventListener('pointerup', up)
      event.preventDefault()
    }}
    onKeyDown={event => {
      const delta = event.key === 'ArrowLeft' ? -2 : event.key === 'ArrowRight' ? 2 : 0
      if (!delta) return
      event.preventDefault()
      props.resize(props.column.id, props.width + delta * (event.shiftKey ? 4 : 1))
    }} />
}

/**
 * Only the visible slice is mounted. Plain rows have known heights; evidence rows take their natural height. The
 * columns move, hide and resize; the time bars, context, output and result are drawn to the scales in their headers.
 */
export function FlowChart(props: ChartProps) {
  let scroller!: HTMLDivElement
  const [top, setTop] = createSignal(0)
  const [height, setHeight] = createSignal(600)
  const reading = useFlowReading()
  const expandedRow = (row: ChartRow) => row.type === 'step' &&
    (showThinking(row.step.call, reading?.mode) || row.step.failed ||
      row.step.tools.some(t => changesOf(t).length || reading?.match?.test(t.target ?? '')))
  const measured = new Map<string, number>()
  const [revision, changed] = createSignal(0)
  // A turn's row holds two lines of its prompt: it is taller than a step's.
  const isTurn = (row: ChartRow) => row.type === 'step' && !row.span && !!props.turns?.has(row.step.id)
  const offsets = createMemo(() => {
    revision()
    return rowOffsets(props.rows, row => expandedRow(row) ? measured.get(row.id) ?? 58 : isTurn(row) ? ROW_PX.turn : undefined)
  })

  // The reader's lanes of the diagram: widths and hidden lanes, kept per browser.
  const storage = () => { try { return localStorage } catch { return undefined } }
  const [lanePrefs, setLanePrefs] = createSignal<LanePrefs>(readLanePrefs(storage()))
  const keepLanes = (next: LanePrefs) => { setLanePrefs(next); writeLanePrefs(storage(), next) }
  const lanes = createMemo(() => props.diagram ? shownLanes(props.diagram.lanes, lanePrefs()) : undefined)
  const controls: LaneControls = {
    get hidden() { return lanes()?.hidden ?? [] },
    get resized() { return Object.keys(lanePrefs().widths).length > 0 },
    resize: (lane, weight) => keepLanes(resizeLane(lanePrefs(), lane, weight)),
    hide: (lane, hide) => keepLanes(hideLane(lanePrefs(), lane, hide)),
    reset: () => keepLanes({ ...emptyLanePrefs(), hidden: lanePrefs().hidden }),
  }
  const range = createMemo(() => rowRange(offsets(), top(), height(), 6))
  const visible = createMemo(() => {
    const [first, last] = range()
    return props.rows.slice(first, last + 1).map((row, index) => ({ row, index: first + index }))
  })
  const grid = createMemo(() => columnGrid(props.columns, props.widths))
  const total = () => offsets()[offsets().length - 1] ?? 0

  // Scroll position: open at the given row, keep the rows in view when older rows arrive above, follow the end.
  let anchor: { id: string; delta: number } | undefined
  let started = false
  let atEnd = false
  let frame = 0
  const onScroll = () => {
    cancelAnimationFrame(frame)
    frame = requestAnimationFrame(() => {
      const y = scroller.scrollTop
      const going = y < top()
      setTop(y)
      atEnd = y + height() >= total() - 4
      const [first] = rowRange(offsets(), y, 1)
      const row = props.rows[first]
      anchor = row && { id: row.id, delta: y - offsets()[first] }
      if (going && first <= 3) props.onStart()
    })
  }
  onCleanup(() => cancelAnimationFrame(frame))
  const scrollTo = (y: number) => {
    const next = Math.max(0, Math.min(y, total() - height()))
    scroller.scrollTop = next
    setTop(next)
    // Scrolling to zero at startup fires no scroll event. Remember that prompt as the
    // anchor now, so the first refresh doesn't mistake it for a reader following the end.
    atEnd = next + height() >= total() - 4
    const [first] = rowRange(offsets(), next, 1)
    const row = props.rows[first]
    anchor = row && { id: row.id, delta: next - offsets()[first] }
  }
  const observer = typeof ResizeObserver === 'function' && new ResizeObserver(entries => {
    const old = offsets(), y = scroller.scrollTop
    const [first] = rowRange(old, y, 1)
    let updated = false
    for (const entry of entries) {
      const el = entry.target as HTMLElement, id = el.dataset.rowId
      const size = entry.borderBoxSize?.[0]?.blockSize ?? entry.contentRect.height
      if (id && el.dataset.dynamic && size > 0 && measured.get(id) !== size) { measured.set(id, size); updated = true }
    }
    if (!updated) return
    changed(n => n + 1)
    const delta = offsets()[first] - old[first]
    if (delta) scrollTo(y + delta)
  })
  onCleanup(() => observer && observer.disconnect())
  createEffect(() => props.rows, rows => {
    if (!scroller) return
    if (!rows.length) { started = false; return }
    if (!started) {
      started = true
      const index = untrack(() => props.initial(rows))
      queueMicrotask(() => scrollTo(index == null ? total() : offsets()[index]))
      return
    }
    if (atEnd) { queueMicrotask(() => scrollTo(total())); return }
    if (anchor) {
      const index = rows.findIndex(row => row.id === anchor!.id)
      if (index >= 0) { const y = offsets()[index] + anchor.delta; queueMicrotask(() => scrollTo(y)) }
    }
  })
  let revealed: { id: string } | undefined
  createEffect(() => ({ reveal: props.reveal, rows: props.rows }), current => {
    if (!current.reveal || current.reveal === revealed || !scroller) return
    const index = current.rows.findIndex(row => row.id === current.reveal!.id)
    if (index < 0) return
    revealed = current.reveal
    queueMicrotask(() => scrollTo(offsets()[index] - height() / 2))
  })
  let shown = ''
  createEffect(() => rowRange(offsets(), top(), height()), ([first, last]) => {
    const key = `${first}:${last}`
    if (key !== shown && last >= first) { shown = key; props.onRange(first, last) }
  })

  const focusable = (row: ChartRow) => row.type === 'step' || row.type === 'run'
  const focusRow = (index: number) => {
    const row = props.rows[index]
    if (!row) return
    const y = offsets()[index]
    if (y < top() + 30 || y + 30 > top() + height()) scrollTo(y - height() / 2)
    const find = () => scroller.querySelector<HTMLElement>(`[data-row-id="${CSS.escape(row.id)}"] [data-step-row]`)
    const now = find()
    if (now) now.focus()
    // A row scrolled into view is drawn on the next update or, at the latest, the next frame.
    else queueMicrotask(() => { const next = find(); if (next) next.focus(); else requestAnimationFrame(() => find()?.focus()) })
  }
  const keys = (event: KeyboardEvent) => {
    // Escape closes the step panel first; with nothing selected it goes on (to the drawer).
    if (event.key === 'Escape') { if (props.selected) { event.preventDefault(); event.stopPropagation(); props.close() } return }
    const from = (event.target as HTMLElement).closest<HTMLElement>('[data-row-index]')
    if (!from || event.altKey || event.ctrlKey || event.metaKey) return
    const index = Number(from.dataset.rowIndex)
    const page = Math.max(1, Math.floor(height() / 24) - 1)
    const step = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : event.key === 'PageDown' ? page : event.key === 'PageUp' ? -page : 0
    let target = event.key === 'Home' ? 0 : event.key === 'End' ? props.rows.length - 1 : step ? index + step : -1
    if (target < 0 && !step && event.key !== 'Home') return
    event.preventDefault()
    const direction = step < 0 || event.key === 'End' ? -1 : 1
    target = Math.max(0, Math.min(props.rows.length - 1, target))
    while (target >= 0 && target < props.rows.length && !focusable(props.rows[target])) target += direction
    if (target >= 0 && target < props.rows.length) focusRow(target)
  }

  const header = <div class={styles.chartHeader} style={{ 'grid-template-columns': grid().template, 'min-inline-size': grid().total }}>
    <For each={props.columns}>{(column, position) =>
      <span class={styles.colHead} title={column.title}
        onDragOver={event => { if (event.dataTransfer?.types.includes(COLUMN_DRAG)) { event.preventDefault(); event.dataTransfer.dropEffect = 'move' } }}
        onDrop={event => {
          const id = event.dataTransfer?.getData(COLUMN_DRAG)
          if (!id) return
          event.preventDefault()
          props.moveColumn(id, position())
        }}>
        <Show when={column.id !== 'time'}>
          <button type="button" class={styles.colGrip} draggable="true" aria-label={`Move column ${column.name}`}
            title={`Move column ${column.name}: drag it, or press the left and right arrow keys`}
            onDragStart={event => { event.dataTransfer?.setData(COLUMN_DRAG, column.id); if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move' }}
            onKeyDown={event => {
              const step = event.key === 'ArrowLeft' ? -1 : event.key === 'ArrowRight' ? 1 : 0
              if (!step) return
              event.preventDefault()
              const target = event.currentTarget
              props.moveColumn(column.id, position() + step)
              queueMicrotask(() => target.isConnected && target.focus())
            }}><Icon glyph="grip" small /></button>
        </Show>
        <span class={styles.colName}>{column.id === 'time' && props.day ? `${column.label} · ${props.day}` : column.label}</span>
        <Show when={column.id !== 'time' && column.id !== 'step'}>
          <button type="button" class={styles.colHide} aria-label={`Hide column ${column.name}`} title={`Hide column ${column.name}`}
            onClick={() => props.hideColumn(column.id)}><Icon glyph="eyeOff" small /></button>
        </Show>
        <Show when={!column.fixed && !column.flex}><Resizer column={column} width={props.widths[column.id] ?? column.width} resize={props.resize} /></Show>
      </span>
    }</For>
  </div>

  const rowStyle = () => ({ 'grid-template-columns': grid().template, 'min-inline-size': grid().total })
  let boxObserver: ResizeObserver | undefined
  onCleanup(() => boxObserver?.disconnect())
  return <div class={styles.chartBox} style={{ '--chart-width': lanes() ? diagramWidth(lanes()!) : grid().total }}>
    <div ref={node => {
      scroller = node
      setHeight(node.clientHeight || 600)
      if (typeof ResizeObserver === 'function') {
        boxObserver = new ResizeObserver(entries => { const box = entries[0]?.contentRect; if (box?.height) setHeight(box.height) })
        boxObserver.observe(node)
      }
    }} class={styles.chartList} data-flow-scroll role="region" aria-label="Flow chart rows" tabindex={0} onScroll={onScroll} onKeyDown={keys}>
      <Show when={lanes()} fallback={header}>{shown => <DiagramHead lanes={shown()} scales={props.scales} controls={controls} day={props.day} />}</Show>
      <div role="list" aria-label="Flow steps" class={styles.chartRows}
        style={{ 'padding-block-start': `${offsets()[range()[0]] ?? 0}px`, 'padding-block-end': `${total() - (offsets()[range()[1] + 1] ?? 0)}px` }}>
        <For each={visible()} keyed={item => item.row.id}>{item => {
          const row = () => item().row
          const current = () => { const r = row(); return r.type === 'step' ? r.step : undefined }
          let element: HTMLDivElement | undefined
          onCleanup(() => { if (element && observer) observer.unobserve(element) })
          return <div role="listitem" class={styles.chartItem} data-row-id={row().id} data-row-index={item().index}
            ref={el => { element = el; if (observer) observer.observe(el) }}
            data-dynamic={expandedRow(row()) ? 'true' : undefined}
            aria-posinset={item().index + 1} aria-setsize={props.rows.length}
            style={{ 'block-size': expandedRow(row()) ? 'auto' : `${offsets()[item().index + 1] - offsets()[item().index]}px` }}>
            <Show when={current()}>{step => <ThinkingStripe step={step()} compact={!lanes()} />}</Show>
            <ChartLine row={row()} chart={props} style={rowStyle()} lanes={lanes()} />
            <Show when={current()}>{step => <Outcomes step={step()} />}</Show>
          </div>
        }}</For>
      </div>
    </div>
  </div>
}
