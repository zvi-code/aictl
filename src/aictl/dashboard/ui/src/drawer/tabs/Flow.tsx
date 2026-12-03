import { createEffect, createMemo, createSignal, createUniqueId, For, lazy, Loading, Show, untrack } from 'solid-js'
import type { DetailAgent, DetailAgentFlow, TurnMark } from '../../data/contract.gen'
import { fmtDur, fmtN, fmtUsd } from '../../design/format'
import { Box, BoxControls, createBoxes, HiddenBoxes } from '../../ui/Box'
import { Icon } from '../../ui/Icon'
import { Menu } from '../../ui/Menu'
import { Resizable } from '../../ui/Resizable'
import { PanelState } from '../../ui/PanelState'
import { Segmented } from '../../ui/Segmented'
import { Tooltip } from '../../ui/Tooltip'
import { json } from '../../panels/data'
import { flowBounds, flowModel, loadedLine, openingWindow, loadedSteps, oneDayOf, skillPhase, type PlacedEvent } from '../flowModel'
import { createHover, DroppedNotice, HoverCard, loadProgressText, OlderButtons, StepInspector, StepList, TurnScrubber } from '../FlowParts'
import { ThinkingBlocks } from '../ThinkingBlocks'
import { FLOW_PAGE, flowPages, readDownTo } from '../flowPages'
import { countedSteps, locateAt, openingRow, matchesReference, requestsOnlyNote, rowsOf, stepsOf, totalsOf, type FlowRow, type Totals } from '../flowSteps'
import { figuresScope, flowFigures } from '../flowFigures'
import { collapseRuns, contextGrowth, repeatsOf, scalesOf, tracksOf, turnFacts, type ChartRow } from '../chartModel'
import { chartColumns, FlowChart } from '../FlowChart'
import { FlowMap } from '../FlowMap'
import { lanesOf } from '../diagramModel'
import { DIAGRAM_CAPTION } from '../FlowDiagram'
import {
  arrangeColumns, clampWidth, emptyWidths, hideColumn, isDefault, moveColumn, readWidths, resolveWidths, writeWidths, type WidthState,
} from '../flowWidths'
import { agentPath, useFirstAnswer, labelOf, openAgent, Resource, type Reference, type TabProps } from '../shared'
import { changeKey, memoryMarks, nextChange, type MemoryChange } from '../memoryMarks'
import { StepMemory } from '../MemoryViews'
import { kustoLink, saveFlowFilters } from '../kqlLink'
import { watchedDetail } from '../liveAgent'
import { FlowContextPane } from '../FlowContextPane'
import { FlowReading, ThinkingStripe } from '../FlowEvidence'
import { searchTerms } from '../flowEvidenceModel'
import { FlowCausalGraph } from '../FlowCausalGraph'
import { flowStatus } from '../sessionSpan'
import { notIncluded, tabIncluded } from '../../offline/layers'
import { offlineCopy } from '../../offline/mode'
import styles from '../flow.module.css'

/** The Time column's width, in characters, when its rows show their day too: "Dec 1 10:00:41" and a margin. */
const TIME_WITH_DAY = 15

const categories = ['prompts', 'messages', 'models', 'thinking', 'tools', 'edits', 'skills', 'agents', 'context', 'hooks', 'lifecycle']
const SourceSteps = lazy(() => import('./Evidence'))
const quick = [['', 'All events'], ['prompts', 'User prompts'], ['models', 'Model rounds'], ['tools', 'Tool uses'],
  ['thinking', 'Thinking'], ['edits', 'Edits'], ['agents', 'Subagents'], ['skills', 'Skills'], ['failed', 'Failed steps']]
const empty = { q: '', category: '', tool_name: '', flow_agent: '', skill_name: '', skill_phase: '', failed: false,
  range: 'whole', start: '', end: '' }
type Filter = typeof empty
type Applied = Parameters<typeof agentPath>[2]

function pref(key: string, initial: string) {
  const read = () => { try { return localStorage.getItem(key) } catch { return null } }
  const [value, set] = createSignal(read() || initial)
  return [value, (next: string) => { set(next); try { localStorage.setItem(key, next) } catch { /* not kept */ } }] as const
}

/** The same numbers for the steps loaded in the browser. */
function loadedFigures(totals: Totals) {
  return [
    `${fmtN(totals.requests)} requests`, `${fmtN(totals.tools)} tool calls`,
    totals.failures ? `${fmtN(totals.failures)} failed steps` : '',
    `in ${fmtN(totals.input)} · out ${fmtN(totals.output)}`, totals.cacheRead ? `cache r ${fmtN(totals.cacheRead)}` : '',
    totals.costCalls ? fmtUsd(totals.cost) : '', `wall ${fmtDur(totals.wall)}`,
  ].filter(Boolean).join(' · ')
}

export default function Flow(props: TabProps) {
  const initial = () => props.entry.initialPrompts ? 'prompts' : props.entry.initialSkills ? 'skills' : ''
  // Opened on a turn, Flow reads that turn's time only; its range shows under More filters, where Reset clears it.
  const openWindow = openingWindow(untrack(() => props.entry.window))
  const [draft, setDraft] = createSignal<Filter>({ ...empty, category: initial(), ...openWindow?.draft })
  const [applied, setApplied] = createSignal<Applied>({ category: initial(), ...openWindow?.applied })
  const [problem, setProblem] = createSignal('')
  const [more, setMore] = createSignal(false)
  const [selected, select] = createSignal<string>()
  const [reveal, setReveal] = createSignal<{ id: string }>()
  const [visible, setVisible] = createSignal<readonly [number, number]>()
  const [missing, setMissing] = createSignal(false)
  // The diagram is the default: lanes and arrows, to read what happened. The table gives each step its numbers in
  // columns, to compare steps; the list reads the steps as text. The key is new, so the diagram shows first.
  const [storedMode, setMode] = pref('aictl-pref-flow-view', 'diagram')
  const mode = () => ['timeline', 'chart', 'causal'].includes(storedMode()) ? storedMode() : 'diagram'
  const [thinkingMode, setThinkingMode] = createSignal('inline')
  const [allBlocks, inspectBlocks] = createSignal<string>()
  const match = createMemo(() => searchTerms(String(applied()?.q ?? '')))
  // Compact rows are the default; the key is new so an older stored choice does not override it.
  const [density, setDensity] = pref('aictl-pref-flow-density-v2', 'compact')
  const [runs, setRuns] = pref('aictl-pref-flow-runs', 'each')
  const [expandedRuns, setExpandedRuns] = createSignal<ReadonlySet<string>>(new Set())
  const boxes = createBoxes('aictl-pref-flow-boxes')
  const [wholeEnd, rememberEnd] = createSignal<number>()
  const [evidence, setEvidence] = createSignal(false)
  const [usedEvidence, useEvidence] = createSignal(false)
  const filtered = createMemo(() => Object.values(applied() ?? {}).some(Boolean))
  const read = watchedDetail(untrack(() => props.shell.ctx), 'flow', createMemo(() => props.entry.id),
    createMemo(() => agentPath(props, '/flow', { limit: FLOW_PAGE, ...applied() })), createMemo(() => !filtered()), untrack(() => props.ended))
  useFirstAnswer(props, () => read())
  const pages = flowPages(createMemo(() => read()?.data), createMemo(() => agentPath(props, '/flow', applied())),
    (offset, limit, all) => untrack(() => agentPath(props, '/flow', { ...applied(), offset, limit, load: all ? 'all' : undefined })),
    () => read.retry())
  const hover = createHover()
  const scope = () => read()?.data?.scope
  const summary = () => read()?.data?.summary
  const flowScope = () => read()?.data?.flow_scope
  const agentScope = () => flowScope()?.kind === 'agent'
  // The figures row is the whole session's (the header's row of the agent); the steps loaded have a line of their own.
  // A subagent's flow shown as its whole session is not the subagent's row: the flow's own summary then.
  const figureRow = () => flowScope()?.subagent && !agentScope() ? undefined : props.agent()
  const figures = createMemo(() => {
    const totals = summary()
    return totals ? flowFigures(totals, { agentScope: agentScope(), complete: pages.complete(), row: figureRow() }) : []
  })
  const totalsLabel = () => figuresScope({ agentScope: agentScope(), complete: pages.complete(), row: !!figureRow() })
  const model = createMemo(() => {
    const totals = summary()
    return flowModel(pages.events(), totals && { total_turns: totals.total_turns, omitted_events: pages.more() ? Math.max(1, pages.unloaded()) : 0,
      session_turns: pages.summary()?.session_turns ?? totals.session_turns })
  })
  const steps = createMemo(() => stepsOf(model().events, !Object.entries(applied() ?? {}).some(([k, v]) => v && !['whole', 'since', 'until'].includes(k))))
  const matchCount = createMemo(() => {
    if (!match()) return ''
    const count = steps().length, turns = model().turnGroups.length
    const where = model().events.some(e => e._turnUnknown) ? ' · turn count unavailable'
      : ` in ${turns.toLocaleString()} ${turns === 1 ? 'turn' : 'turns'}`
    return `${count.toLocaleString()} matching ${count === 1 ? 'step' : 'steps'}${where}`
  })
  // The session's memory and instruction file changes, read once beside the flow after its first answer (reads that run
  // at once slow each other on the store; an ended session's read is settled): each is marked on the step of the tool
  // call that made it, found by the call's id.
  const memoryRead = untrack(() => props.shell.ctx).detail<DetailAgent>(createMemo(() => read()?.data != null
    ? agentPath(props, '', { part: 'memory' }) : undefined), undefined, { settled: () => props.ended?.() ?? false })
  const changes = createMemo(() => memoryRead()?.data?.memory_changes)
  const memory = createMemo(() => memoryMarks(steps(), changes(), { complete: !pages.more() }))
  // The session's commits for the map, from the record part the Commits tab reads (one read for both), after the memory
  // read has answered. A subagent's record holds none (its session's are the main agent's): not read for one.
  const recordRead = untrack(() => props.shell.ctx).detail<DetailAgent>(createMemo(() => memoryRead() && memoryRead()!.status !== 'loading'
    && flowScope() && !flowScope()!.subagent ? agentPath(props, '', { part: 'record' }) : undefined), undefined, { settled: () => props.ended?.() ?? false })
  const [memoryAt, setMemoryAt] = createSignal<MemoryChange>()
  // In a subagent's own flow every step is the subagent's: no span to draw.
  const scopeAgent = () => agentScope() ? steps()[0]?.agent ?? '' : ''
  const [collapsedSpans, setCollapsedSpans] = createSignal<ReadonlySet<string>>(new Set())
  const toggleSpan = (agent: string) => setCollapsedSpans(old => {
    const next = new Set(old)
    if (!next.delete(agent)) next.add(agent)
    return next
  })
  const rows = createMemo(() => rowsOf(steps(), { collapsed: collapsedSpans(), scopeAgent: scopeAgent() }))
  const loaded = createMemo(() => totalsOf(steps()))
  // The chart: one scale per loaded flow for each column, a track per agent, repeats, and runs when the reader collapses them.
  const tracks = createMemo(() => tracksOf(steps(), scopeAgent()))
  const scales = createMemo(() => scalesOf(steps()))
  const repeats = createMemo(() => repeatsOf(steps()))
  const turns = createMemo(() => turnFacts(steps(), scopeAgent()))
  const growth = createMemo(() => contextGrowth(steps()))
  const collapsing = () => runs() === 'collapsed'
  // The day every loaded step falls on: a time alone does not say which day, so the Time headers name it, and steps of
  // more than one day show their day on each row (rowTime) in a wider Time column.
  const day = createMemo(() => oneDayOf(steps().map(step => step.ts)))
  const chartRows = createMemo<readonly ChartRow[]>(() => collapsing() && mode() === 'chart' ? collapseRuns(rows(), expandedRuns()) : rows())
  const shownRows = (): readonly ChartRow[] => mode() === 'timeline' ? rows() : chartRows()
  const lanes = createMemo(() => lanesOf(steps(), scopeAgent()))
  const toggleRun = (id: string) => setExpandedRuns(old => {
    const next = new Set(old)
    if (!next.delete(id)) next.add(id)
    return next
  })
  const widthKey = 'aictl-pref-flow-columns'
  const storage = () => { try { return localStorage } catch { return undefined } }
  const [widthState, setWidthState] = createSignal<WidthState>(readWidths(storage(), widthKey))
  const keepWidths = (next: WidthState) => { setWidthState(next); writeWidths(storage(), widthKey, next) }
  const columnList = createMemo(() => chartColumns(scales(), tracks().count))
  const widths = createMemo(() => resolveWidths(columnList(), widthState()))
  const chartWidths = createMemo(() => day() ? widths() : { ...widths(), time: Math.max(widths().time ?? 0, TIME_WITH_DAY) })
  const arranged = createMemo(() => arrangeColumns(columnList(), widthState()))
  const placeColumn = (id: string, to: number) => keepWidths(moveColumn(widthState(), arranged().shown.map(column => column.id), id, to))
  const showColumn = (id: string, show = true) => keepWidths(hideColumn(widthState(), id, !show))
  const resize = (id: string, width: number) => {
    const column = columnList().find(item => item.id === id)
    keepWidths({ ...widthState(), widths: { ...widthState().widths, [id]: clampWidth(width, column?.min, column?.max) } })
  }
  const columnName = (id: string) => columnList().find(column => column.id === id)?.name ?? id
  /** A step inside a collapsed run: open the run so the step has a row. */
  const uncover = (id: string) => {
    if (!collapsing() || mode() !== 'chart') return
    const run = chartRows().find(row => row.type === 'run' && !row.expanded && row.steps.some(step => step.id === id))
    if (run) toggleRun(run.id)
  }
  const opening = (list: readonly ChartRow[]) => openingRow(list as readonly FlowRow[], selected())
  const compact = () => density() === 'compact'
  const marks = () => summary()?.turn_marks ?? []
  const picked = createMemo(() => {
    const id = selected()
    return id ? steps().find(step => step.id === id) : undefined
  })
  const bound = () => wholeEnd() ?? props.agent()?.last_activity_at
  createEffect(() => ({ scope: scope(), applied: applied() }), current => {
    if (current.scope?.end != null && current.applied?.since == null && current.applied?.until == null &&
        current.applied?.category !== 'skills') rememberEnd(current.scope.end)
  })

  const show = (event?: PlacedEvent) => {
    if (!event) return
    const step = steps().find(item => item.events.includes(event))
    if (step) showStep(step.id)
  }
  // A reference from another tab selects its step, reading older windows until the event is loaded. A model call
  // named by its time (a model call, a failure, a turn's prompt) asks the server for its position first and reads down to it in large windows.
  let found: object | undefined
  let located: object | undefined
  const [locating, setLocating] = createSignal(false)
  const locate = async (reference: object, at: number) => {
    setLocating(true)
    try {
      await readDownTo(read()?.data?.summary?.flow_epoch,
        () => json<DetailAgentFlow>(untrack(() => agentPath(props, '/flow', { ...applied(), at, limit: 1 }))),
        target => reference === located ? pages.loadOlder(target) : Promise.resolve())
    } finally {
      setLocating(false)
    }
  }
  // A jump to a memory update whose tool call is not loaded yet reads older windows down to it, as a reference does.
  const [jump, setJump] = createSignal<Reference>()
  const reference = createMemo(() => jump() ?? props.entry.flowRef ?? (props.entry.failedAt != null ? { field: 'failed_at', id: String(props.entry.failedAt) }
    : props.entry.callAt != null ? { field: 'call_at', id: String(props.entry.callAt) }
    : props.entry.promptAt != null ? { field: 'prompt_at', id: String(props.entry.promptAt) } : undefined))
  createEffect(() => ({ reference: reference(), events: model().events, more: pages.more(),
    failed: pages.problem() || pages.dropped(), ready: read()?.data != null, locating: locating() }), current => {
    const reference = current.reference
    if (!reference || !current.ready || found === reference || current.locating) return
    const event = current.events.find(item => (reference.field !== 'request_id' || item.type === 'api_call') && matchesReference(item, reference))
      ?? current.events.find(item => matchesReference(item, reference))
      ?? (reference.field === 'request_id' && props.entry.callAt != null
        ? current.events.find(item => !item.request_key && !item.api_call_id && !item.request_id &&
          matchesReference(item, { field: 'call_at', id: String(props.entry.callAt) })) : undefined)
    if (event) {
      found = reference; setMissing(false)
      if (event.type === 'api_call' && ['call_at', 'request_id'].includes(reference.field)) {
        setThinkingMode('inline')
        if (mode() !== 'timeline' && mode() !== 'diagram') setMode('diagram')
      }
      show(event); return
    }
    // A failed or dropped read says so itself (with Retry); only a flow read to its start lacks the event.
    if (current.failed) return
    if (!current.more) { setMissing(true); return }
    const at = locateAt(reference) ?? (reference.field === 'request_id' ? props.entry.callAt : undefined)
    if (at != null && located !== reference) { located = reference; void locate(reference, at) }
    else void pages.loadOlder()
  })

  const update = <K extends keyof Filter>(key: K, value: Filter[K]) => {
    setDraft(old => ({ ...old, [key]: value })); setProblem('')
  }
  const apply = (value: Applied) => {
    setApplied({ ...value, whole: applied()?.whole }); select(undefined); setVisible(undefined); setProblem('')
  }
  const preset = (name: string) => {
    const category = name === applied()?.category || name === 'failed' ? '' : name
    const failed = name === 'failed' && applied()?.failed !== '1'
    setDraft(old => ({ ...empty, q: old.q, category, failed })); apply({ q: applied()?.q, category, failed: failed ? '1' : undefined })
  }
  const pressed = (value: string) => value === 'failed' ? applied()?.failed === '1' : (applied()?.category ?? '') === value && !applied()?.failed
  const submit = (event: SubmitEvent) => {
    event.preventDefault()
    const value = draft()
    const { error, ...times } = flowBounds(value.range, bound(), value.start, value.end)
    if (error) { setProblem(error); setMore(true); return }
    const skills = value.category === 'skills'
    apply({ ...times, q: value.q.trim(), category: value.category, flow_agent: value.flow_agent.trim(),
      tool_name: skills ? undefined : value.tool_name.trim(), skill_name: skills ? value.skill_name.trim() : undefined,
      skill_phase: skills ? value.skill_phase : undefined, failed: !skills && value.failed ? '1' : undefined })
  }
  const reset = () => { setDraft(empty); setApplied({ whole: applied()?.whole }); select(undefined); setVisible(undefined) }
  const toggleWhole = () => { setApplied(old => ({ ...old, whole: old?.whole ? undefined : '1' })); select(undefined); setVisible(undefined) }

  const pick = async (mark: TurnMark) => {
    for (let attempt = 0; attempt < 4 && mark.offset < pages.oldest() && !pages.problem(); attempt++) {
      await pages.loadOlder(mark.offset)
    }
    const events = model().events
    show(events.find(event => event.type === 'user_message' && Math.abs(event.ts - mark.ts) < 1e-3)
      ?? events.find(event => event.ts >= mark.ts))
  }
  /** Select a step, opening its subagent span or collapsed run so it has a row. */
  const showStep = (id: string) => {
    const step = steps().find(item => item.id === id)
    if (boxes.is('hide', 'chart')) boxes.send({ type: 'restore', id: 'chart' })
    if (boxes.is('fold', 'chart')) boxes.send({ type: 'fold', id: 'chart' })
    if (step?.agent && collapsedSpans().has(step.agent)) toggleSpan(step.agent)
    uncover(id); select(id); setReveal({ id })
  }
  const reading = {
    ctx: untrack(() => props.shell.ctx), get session() { return read()?.data?.session_id }, get mode() { return thinkingMode() },
    get keepText() { return (read()?.data?.capture_mode ?? 'full') === 'full' },
    get match() { return match() }, inspect: (id: string) => { inspectBlocks(id); showStep(id) },
  }
  /** Go to the step of a memory update: read older windows down to its turn when it is not loaded, then select it. */
  const goToChange = async (change: MemoryChange) => {
    setMemoryAt(change)
    const key = changeKey(change)
    const mark = marks().filter(item => item.ts <= change.ts).at(-1)
    for (let attempt = 0; attempt < 4 && !memory().stepOf.has(key) && mark && mark.offset < pages.oldest() && !pages.problem(); attempt++) {
      await pages.loadOlder(mark.offset)
    }
    const id = memory().stepOf.get(key)
    if (id) { setMissing(false); showStep(id) }
    else if (change.tool_call_id) setJump({ field: 'tool_call_id', id: change.tool_call_id })
    else setMissing(true)
  }
  /** The memory update gone to last, while its step is the one selected. */
  const currentChange = () => {
    const change = memoryAt()
    return change && memory().stepOf.get(changeKey(change)) === selected() ? change : undefined
  }
  /** The memory update after (or before) the one shown, else after (before) the selected step, in time order. */
  const jumpMemory = (direction: 1 | -1) => {
    const list = changes()
    const id = selected()
    const from = currentChange()?.ts ?? (id ? steps().find(step => step.id === id)?.ts : undefined)
    const change = list && nextChange(list, from, direction)
    if (change) void goToChange(change)
  }
  // A marker in the Turns tab opens Flow at its memory update.
  let opened: string | undefined
  createEffect(() => ({ key: props.entry.memoryKey, list: changes(), ready: read()?.data != null }), current => {
    if (!current.key || !current.ready || !current.list || opened === current.key) return
    opened = current.key
    const change = current.list.find(item => changeKey(item) === current.key)
    if (change) void goToChange(change)
    else setMissing(true)
  })
  const older = () => { if (pages.more() && !pages.loading() && !pages.problem() && !pages.dropped()) void pages.loadOlder() }
  const range = (first: number, last: number) => {
    const list = shownRows()
    const start = list[first], end = list[last]
    const at = (row: ChartRow) => row.type === 'step' ? row.step.ts : row.type === 'run' ? row.steps[0].ts : undefined
    const from = start && at(start), to = end && at(end)
    if (from != null && to != null) setVisible([from, to])
  }
  const openSource = (event: PlacedEvent) => openAgent(props, props.entry.id, 'evidence', { flowRef: event.step_key ?
    { field: 'step_key', id: event.step_key } : { field: 'turn_id', id: event.turn_id! } })
  // The recorded status of the session, not the stream: an ended session stays ended while its stream is open.
  const status = () => flowStatus(props.runtime()?.status ?? props.agent()?.status,
    { streaming: read.streaming(), filtered: filtered(), subagent: agentScope() })

  const id = createUniqueId()
  const choices = (name: 'tool_name' | 'flow_agent' | 'skill_name', label: string, list?: readonly string[]) =>
    <label class={styles.field}>{label}
      <input class={styles.input} list={`${id}-${name}`} value={draft()[name]} onInput={event => update(name, event.currentTarget.value)} />
      <datalist id={`${id}-${name}`}><For each={list}>{value => <option value={value} />}</For></datalist>
    </label>

  const goToAgent = (agent: string) => {
    if (collapsedSpans().has(agent)) toggleSpan(agent)
    const start = steps().find(step => step.agent === agent && step.kind === 'agent')
    if (start) { uncover(start.id); select(start.id); setReveal({ id: start.id }) }
  }

  return <div class={styles.flow}>
    <header class={styles.header}>
      <div class={styles.title}>
        <h3>{agentScope() ? 'Subagent flow' : 'Session flow'}</h3>
        {/* The status is the session's, read with the header: until it is known the chip is absent, not "not recorded". */}
        <Show when={read()?.data && (props.agent() || props.runtime())}>
          <span class={styles.live} data-state={status().state}>{status().label}</span>
        </Show>
      </div>
      <Show when={!filtered() && summary()}>
        <dl class={styles.inlineFigures} aria-label={totalsLabel()} data-flow-figures>
          <div title={`The figures after this are of ${totalsLabel().toLowerCase()}. The steps loaded below have their own line.`}
            data-figures-scope><dt>figures of</dt><dd>{totalsLabel().toLowerCase()}</dd></div>
          <For each={figures()}>{figure =>
            <div title={figure.title}><dt>{figure.label.toLowerCase()}</dt><dd data-tone={figure.tone}>{figure.value}</dd></div>
          }</For>
          <Show when={changes()}>{list =>
            <div title={`Changes to memory and instruction files (CLAUDE.md, AGENTS.md, Copilot instructions, memory files) in this session${agentScope() ? ' made by this subagent' : ''}. Each is marked on the step that made it, in the colour of memory updates.${memory().unplaced ? ` ${fmtN(memory().unplaced)} of them are on steps not loaded or not shown.` : ''}`}
              data-memory-figure><dt>memory updates</dt><dd data-memory>{fmtN(list().length)}</dd></div>
          }</Show>
        </dl>
      </Show>
      <div class={styles.actions}>
        <HiddenBoxes boxes={boxes} />
        <Show when={kustoLink(read()?.data?.session_kql_url)}>{href =>
          <a class={styles.button} href={href()} target="_blank" rel="noopener noreferrer"><Icon glyph="external" small />Open session in Kusto</a>
        }</Show>
        <button type="button" class={styles.button} onClick={() => {
          saveFlowFilters(props.shell.ctx, props.entry.id, applied()); props.shell.changeTab('kql')
        }}><Icon glyph="command" small />Query in Kusto</button>
        <button type="button" class={styles.toggle} aria-pressed={evidence() ? 'true' : 'false'}
          onClick={() => { useEvidence(true); setEvidence(value => !value) }}>
          <Icon glyph={evidence() ? 'flow' : 'sources'} small />{evidence() ? 'Show Flow' : 'Source steps'}</button>
      </div>
    </header>

    <Show when={summary() && (filtered() || !pages.complete() || pages.more())}>
      <p class={styles.loaded} title="The numbers of the steps loaded below, not of the whole session. Load older steps to widen the range.">
        <strong>{loadedLine({ steps: loadedSteps(model().events, countedSteps(steps())), requests: loaded().requests }, pages.summary(), filtered())}</strong>
        <span>{loadedFigures(loaded())}</span>
      </p>
    </Show>

    <Show when={flowScope()?.subagent}>
      <p class={styles.scopeNote} role="status">
        <Icon glyph="agents" small />
        <span>{agentScope() ? "This subagent's own steps. The numbers below count only them."
          : applied()?.whole ? 'The whole session of the main agent, every agent included.'
            : 'No steps are recorded for this subagent, so the whole session is shown.'}</span>
        <Show when={agentScope() || applied()?.whole}>
          <button type="button" class={styles.button} onClick={toggleWhole}>
            {applied()?.whole ? 'Show this subagent only' : 'Show the whole session'}</button>
        </Show>
      </p>
    </Show>

    <Show when={!agentScope() && summary() && requestsOnlyNote(summary()!)}>{note =>
      <p class={styles.scopeNote} role="status" data-requests-only><Icon glyph="sources" small /><span>{note()}</span></p>
    }</Show>

    <Show when={usedEvidence()}>
      <div hidden={!evidence()}><Loading fallback={<PanelState state="loading" />}><SourceSteps {...props} /></Loading></div>
    </Show>

    <div class={styles.flow} hidden={evidence()}>
      <Box boxes={boxes} id="filters" label="Filters" class={styles.cornerBox} controls={['fold', 'hide']} corner>
      <form class={styles.filters} role="search" aria-label="Flow filters" onSubmit={submit}>
        <div class={styles.filterRow}>
          <div class={styles.pills} role="group" aria-label="Event types"><For each={quick}>{([value, label]) =>
            <button type="button" class={styles.pill} aria-pressed={pressed(value) ? 'true' : 'false'} onClick={() => preset(value)}>{label}</button>
          }</For></div>
          <label class={styles.search}>
            <Icon glyph="search" small />
            <input class={styles.searchInput} type="search" maxlength={160} value={draft().q}
              aria-label={draft().category === 'prompts' ? 'Search prompt text' : 'Search events'}
              placeholder={draft().category === 'prompts' ? 'Search prompt text' : 'Search events, tools, models and messages'}
              onInput={event => update('q', event.currentTarget.value)} />
          </label>
          <button type="submit" class={styles.primary}>Apply</button>
          <Show when={matchCount()}>{text => <span class={styles.matchCount} role="status" title="Matching grouped steps and turns in the loaded results">{text()}</span>}</Show>
          <button type="button" class={styles.toggle} aria-expanded={more() ? 'true' : 'false'} aria-controls={`${id}-more`}
            onClick={() => setMore(value => !value)}><Icon glyph="filter" small />More filters</button>
          <Show when={Object.entries(applied() ?? {}).some(([key, value]) => key !== 'whole' && value)}>
            <button type="button" class={styles.button} onClick={reset}><Icon glyph="close" small />Reset filters</button>
          </Show>
        </div>
        <div id={`${id}-more`} class={styles.more} hidden={!more()}>
          <label class={styles.field}>Category
            <select class={styles.input} value={draft().category} onChange={event => update('category', event.currentTarget.value)}>
              <option value="">All categories</option>
              <For each={categories}>{value => <option value={value}>{value === 'prompts' ? 'User prompts only' : labelOf(value)}</option>}</For>
            </select>
          </label>
          <Show when={draft().category === 'skills'} fallback={choices('tool_name', 'Tool name', scope()?.tools)}>
            {choices('skill_name', 'Skill name', scope()?.skills)}
            <label class={styles.field}>Skill evidence
              <select class={styles.input} value={draft().skill_phase} onChange={event => update('skill_phase', event.currentTarget.value)}>
                <option value="">All evidence</option>
                <For each={['loaded', 'invoked', 'reported', 'resolved']}>{value => <option value={value}>{skillPhase(value)}</option>}</For>
              </select>
            </label>
          </Show>
          {choices('flow_agent', 'Agent ID', scope()?.agents)}
          <label class={styles.field}>Time range
            <select class={styles.input} value={draft().range} onChange={event => update('range', event.currentTarget.value)}>
              <option value="whole">Whole session</option>
              <option value="900" disabled={bound() == null}>Last 15 min of session</option>
              <option value="3600" disabled={bound() == null}>Last hour of session</option>
              <option value="custom">Custom range</option>
            </select>
          </label>
          <Show when={draft().range === 'custom'}>
            <label class={styles.field}>From (local)<input class={styles.input} type="datetime-local" value={draft().start} onInput={event => update('start', event.currentTarget.value)} /></label>
            <label class={styles.field}>To (local)<input class={styles.input} type="datetime-local" value={draft().end} onInput={event => update('end', event.currentTarget.value)} /></label>
          </Show>
          <Show when={draft().category !== 'skills'}>
            <label class={styles.check}><input type="checkbox" checked={draft().failed} onChange={event => update('failed', event.currentTarget.checked)} />Failures only</label>
          </Show>
        </div>
        <Show when={problem()}><p class={styles.problem} role="alert">{problem()}</p></Show>
      </form>
      </Box>

      <Resource read={read} current={pages.loadedAll}>{() => <>
        <Show when={steps().length}>
          <Box boxes={boxes} id="map" label="Session map" class={styles.cornerBox} controls={['fold', 'hide']} corner>
            <FlowMap steps={steps()} scopeAgent={scopeAgent()} visible={visible()} selected={selected()} partial={pages.more()} memory={memory().placed}
              commits={recordRead()?.data?.commits} pick={id => { uncover(id); select(id); setReveal({ id }) }} openSkill={name => props.shell.open({ type: 'skill', name })} />
          </Box>
        </Show>
        {/* The turns of the whole flow, to reach one whose steps are not loaded yet. */}
        <Show when={marks().length > 1 && pages.more()}>
          <Box boxes={boxes} id="turns" label="Turns not loaded yet" class={styles.cornerBox} controls={['fold', 'hide']} corner>
            <TurnScrubber marks={marks()} loadedFrom={pages.oldest()} visible={visible()} hover={hover} pick={mark => void pick(mark)} />
          </Box>
        </Show>
        <Box boxes={boxes} id="chart" label="Steps" class={styles.chart} head={<div class={styles.toolbar}>
          <Segmented label="How the steps are drawn" value={mode()} onChange={setMode} options={[
            { id: 'diagram', label: 'Diagram', glyph: 'flow' },
            { id: 'causal', label: 'Causal Graph', glyph: 'flow' },
            { id: 'timeline', label: 'List', glyph: 'events' },
            { id: 'chart', label: 'Table', glyph: 'table' }]} />
          <Show when={mode() !== 'causal'}>
            <div class={styles.readingMode}>Thinking:
              <Segmented label="Thinking display" value={thinkingMode()} onChange={setThinkingMode} options={[
                { id: 'inline', label: 'Inline' }, { id: 'compact', label: 'Compact' }, { id: 'off', label: 'Off' }]} />
            </div>
          </Show>
          <Show when={mode() === 'timeline'}>
            <Segmented label="Row density" value={density()} onChange={setDensity} options={[
              { id: 'compact', label: 'Compact rows: one line per call', glyph: 'menu', iconOnly: true },
              { id: 'comfortable', label: 'Comfortable rows: the command on a second line', glyph: 'density', iconOnly: true }]} />
          </Show>
          <Show when={mode() === 'chart'}>
            <Tooltip label="Collapse runs" pressed={collapsing()} class={styles.iconButton}
              text={collapsing() ? 'Show every step on its own row' : 'One row for each run of 3 or more steps that call the same tool or program in a row'}
              onClick={() => { setRuns(collapsing() ? 'each' : 'collapsed'); setExpandedRuns(new Set<string>()) }}><Icon glyph="layout" small /></Tooltip>
            <Tooltip label="Reset columns" text="Back to the default column widths and order, with every column shown" class={styles.iconButton}
              disabled={isDefault(widthState())} onClick={() => keepWidths(emptyWidths())}><Icon glyph="refresh" small /></Tooltip>
            <Show when={arranged().hidden.length}>
              <span class={styles.hiddenLanes}>
                <Menu label={`Hidden columns (${arranged().hidden.length})`} items={[
                  ...arranged().hidden.map(column => ({ id: column.id, label: `Show ${columnName(column.id)}`, onSelect: () => showColumn(column.id) })),
                  { id: '#all', label: 'Show all columns', onSelect: () => keepWidths({ ...widthState(), hidden: [] }) },
                ]} />
              </span>
            </Show>
          </Show>
          <span class={styles.count} aria-live="polite">{pages.complete()
            ? `${fmtN(Math.max(0, pages.matched() - pages.oldest()))} of ${fmtN(pages.matched() - pages.first())} ${filtered() ? 'matching ' : ''}events loaded`
            : `${fmtN(Math.max(0, pages.matched() - pages.oldest()))} ${filtered() ? 'matching ' : ''}events loaded; older events are read on demand`}</span>
          <Show when={changes()?.length}>
            <span class={styles.memoryNav} data-memory-nav>
              <span class={styles.memorySwatch} aria-hidden="true" />
              <span title="Memory and instruction file updates: the steps that made them carry a mark in this colour">{currentChange()
                ? `memory update ${fmtN(changes()!.filter(change => change.ts < currentChange()!.ts).length + 1)} of ${fmtN(changes()!.length)}`
                : `${fmtN(changes()!.length)} memory ${changes()!.length === 1 ? 'update' : 'updates'}`}</span>
              <Tooltip label="Previous memory update" text="Go to the step of the memory update before this one" class={styles.iconButton}
                onClick={() => jumpMemory(-1)}><Icon glyph="prev" small /></Tooltip>
              <Tooltip label="Next memory update" text="Go to the step of the next memory update" class={styles.iconButton}
                onClick={() => jumpMemory(1)}><Icon glyph="next" small /></Tooltip>
            </span>
          </Show>
          <div class={styles.paging}>
            <OlderButtons pages={pages} />
            <Tooltip label="Jump to newest" text="Scroll to the newest step" class={styles.iconButton}
              disabled={!rows().length} onClick={() => {
                const last = rows().at(-1)
                if (last) setReveal({ id: last.id })
              }}><Icon glyph="last" small /></Tooltip>
          </div>
          <BoxControls boxes={boxes} id="chart" label="Steps" />
        </div>}>
        <Show when={pages.loading()}><p class={styles.notice} role="status"><Icon glyph="refresh" small />{pages.progress() ? loadProgressText(pages.progress()!) : 'Loading older events…'}</p></Show>
        <DroppedNotice dropped={pages.dropped} retry={() => { pages.retry(); read.retry() }} />
        <Show when={pages.problem()}><p class={styles.problem} role="alert">Could not load older events: {pages.problem()}</p></Show>
        <Show when={missing()}><p class={styles.notice} role="status">No event matches this reference.</p></Show>
        <Show when={mode() === 'diagram' && rows().length}><p class={styles.dCaption} data-diagram-caption>{DIAGRAM_CAPTION}</p></Show>
        {/* The reader sets the height of the steps (the list or chart scroll box takes --size-block); the width is the
            drawer's own grip. While the box is expanded or full screen it fills that room, and its grip is away. */}
        <Resizable id="flow-steps" label="Steps" target={`.${styles.list}, .${styles.chartList}`}
          disabled={boxes.is('expand', 'chart') || boxes.full('chart')} block={{ min: 160, max: () => Math.max(640, innerHeight * 4) }}>
        <FlowContextPane summaryFirst shell={props.shell} agentId={props.entry.id} session={props.session()} events={model().events} ready={read()?.data != null}>
        <FlowReading value={reading}>
        <div class={styles.body} data-inspecting={picked() ? 'true' : 'false'}>
          <Show when={mode() !== 'causal'} fallback={
            <FlowCausalGraph steps={steps()} selected={selected()} reveal={reveal()} pick={select}
              diagram={id => { setMode('diagram'); showStep(id) }} />
          }>
          <Show when={mode() !== 'timeline' && rows().length} fallback={
            <StepList rows={rows()} day={day()} selected={selected()} select={select} hover={hover} reveal={reveal()} compact={compact()}
              initial={opening} toggleSpan={toggleSpan} memory={memory().byStep}
              onStart={older} onRange={range} empty={filtered() ? 'No events match these filters.' : 'No events reported for this flow.'} />
          }>
            <FlowChart rows={chartRows()} columns={arranged().shown} widths={chartWidths()} day={day()} tracks={tracks()} scales={scales()} repeats={repeats()}
              scopeAgent={scopeAgent()} turns={turns()} growth={growth()} memory={memory().byStep} selected={selected()} select={select} hover={hover} reveal={reveal()} onStart={older} onRange={range}
              initial={opening} toggleSpan={toggleSpan} toggleRun={toggleRun} close={() => select(undefined)}
              moveColumn={placeColumn} hideColumn={id => showColumn(id, false)} resize={resize}
              diagram={mode() === 'diagram' ? { lanes: lanes() } : undefined} />
          </Show>
          </Show>
          <Show when={picked()}>{step =>
            <StepInspector step={step()} close={() => select(undefined)} evidence={openSource} evidenceMissing={tabIncluded('evidence', offlineCopy()?.layers) ? undefined : notIncluded('evidence')} openAgent={goToAgent} open={detail => props.shell.open(detail)}
              memory={current => <Show when={memory().byStep.get(current.id)}>{marks => <StepMemory tab={props} marks={marks()} />}</Show>}
              thinking={call => <Show when={allBlocks() !== step().id && (call.thinking_block_count || call.thinking_preview?.length ||
                call.thinking_dropped_blocks || call.thinking_dropped_reasons?.length)} fallback={<Show when={read()?.data?.session_id}>{session =>
                <ThinkingBlocks ctx={props.shell.ctx} session={session()} call={call} />}</Show>}>
                <ThinkingStripe step={step()} inspector />
              </Show>} />
          }</Show>
        </div>
        </FlowReading>
        </FlowContextPane>
        </Resizable>
        </Box>
      </>}</Resource>
    </div>
    <HoverCard hover={hover} />
  </div>
}
