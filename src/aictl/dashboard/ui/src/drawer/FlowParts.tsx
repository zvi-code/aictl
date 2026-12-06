import { createEffect, createMemo, createSignal, createUniqueId, For, onCleanup, Show } from 'solid-js'
import type { JSX } from '@solidjs/web'
import type { FlowEvent, TurnMark } from '../data/contract.gen'
import { fmtBytes, fmtMs, fmtN, fmtUsd, stamp, toolDetailLabel } from '../design/format'
import { CodeView } from '../ui/CodeView'
import { Icon, type Glyph } from '../ui/Icon'
import { factLabel, humanizeStopReason, InfoBadge, InfoCardHead, InfoCardShell, InfoCode, InfoFacts,
  InfoFooter, InfoMetricGrid, InfoSection, type CardTone } from '../ui/InfoCard'
import { moveFocus } from '../ui/keyboard'
import { laneText, type DiagramEdge } from './diagramModel'
import { durationOf, fullTime, oneDayOf, rowTime, eventTokens, failedEvent, inputOf, outputOf, type EventKind, type PlacedEvent } from './flowModel'
import type { LoadProgress } from './flowPages'
import {
  approvalOf, callGroup, callTitle, definitions, isPromptTurn, spanSummary, stepMetrics, stepTitle, skillOfCall, toolKey, toolMetrics, toolName, toolSnippet, toolTarget, turnName, waitLabel,
  type FlowRow, type Metric, type Step, type StepKind,
} from './flowSteps'
import { byTimeNote, changeTitle, linesText, memoryDetails, memoryFiles, type MemoryMark } from './memoryMarks'
import { promptPreview } from './promptText'
import { clip } from './shared'
import { VirtualList } from './VirtualList'
import { ChangeChips, Highlight, Outcomes, ThinkingStripe, useFlowReading } from './FlowEvidence'
import { basename, changesOf, diffText, droppedText, failureText, hasDrops } from './flowEvidenceModel'
import { blockVisibility } from './thinkingModel'
import { formatTodoToolCall } from './todoToolFormat'
import styles from './flow.module.css'

type HoverState = { source: HTMLElement; content: () => JSX.Element }
export type Hover = ReturnType<typeof createHover>

/** One hover card for a list of events: it opens after the pointer rests on a row and follows it. */
export function createHover(delay = 300) {
  const [current, setCurrent] = createSignal<HoverState>()
  let opening: ReturnType<typeof setTimeout> | undefined
  let closing: ReturnType<typeof setTimeout> | undefined
  const cancel = () => { clearTimeout(opening); clearTimeout(closing) }
  const hide = () => { cancel(); setCurrent(undefined) }
  // A short grace period lets the card move straight to the next row instead of waiting again.
  const leave = () => { cancel(); closing = setTimeout(() => setCurrent(undefined), delay / 3) }
  const show = (source: HTMLElement, content: () => JSX.Element) => {
    cancel()
    opening = setTimeout(() => setCurrent({ source, content }), current() ? 0 : delay)
  }
  onCleanup(cancel)
  const id = createUniqueId()
  // Some chart marks retain a more specific native explanation (e.g. exact context or hidden calls).
  // Give that mark exclusive ownership while it is under the pointer.
  const titled = (target: EventTarget | null, row: HTMLElement) => target instanceof Element && row.contains(target) && !!target.closest('[title]:not([title=""])')
  const bind = (content: () => JSX.Element) => ({
    onPointerOver: (event: PointerEvent) => {
      if (event.pointerType === 'touch') return
      const row = event.currentTarget as HTMLElement
      if (titled(event.target, row)) hide()
      else if (!(event.relatedTarget instanceof Node && row.contains(event.relatedTarget)) || titled(event.relatedTarget, row)) show(row, content)
    },
    onPointerLeave: leave,
    onPointerDown: hide,
    onFocusIn: (e: FocusEvent) => { const row = e.currentTarget as HTMLElement; if (row.matches(':focus-visible')) show(row, content) },
    onFocusOut: hide,
  })
  return { id, current, show, hide, bind, stay: cancel, leave }
}

export function HoverCard(props: { hover: Hover }) {
  let card!: HTMLDivElement
  createEffect(() => props.hover.current(), value => {
    if (card.matches(':popover-open')) card.hidePopover()
    if (!value?.source.isConnected) return
    card.showPopover({ source: value.source })
    value.source.setAttribute('aria-describedby', props.hover.id)
    const close = (e: Event) => { if (!(e.target instanceof Node && card.contains(e.target))) props.hover.hide() }
    const escape = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); props.hover.hide() } }
    document.addEventListener('scroll', close, true)
    document.addEventListener('keydown', escape, true)
    return () => {
      value.source.removeAttribute('aria-describedby')
      document.removeEventListener('scroll', close, true)
      document.removeEventListener('keydown', escape, true)
    }
  })
  return <div ref={card} id={props.hover.id} popover="manual" role="tooltip" class={styles.hover}
    onPointerEnter={() => props.hover.stay()} onPointerLeave={() => props.hover.leave()}>
    {props.hover.current()?.content()}
  </div>
}

/**
 * A bar per turn: its width follows the number of events and its height the tokens of the turn.
 * `visible` is the time range, in seconds, of the events in view.
 */
export function TurnScrubber(props: {
  marks: readonly TurnMark[]; loadedFrom: number; visible?: readonly [number, number]
  hover: Hover; pick: (mark: TurnMark) => void
}) {
  const largest = createMemo(() => Math.max(1, ...props.marks.map(mark => mark.tokens)))
  const [focus, setFocus] = createSignal(0)
  const shown = (mark: TurnMark) => !!props.visible && mark.ts <= props.visible[1] && Math.max(mark.ts, mark.end_ts) >= props.visible[0]
  const count = (value: number, one: string, many: string) => `${fmtN(value)} ${value === 1 ? one : many}`
  const label = (mark: TurnMark) => [turnName(mark), count(mark.events, 'event', 'events'), count(mark.tokens, 'token', 'tokens'),
    mark.tools ? count(mark.tools, 'tool use', 'tool uses') : '', mark.errors ? `${fmtN(mark.errors)} failed` : ''].filter(Boolean).join(' · ')
  return <section class={styles.scrubber} aria-label="Turn overview">
    <header>
      <span title={`One bar per turn: its width follows the events of the turn, its height the tokens.${props.marks.some(mark => !isPromptTurn(mark))
        ? ' The first bar holds what happened before the first prompt; it is not counted as a turn.' : ''}`}>
        <strong>{count(props.marks.filter(isPromptTurn).length, 'turn', 'turns')}</strong></span>
      <span>{stamp(props.marks[0]?.ts, true)} – {stamp(props.marks.at(-1)?.end_ts, true)}</span>
    </header>
    <div class={styles.marks} role="group" aria-label="Turns" onKeyDown={event => {
      const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button'))
      const next = moveFocus(event, buttons, 'ArrowLeft', 'ArrowRight')
      if (next) setFocus(buttons.indexOf(next as HTMLButtonElement))
    }}>
      <For each={props.marks} keyed={mark => `${mark.turn}:${mark.offset}`}>{(mark, index) =>
        <button type="button" class={styles.mark} tabindex={index() === focus() ? 0 : -1} aria-label={label(mark())}
          style={{ '--grow': Math.max(1, mark().events), '--level': mark().tokens / largest() }}
          data-loaded={mark().offset + mark().events > props.loadedFrom ? 'true' : 'false'}
          data-visible={shown(mark()) ? 'true' : 'false'} data-errors={mark().errors ? 'true' : 'false'}
          {...props.hover.bind(() => <InfoCardShell tone="prompt">
            <InfoCardHead icon={<Icon glyph="prompts" small />} title={turnName(mark())} time={fullTime(mark().ts)} />
            <Show when={mark().prompt}><p class={styles.hoverTitle}>{promptPreview(mark().prompt)}</p></Show>
            <InfoMetricGrid items={[
              { label: 'Events', value: fmtN(mark().events) }, { label: 'Tokens', value: fmtN(mark().tokens) },
              { label: 'Tools', value: fmtN(mark().tools) }, { label: 'Errors', value: fmtN(mark().errors), tone: mark().errors ? 'bad' : undefined },
            ]} />
            <InfoFooter>Select to show this turn</InfoFooter>
          </InfoCardShell>)}
          onFocus={() => setFocus(index())} onClick={() => props.pick(mark())} />
      }</For>
    </div>
  </section>
}

const stepGlyphs: Record<StepKind, Glyph> = {
  round: 'bot', tool: 'tools', reply: 'reply', prompt: 'prompts', task: 'prompts', agent: 'agents', agent_end: 'agents',
  compaction: 'context', skill: 'spark', context: 'context', error: 'warn', hook: 'hook', lifecycle: 'clock', other: 'dots',
}
const stepColors: Record<StepKind, EventKind> = {
  round: 'model', tool: 'tool', reply: 'reply', prompt: 'prompt', task: 'agent', agent: 'agent', agent_end: 'agent', compaction: 'context',
  skill: 'skill', context: 'context', error: 'error', hook: 'hook', lifecycle: 'other', other: 'other',
}
export const stepKindLabels: Record<StepKind, string> = {
  round: 'Model request', tool: 'Tool call', reply: 'Reply', prompt: 'Prompt', task: 'Subagent task', agent: 'Subagent start',
  agent_end: 'Subagent end', compaction: 'Compaction', skill: 'Skill', context: 'Context', error: 'Error', hook: 'Hook',
  lifecycle: 'Session event', other: 'Event',
}
export const stepGlyph = (step: Step) => step.failed && step.kind === 'agent_end' ? 'warn' : stepGlyphs[step.kind]
export const stepColor = (step: Step): EventKind => step.failed ? 'error' : stepColors[step.kind]
export const stepLabel = (step: Step) => step.n != null ? `#${step.n}` : '#–'
export const stepSpan = (step: Step) => step.end > step.ts ? fmtMs((step.end - step.ts) * 1000) : ''
export type StepRow = Extract<FlowRow, { type: 'step' }>
export type GapRowData = Extract<FlowRow, { type: 'gap' }>
export type SpanRowData = Extract<FlowRow, { type: 'span' }>
export const stepOfRow = (row: FlowRow) => row.type === 'step' ? row : undefined

/** The changes of a step's memory marks, by file, with their lines added and removed summed. */
function memoryLine(marks: readonly MemoryMark[]) {
  const files = memoryFiles(marks.map(mark => mark.change))
  const sum = (key: 'added' | 'removed') => files.some(file => file[key] != null) ? files.reduce((total, file) => total + (file[key] ?? 0), 0) : undefined
  return { files, name: files.length > 1 ? `${files[0].name} +${files.length - 1}` : files[0]?.name ?? '', lines: linesText(sum('added'), sum('removed')) }
}
const updates = (count: number) => `${count} memory ${count === 1 ? 'update' : 'updates'}`

/** ", updated memory: MEMORY.md +2 −1": what a step row's accessible name adds for its memory updates. */
export function memoryAria(marks: readonly MemoryMark[] | undefined) {
  if (!marks?.length) return ''
  const line = memoryLine(marks)
  return `, updated memory: ${line.files.map(file => file.name).join(', ')}${line.lines ? ` ${line.lines}` : ''}`
}

/** Every change of a step on hover: its full path, memory, operation, who made it, its size before and after. */
export const memoryTitle = (marks: readonly MemoryMark[]) =>
  `${updates(marks.length)}\n\n${marks.map(mark => changeTitle(mark.change, mark.byTime, mark.turn)).join('\n\n')}\n\nSelect the step for the diff`

/**
 * The mark of a step that updated a memory or instruction file: its file name and the lines added and removed, in the
 * colour kept for memory updates. Inside a row it is not a control of its own: selecting the row shows the diff.
 */
export function MemoryChip(props: { marks: readonly MemoryMark[] }) {
  const line = createMemo(() => memoryLine(props.marks))
  return <span class={styles.memoryChip} data-memory data-by-time={props.marks.every(mark => mark.byTime) ? 'true' : undefined}
    title={memoryTitle(props.marks)}>
    <Icon glyph="book" small /><span class={styles.memoryName}>{line().name}</span>
    <Show when={line().lines}><span class={styles.memoryLines}>{line().lines}</span></Show>
  </span>
}

/** An icon that names what a value is: its label is the accessible name and the hover text. */
export function Sign(props: { glyph: Glyph; label: string; title?: string }) {
  return <span class={styles.sign} role="img" aria-label={props.label} title={props.title ?? props.label}>
    <Icon glyph={props.glyph} small /></span>
}

/** Numbers of a step, each with its definition on hover; an icon stands in for the word that names it. */
export function Metrics(props: { items: readonly Metric[]; class?: string }) {
  return <span class={props.class ?? styles.metrics}><For each={props.items}>{metric =>
    <span class={styles.metric} data-key={metric.key} data-tone={metric.tone} title={metric.title}>
      <Show when={metric.icon}>{glyph => <Sign glyph={glyph()} label={metric.label ?? metric.key} title={metric.title} />}</Show>
      {metric.key === 'stop' ? humanizeStopReason(metric.text) : metric.text}
    </span>
  }</For></span>
}

/** The model of a round, shown as the label of the edge from the assistant to its tools. */
export function ModelLabel(props: { step: Step; text?: string }) {
  return <Show when={props.step.model}>{model =>
    <span class={styles.modelLabel} data-changed={props.step.modelChanged ? 'true' : 'false'}
      title={`Model of this request: ${model()}${props.step.modelChanged ? '. It changed from the previous round of this agent.' : ''}`}>
      {props.text ?? model()}</span>
  }</Show>
}

/** The subagent a row belongs to, inside a session flow. */
export function AgentTag(props: { agent: string }) {
  return <span class={styles.agentTag} title={`Step of subagent ${props.agent}`}>
    <Sign glyph="agents" label="Subagent" title={`Step of subagent ${props.agent}`} />{props.agent.slice(0, 8)}</span>
}

export function GapRow(props: { row: GapRowData }) {
  const meaning = () => `${definitions.wait} ${props.row.before === 'prompt' ? 'The next step is a prompt.' : 'No step was recorded.'}`
  return <div class={styles.gap} title={meaning()}>
    <Sign glyph="clock" label={`Waited ${waitLabel(props.row.seconds)}`} title={meaning()} />
    <strong>{waitLabel(props.row.seconds)}</strong><span>{props.row.before === 'prompt' ? 'idle until the next prompt' : 'no step recorded'}</span>
  </div>
}

/** The summary row of a subagent span, with the button that collapses the span to this row. */
export function SpanRow(props: { row: SpanRowData; toggle: (agent: string) => void }) {
  const span = () => props.row.span
  return <div class={styles.spanRow} data-outcome={span().outcome} data-collapsed={props.row.collapsed ? 'true' : 'false'}>
    <button type="button" class={styles.spanToggle} aria-expanded={props.row.collapsed ? 'false' : 'true'}
      aria-label={`${props.row.collapsed ? 'Expand' : 'Collapse'} subagent ${span().agent}`} title={props.row.collapsed ? 'Show the steps of this subagent' : 'Collapse the subagent to this row'}
      onClick={() => props.toggle(span().agent)}><Icon glyph={props.row.collapsed ? 'chev' : 'down'} small /></button>
    <Sign glyph={span().outcome === 'failed' ? 'warn' : 'agents'} label={`Subagent, ${span().outcome}`} />
    <strong class={styles.spanTitle} title={span().description}>{span().description}</strong>
    <Show when={span().model}><span class={styles.modelLabel} data-changed="false">{span().model}</span></Show>
    <span class={styles.spanFacts}>{spanSummaryText(span())}</span>
  </div>
}
const spanSummaryText = (span: SpanRowData['span']) => spanSummary(span)

/** Move focus between step rows with the arrow keys, Home and End. */
export function stepKeys(event: KeyboardEvent) {
  const list = (event.currentTarget as HTMLElement).closest('[role="list"]')
  if (list) moveFocus(event, Array.from(list.querySelectorAll<HTMLElement>('[data-step-row]')), 'ArrowUp', 'ArrowDown')
}

const TOOL_LINES = 5
const PREVIEW_TOOLS = 4
export const previewTones: Record<EventKind, CardTone> = {
  prompt: 'prompt', reply: 'model', model: 'model', tool: 'tool', agent: 'agent', error: 'error',
  hook: 'neutral', skill: 'tool', context: 'neutral', other: 'neutral',
}

export function ToolPreview(p: { tool: FlowEvent }) {
  const metrics = createMemo(() => toolMetrics(p.tool))
  const todo = createMemo(() => formatTodoToolCall(p.tool))
  const bytes = () => metrics().filter(m => m.key === 'payloadIn' || m.key === 'payloadOut')
    .map(m => `${m.key === 'payloadOut' ? '↑' : '↓'} ${m.text}`).join(' · ')
  return <div class={styles.hoverTool}>
    <div class={styles.hoverBadges}>
      <strong><InfoBadge tone={todo()?.tone ?? 'accent'}>{todo()?.label ?? toolName(p.tool)}</InfoBadge></strong>
      <Show when={todo()}><InfoBadge>{toolName(p.tool)}</InfoBadge></Show>
      <Show when={p.tool.duration_ms != null}><InfoBadge label={`Duration ${fmtMs(p.tool.duration_ms)}`}>{fmtMs(p.tool.duration_ms)}</InfoBadge></Show>
      <Show when={p.tool.exit_code != null}><InfoBadge tone={p.tool.exit_code === 0 ? 'ok' : 'bad'}>exit {p.tool.exit_code}</InfoBadge></Show>
      <Show when={bytes()}>{text => <InfoBadge>{text()}</InfoBadge>}</Show>
    </div>
    <Show when={toolSnippet(p.tool)}>{text => <InfoCode lines={2}>{clip(text(), 600)}</InfoCode>}</Show>
    <div class={styles.hoverBadges}>
      <For each={metrics().filter(m => !['duration', 'exit', 'payloadOut', 'payloadIn'].includes(m.key))}>{m =>
        <InfoBadge tone={m.tone === 'danger' ? 'bad' : 'neutral'} label={m.title}>{m.text}</InfoBadge>}</For>
      <For each={changesOf(p.tool)}>{change =>
        <InfoBadge tone="ok" label={`Recorded change: ${change.path}`}>{[diffText(change), basename(change.path)].filter(Boolean).join(' · ')}</InfoBadge>}</For>
    </div>
  </div>
}

export const previewMetrics = (metrics: readonly Metric[]) => metrics.filter(m => m.key !== 'stop').map(m =>
  ({ label: m.label ?? factLabel(m.key), value: m.value ?? m.text, title: m.title,
    tone: m.tone === 'danger' ? 'bad' as const : m.key === 'cost' ? 'accent' as const : undefined }))

export function StepPreview(props: { step: Step; memory?: readonly MemoryMark[]; lanePayloads?: readonly DiagramEdge[] }) {
  const step = () => props.step
  const reading = useFlowReading(), call = () => step().call
  const timeRange = () => fullTime(step().start) + (step().end > step().start
    ? `–${rowTime(step().end, oneDayOf([step().start, step().end]))}` : '')
  const thinking = () => reading?.mode !== 'off' && reading?.keepText !== false &&
    call()?.thinking_preview?.find(b => blockVisibility(b) === 'visible' && b.excerpt)?.excerpt
  const drop = () => call() && hasDrops(call()!) && droppedText(call()!)
  const prose = () => {
    const s = step(), e = s.lead
    if (s.kind === 'error') return ''
    if ((s.kind === 'task' || s.kind === 'prompt') && !e.redacted) return promptPreview(e.message || e.preview) || stepTitle(s)
    if (s.reply || s.kind === 'reply') return (s.reply ?? e).response_preview || (s.reply ?? e).response || 'Reply text not recorded'
    return s.tools.length ? '' : stepTitle(s)
  }
  const metrics = createMemo(() => step().kind === 'tool' ? [] : previewMetrics(stepMetrics(step())))
  const bytes = (n?: number) => n == null ? 'not reported' : `${n.toLocaleString('en-US')} B`
  const payloads = createMemo(() => props.lanePayloads?.filter(edge => edge.hasReturn).map(edge => ({
    label: laneText[edge.to].name, value: `↑ sent: ${bytes(edge.sentBytes)} · ↓ returned: ${bytes(edge.returnedBytes)}`, mono: true,
  })) ?? [])
  return <InfoCardShell tone={previewTones[stepColor(step())]}>
    <InfoCardHead icon={<Icon glyph={stepGlyph(step())} small />} title={`Step ${stepLabel(step())} · ${stepKindLabels[step().kind]}`}
      meta={<Show when={call()?.request_n != null}><InfoBadge label={`Request #${call()!.request_n}`}>#{call()!.request_n}</InfoBadge></Show>} time={timeRange()} />
    <div class={styles.hoverBadges}>
      <Show when={step().model}>{name => <InfoBadge tone="accent">{name()}</InfoBadge>}</Show>
      <Show when={step().agent}>{agent => <InfoBadge tone="purple">Subagent {agent()}</InfoBadge>}</Show>
      <Show when={call()?.finish_reason}>{raw => <InfoBadge label={`Stop: ${humanizeStopReason(raw())}`}>{humanizeStopReason(raw())}</InfoBadge>}</Show>
    </div>
    <Show when={prose()}>{text => <p class={styles.hoverTitle}>{text()}</p>}</Show>
    <Show when={step().kind === 'error' || call()?.is_error}><InfoCode>{failureText(call() ?? step().lead) || 'Error details not recorded'}</InfoCode></Show>
    <InfoMetricGrid items={metrics()} />
    <Show when={thinking() || drop()}><InfoSection title="Thinking">
      <Show when={thinking()}>{text => <p class={styles.thinkingLine}>{text()}</p>}</Show>
      <Show when={drop()}>{text => <InfoBadge tone="warn">⚠ {text()}</InfoBadge>}</Show>
    </InfoSection></Show>
    <Show when={payloads().length}><InfoSection title="Reported bytes by lane"><InfoFacts rows={payloads()} /></InfoSection></Show>
    <Show when={step().tools.length > 0}><InfoSection title={`Tools (${step().tools.length})`}>
      <For each={step().tools.slice(0, PREVIEW_TOOLS)}>{tool => <ToolPreview tool={tool} />}</For>
      <Show when={step().tools.length > PREVIEW_TOOLS}><small>+{step().tools.length - PREVIEW_TOOLS} more</small></Show>
    </InfoSection></Show>
    <Show when={props.memory?.length}><InfoSection title="Memory updates"><For each={props.memory}>{mark => {
      const facts = memoryDetails(mark.change, mark.turn)
      return <div class={styles.hoverMemory} data-memory><InfoCode lines={2}>{mark.change.path}</InfoCode>
        <InfoFacts rows={Object.entries(facts).filter(([, value]) => value).map(([label, value]) => ({ label, value, mono: label === 'lines' || label === 'size' }))} />
        <Show when={mark.byTime}><small>{byTimeNote}</small></Show></div>
    }}</For></InfoSection></Show>
    <InfoFooter>Select to inspect</InfoFooter>
  </InfoCardShell>
}

/** The steps in time order: one row per step, with its numbers; subagent steps inside their span. */
export function StepList(props: {
  rows: readonly FlowRow[]; selected?: string; select: (id: string) => void; hover: Hover; compact: boolean
  reveal?: { id: string }; onStart: () => void; onRange: (first: number, last: number) => void; empty: string
  initial: (rows: readonly FlowRow[]) => number | undefined; toggleSpan: (agent: string) => void
  /** The memory updates of each step, by step id (memoryMarks). */
  memory?: ReadonlyMap<string, readonly MemoryMark[]>
  /** The day every step falls on: rows show the clock alone; undefined when they span days, and rows show their day. */
  day?: string
}) {
  const reading = useFlowReading()
  const searchPrompt = (step: Step) => reading?.match && step.kind === 'prompt' && !step.lead.redacted
    ? step.lead.message || step.lead.preview || stepTitle(step) : stepTitle(step)
  return <Show when={props.rows.length} fallback={<div class={styles.list}><p class={styles.empty}>{props.empty}</p></div>}>
    <VirtualList label="Flow steps" class={styles.list} rows={props.rows} identity={row => row.id} estimate={props.compact ? 40 : 76} end
      reveal={props.reveal} onStart={props.onStart} onRange={props.onRange} initial={props.initial}>
      {row => <Show when={stepOfRow(row())} fallback={row().type === 'gap' ? <GapRow row={row() as GapRowData} />
        : <SpanRow row={row() as SpanRowData} toggle={props.toggleSpan} />}>{item => {
        const step = () => item().step
        const tools = () => props.compact ? [] : step().tools.slice(0, TOOL_LINES)
        const memory = () => props.memory?.get(step().id)
        return <><ThinkingStripe step={step()} /><button type="button" class={styles.step} data-kind={stepColor(step())} data-density={props.compact ? 'compact' : 'comfortable'}
          data-span={item().span?.place} data-step-row aria-pressed={props.selected === step().id ? 'true' : 'false'} onKeyDown={stepKeys}
          aria-label={`Step ${step().n ?? ''} at ${fullTime(step().ts)}: ${stepKindLabels[step().kind]}${item().span ? `, subagent ${item().span!.agent}` : ''}, ${stepTitle(step())}${memoryAria(memory())}`}
          {...props.hover.bind(() => <StepPreview step={step()} memory={memory()} />)} onClick={() => props.select(step().id)}>
          <span class={styles.stepGutter}><strong>{stepLabel(step())}</strong><time>{rowTime(step().ts, props.day)}</time></span>
          <span class={styles.chip}><Icon glyph={stepGlyph(step())} small label={stepKindLabels[step().kind]} /></span>
          <span class={styles.stepMain}>
            <span class={styles.stepTitle}>
              <Show when={item().span}>{span => <AgentTag agent={span().agent} />}</Show>
              <Show when={step().modelShown}><ModelLabel step={step()} /></Show>
              <Show when={step().modelShown && step().tools.length}><span class={styles.edge} aria-hidden="true">→</span></Show>
              <strong><Highlight text={searchPrompt(step())} limit={200} /></strong>
              <Show when={memory()}>{marks => <MemoryChip marks={marks()} />}</Show></span>
            <Metrics items={stepMetrics(step())} />
            <For each={tools()}>{tool =>
              <span class={styles.toolLine} data-failed={failedEvent(tool) ? 'true' : 'false'}>
                <strong>{callTitle(tool)}</strong><span class={styles.target}><Highlight text={toolTarget(tool)} /></span>
                <Metrics items={toolMetrics(tool)} />
              </span>
            }</For>
            <Show when={!props.compact && step().tools.length > TOOL_LINES}>
              <span class={styles.moreNote} title={`${TOOL_LINES} of ${step().tools.length} tool calls shown; select the step for all`}>+{step().tools.length - TOOL_LINES}</span>
            </Show>
          </span>
          <span class={styles.side} title="Step time: from the start of the step to its last result.">{stepSpan(step())}</span>
        </button><Outcomes step={step()} /></>
      }}</Show>}
    </VirtualList>
  </Show>
}

type Fact = readonly [label: string, value: string | undefined, definition?: string]

function Facts(props: { items: readonly Fact[] }) {
  const shown = () => props.items.filter(fact => fact[1] != null && fact[1] !== '')
  return <InfoFacts rows={shown().map(([label, value, definition]) => ({ label, value: <span aria-description={definition}>{value}</span>, mono: true }))} />
}

const TOOLS_SHOWN = 12

function requestFacts(request: PlacedEvent): Fact[] {
  const tokens = request.tokens
  const count = (value: number | null | undefined) => value == null ? undefined : fmtN(value)
  return [
    ['Model', request.model || undefined],
    ['Request', request.request_n != null ? `#${request.request_n}` : undefined, definitions.request],
    ['Input tokens', count(tokens?.input), definitions.input],
    ['Output tokens', count(tokens?.output), definitions.output],
    ['Cache read', count(tokens?.cache_read), definitions.cacheRead],
    ['Cache write', count(tokens?.cache_creation), definitions.cacheWrite],
    ['Thinking', request.reasoning_tokens ? `${fmtN(request.reasoning_tokens)} tokens`
      : request.thinking_chars ? `${fmtN(request.thinking_chars)} characters` : undefined, definitions.thinking],
    ['Request size', request.request_bytes ? fmtBytes(request.request_bytes) : undefined, 'Size of the request body the agent sent to the model.'],
    ['Duration', request.duration_ms ? fmtMs(request.duration_ms) : undefined, definitions.duration],
    ['First token', request.ttft_ms ? fmtMs(request.ttft_ms) : undefined, definitions.ttft],
    ['Cost', request.cost_usd != null ? fmtUsd(request.cost_usd) : undefined, definitions.cost],
    ['Stop reason', request.finish_reason ? humanizeStopReason(request.finish_reason) : undefined, definitions.stop],
    ['Result', request.is_error ? ['Failed', request.error_type, request.http_status ? `HTTP ${request.http_status}` : ''].filter(Boolean).join(' · ') : 'Succeeded'],
    ['Tokens so far', count(request.cum_tokens), 'Input and output tokens of this flow up to and including this request.'],
    ['Source', request.source],
  ]
}

function toolFacts(tool: PlacedEvent): Fact[] {
  return [
    ['Payload out', tool.input_bytes == null ? undefined : fmtBytes(tool.input_bytes), definitions.payloadOut],
    ['Payload in', tool.output_bytes == null ? undefined : fmtBytes(tool.output_bytes), definitions.payloadIn],
    ['Result tokens (est.)', tool.result_tokens_est == null ? undefined : fmtN(tool.result_tokens_est), definitions.resultTokens],
    ['Duration', tool.duration_ms ? fmtMs(tool.duration_ms) : undefined, definitions.toolDuration],
    ['Exit code', tool.exit_code == null ? undefined : String(tool.exit_code), definitions.exit],
    ['Approval', approvalOf(tool), definitions.approval],
    ['Result', tool.success === false ? 'Failed' : tool.success ? 'Succeeded' : undefined],
    ['Started subagent', tool.spawned_agent_id || undefined, 'The subagent this call started.'],
  ]
}

/**
 * The selected step: the model request, every tool call it issued with its input and result, and its
 * reply. `openAgent` selects the start of a subagent a tool call started.
 */
export function StepInspector(props: {
  step: Step; close: () => void; evidence?: (event: PlacedEvent) => void; openAgent?: (agent: string) => void
  /** Why the source evidence cannot open here (an offline copy saved without its layer): the button says so. */
  evidenceMissing?: string
  /** Opens the detail of a skill or a tool the step names. */
  open?: (detail: { type: 'skill' | 'tool'; name: string; group?: { kind: string; detail: string } }) => void
  /** The thinking text of the step's model call, read when the call is shown. */
  thinking?: (call: PlacedEvent) => JSX.Element
  /** The memory and instruction file changes of the step, with their diffs. */
  memory?: (step: Step) => JSX.Element
}) {
  const step = () => props.step
  const sourced = (event: PlacedEvent) => !!props.evidence && !!(event.step_key || event.turn_id)
  const [allTools, setAllTools] = createSignal<string>()
  return <section class={styles.inspector} aria-label="Step inspector" data-kind={stepColor(step())}>
    <div class={styles.inspectorHead}>
      <h3>Step {stepLabel(step())}</h3>
      <span class={styles.kindLabel}><Icon glyph={stepGlyph(step())} small />{stepKindLabels[step().kind]}</span>
      <button type="button" class={styles.iconButton} aria-label="Close step inspector" onClick={() => props.close()}>
        <Icon glyph="close" small /></button>
    </div>
    <p class={styles.summary}><Highlight text={stepTitle(step())} /></p>
    <Show when={failedEvent(step().lead) && step().lead.type !== 'tool_use'}>
      <span class={styles.statusChip} data-tone="failure">Failed · <Highlight text={failureText(step().lead) || 'No error summary recorded'} /></span>
    </Show>
    <Show when={step().kind === 'skill' && step().lead.name && props.open}>
      <button class={styles.button} type="button" data-open-skill onClick={() => props.open?.({ type: 'skill', name: step().lead.name! })}>
        <Icon glyph="spark" small />Open skill {step().lead.name}</button>
    </Show>
    <Facts items={[
      ['Time', stamp(step().ts, true)],
      ['Step time', stepSpan(step()), 'From the start of the step to its last result.'],
      ['Agent', step().agent || 'Main agent'],
      ['Turn', step().lead._turnIndex ? String(step().lead._turnIndex) : undefined],
      ['Outcome', step().kind === 'agent_end' ? (step().lead.outcome || (step().lead.completed ? 'completed' : 'not reported')) : undefined,
        'How the subagent ended, from its transcript. The store keeps no failure reason.'],
      ['Started by', step().kind === 'agent' && step().lead.spawned_by_ts != null ? `tool call at ${fullTime(step().lead.spawned_by_ts!)}` : undefined],
    ]} />
    {props.memory?.(step())}
    <Show when={step().call}>{request => <>
      <h4 class={styles.inspectorSection}>Model request</h4>
      <Facts items={requestFacts(request())} />
      <Show when={props.thinking}>
        <h4 class={styles.inspectorSection}>Thinking</h4>
        {props.thinking!(request())}
      </Show>
    </>}</Show>
    <Show when={step().tools.length}>
      <h4 class={styles.inspectorSection}>Tool calls · {step().tools.length}</h4>
      <For each={allTools() === step().id ? step().tools : step().tools.slice(0, TOOLS_SHOWN)}>{tool =>
        <details class={styles.toolDetail} open={step().tools.length === 1}>
          <summary><strong>{callTitle(tool)}</strong>{callTitle(tool) !== toolName(tool) ? ` · ${toolName(tool)}` : ''} <span class={styles.target}><Highlight text={toolTarget(tool)} /></span>
            {' '}<ChangeChips tool={tool} />
            <Show when={failedEvent(tool)}> <span class={styles.statusChip} data-tone="failure">Failed · <Highlight text={failureText(tool) || 'No error summary recorded'} limit={160} /></span></Show>
          </summary>
          <Facts items={toolFacts(tool)} />
          <Show when={tool.spawned_agent_id && props.openAgent}>
            <button class={styles.button} type="button" onClick={() => props.openAgent?.(tool.spawned_agent_id!)}>
              <Icon glyph="agents" small />Go to subagent {tool.spawned_agent_id!.slice(0, 8)}</button>
          </Show>
          <Show when={skillOfCall(tool) && props.open}>
            <button class={styles.button} type="button" data-open-skill onClick={() => props.open?.({ type: 'skill', name: skillOfCall(tool) })}>
              <Icon glyph="spark" small />Open skill {skillOfCall(tool)}</button>
          </Show>
          <Show when={toolKey(tool) && props.open}>
            <button class={styles.button} type="button" data-open-tool onClick={() => props.open?.({ type: 'tool', name: toolKey(tool) })}>
              <Icon glyph="tools" small />Open tool {toolName(tool)}</button>
          </Show>
          <Show when={toolKey(tool) && props.open ? callGroup(tool) : undefined}>{group =>
            <button class={styles.button} type="button" data-open-tool-group onClick={() => props.open?.({ type: 'tool', name: toolKey(tool), group: group() })}>
              <Icon glyph="tools" small />Open {toolDetailLabel(toolKey(tool), group().kind, group().detail)}</button>}
          </Show>
          <Show when={inputOf(tool)}>{value => <CodeView label={`${toolName(tool)} input`} text={value()} wrap />}</Show>
          <Show when={outputOf(tool)}>{value => <CodeView label={`${toolName(tool)} result`} text={value()} wrap />}</Show>
          <Show when={sourced(tool)}>
            <button class={styles.button} type="button" disabled={!!props.evidenceMissing} title={props.evidenceMissing}
              data-evidence-missing={props.evidenceMissing ? 'true' : undefined} onClick={() => props.evidence?.(tool)}><Icon glyph="file" small />Open source evidence</button>
            <Show when={props.evidenceMissing}>{text => <span class={styles.moreNote}>{text()}</span>}</Show>
          </Show>
        </details>
      }</For>
      <Show when={step().tools.length > TOOLS_SHOWN}>
        <button type="button" class={styles.button} aria-expanded={allTools() === step().id ? 'true' : 'false'}
          onClick={() => setAllTools(allTools() === step().id ? undefined : step().id)}>
          {allTools() === step().id ? `Show first ${TOOLS_SHOWN}` : `Show all ${step().tools.length} tool calls`}</button>
      </Show>
    </Show>
    <Show when={!step().call && !step().tools.length}>
      <Facts items={[
        ['Tokens', eventTokens(step().lead) ? fmtN(eventTokens(step().lead)) : undefined],
        ['Duration', durationOf(step().lead) == null ? undefined : fmtMs(durationOf(step().lead))],
        ['Model', step().lead.model || undefined],
        ['Text', step().lead.redacted ? `not retained${step().lead.prompt_length ? `, ${fmtN(Number(step().lead.prompt_length))} chars` : ''}` : undefined],
        ['Source', step().lead.source],
      ]} />
      <Show when={inputOf(step().lead)}>{value => <CodeView label="Step input" text={value()} wrap />}</Show>
      <Show when={outputOf(step().lead)}>{value => <CodeView label="Step output" text={value()} wrap />}</Show>
    </Show>
    <Show when={step().reply && outputOf(step().reply!)}>{value => <>
      <h4 class={styles.inspectorSection}>Reply</h4><CodeView label="Reply" text={value()} wrap /></>}</Show>
    <Show when={sourced(step().lead)}>
      <button class={styles.button} type="button" disabled={!!props.evidenceMissing} title={props.evidenceMissing}
        data-evidence-missing={props.evidenceMissing ? 'true' : undefined} onClick={() => props.evidence?.(step().lead)}><Icon glyph="file" small />Open source evidence</button>
      <Show when={props.evidenceMissing}>{text => <span class={styles.moreNote}>{text()}</span>}</Show>
    </Show>
  </section>
}

type Paging = {
  more: () => boolean; complete: () => boolean; loading: () => boolean; dropped: () => boolean; unloaded: () => number
  loadOlder: (target?: number) => Promise<void> | undefined
  loadAll: () => Promise<void> | undefined
  progress: () => LoadProgress | undefined
}

/** How far a Load all has come: the server's read of the session, then the events loaded of all of them. */
export function loadProgressText(progress: LoadProgress) {
  return progress.total == null ? `Reading the whole session in the store (${fmtN(progress.loaded)} events loaded so far)…`
    : `Loading the whole session: ${fmtN(Math.min(progress.loaded, progress.total))} of ${fmtN(progress.total)} events…`
}

/** The buttons that read older events. They are not offered while a dropped window waits for a retry. */
export function OlderButtons(props: { pages: Paging }) {
  const pages = () => props.pages
  return <Show when={pages().more() && !pages().dropped()}>
    <button type="button" class={styles.button} disabled={pages().loading()} onClick={() => void pages().loadOlder()}>
      <Icon glyph="up" small />{pages().complete() ? `Load older (${fmtN(pages().unloaded())} events not loaded)` : 'Load older'}</button>
    <button type="button" class={styles.button} disabled={pages().loading()} onClick={() => void pages().loadAll()}
      title="Read every event of the session, from its start">Load all</button>
  </Show>
}

/** Said when a requested window came from another read of the flow than the newest one and was dropped. */
export function DroppedNotice(props: { dropped: () => boolean; retry: () => void }) {
  return <Show when={props.dropped()}>
    <p class={styles.problem} role="alert">The server read this flow again, so older events could not be added.
      <button type="button" class={styles.button} onClick={() => props.retry()}>Retry</button></p>
  </Show>
}
