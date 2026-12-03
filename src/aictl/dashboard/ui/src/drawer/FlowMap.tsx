import { createMemo, createSignal, createUniqueId, For, onCleanup, Show } from 'solid-js'
import { fmtDur, fmtN, fmtNum, fmtRate, fmtUsdEach, stampSec } from '../design/format'
import { V2HoverCard } from '../panels/v2/V2Visuals'
import { Icon } from '../ui/Icon'
import { InfoBadge, InfoCardHead } from '../ui/InfoCard'
import { Segmented } from '../ui/Segmented'
import { workLabels } from './chartModel'
import { laneText } from './diagramModel'
import { useFlowReading } from './FlowEvidence'
import { stepKindLabels } from './FlowParts'
import { clockTime, failedEvent } from './flowModel'
import { failureText } from './flowEvidenceModel'
import { MapHoverCard, usageDetail, type MapAnchor, type MapDetail } from './MapHoverCard'
import { cacheHit, costSeries, costText, inputSeries, outputSeries, stack, totalUsage, usageValue, type UsageLane } from './mapUsage'
import {
  axisOf, binsOf, COMMIT_MARK_PX, commitMarks, commitsOf, contextPath, contextPoints, FAIL_MARK_PX, failureMarks, labelMarks, placeSteps, skillMarks,
  emptyUsage, spanBars, stepAt, ticksOf, timeAt, tokensIn, turnsOf, usageBins, usageCount, WORK_BINS, workTotals, type UsageBin, type WorkTotal,
} from './mapModel'
import { stepTitle, waitLabel, type Step } from './flowSteps'
import { path } from './shared'
import styles from './flow.module.css'

// How the cost and token lanes are drawn, remembered per browser: the sum of each stretch of time, or the running total.
const USAGE_VIEW_KEY = 'aictl-pref-flow-usage-view'
export type UsageView = 'stretch' | 'running'
function storedUsageView(): UsageView {
  try { return localStorage.getItem(USAGE_VIEW_KEY) === 'running' ? 'running' : 'stretch' } catch { return 'stretch' }
}

const pct = (share: number) => `${+(Math.min(1, Math.max(0, share)) * 100).toFixed(3)}%`
/** The width of one character of the lane text, in px: how many characters of a label fit before the next mark. */
const CHAR_PX = 6.4
/** How many tools of the Other kind the key names before "+n more"; its hover names all. */
const OTHER_NAMED = 3

function LegendRow(p: { label: string; value: string; note?: string; title?: string; work?: string; ink?: string; total?: string; memory?: boolean }) {
  return <li title={p.title} data-usage-total={p.total} data-memory-key={p.memory || undefined}>
    <i class={styles.mapLine} aria-hidden="true" data-work={p.work} style={{ background: p.ink }} /><span>{p.label}</span>
    <strong>{p.value}<Show when={p.note}>{note => <small class={styles.keyCount}> · {note()}</small>}</Show></strong>
  </li>
}

// V2HoverCard keeps its anchor and its top-layer popover as siblings. Treat focus moves to
// the card's action buttons as internal; notify the anchor only when focus leaves both.
function skillCardFocus(group: HTMLDivElement) {
  group.addEventListener('focusout', event => {
    const from = event.target as HTMLElement
    if (group.contains(event.relatedTarget as Node | null)) {
      if (from.hasAttribute('data-map-skill')) event.stopPropagation()
    } else if (from.closest('[popover]')) {
      group.querySelector('[data-map-skill]')?.dispatchEvent(new FocusEvent('focusout', { bubbles: true }))
    }
  }, true)
}
/**
 * The share of the axis between two ticks (`room`: a label and two characters of space, at least 14 %), and between the
 * last tick and the end (`end`: the end's label is drawn before the end, so both labels fit).
 */
export function tickRoom(labelChars: number, widthPx: number) {
  const label = (labelChars + 2) * CHAR_PX / Math.max(1, widthPx)
  const room = Math.max(0.14, label)
  return { room, end: Math.max(room, 2 * label) }
}

/** The usage lanes: what each column sums, and what its hover says it counted. */
const usageMax: Record<UsageLane, (value: number) => string> = { cost: fmtUsdEach, in: fmtN, out: fmtN }
type ScrubLane = UsageLane | 'turns' | 'agents' | 'work' | 'context' | 'commits' | 'failed'
type Hover = MapAnchor & { x: number; kind: ScrubLane; mark?: number }

function lastAt<T>(items: readonly T[], x: number, position: (item: T) => number) {
  let low = 0, high = items.length
  while (low < high) {
    const mid = (low + high) >> 1
    if (position(items[mid]) <= x) low = mid + 1; else high = mid
  }
  return low - 1
}
const clockMs = (ts: number) => {
  const ms = Math.round(ts * 1000)
  return stampSec(ms / 1000) + (ms % 1000 ? `.${String(ms % 1000).padStart(3, '0')}` : '')
}

/** The running total as a stepped area over the axis: flat until a column adds to it, rising at that column, held to
 * the end of the loaded steps; 0 to 100 of the lane's height for 0 to its total. */
export function runningPath(bins: readonly UsageBin[], sofar: readonly number[], total: number): string {
  if (!bins.length || total <= 0) return ''
  const y = (value: number) => +(100 - value / total * 100).toFixed(2), x = (share: number) => +(share * 1000).toFixed(2)
  const points = bins.flatMap((bin, index) => [[x(bin.x), y(index ? sofar[index - 1] : 0)], [x(bin.x + bin.w), y(sofar[index])]])
  return `M${x(bins[0].x)},100 ${points.map(([px, py]) => `L${px},${py}`).join(' ')} L1000,${y(sofar.at(-1) ?? 0)} L1000,100 Z`
}

/**
 * The session map: the loaded steps on one time axis. Lanes, top to bottom: the turns with their prompts, the skills
 * used, the subagents, who had the clock (the model or a kind of tool), the context of each request, the cost and the
 * tokens in and out of the requests, the commits, and the failures. The pointer reads the step under it; a click
 * selects that step in the rows below.
 */
export function FlowMap(props: {
  steps: readonly Step[]; scopeAgent: string; visible?: readonly [number, number]; selected?: string
  pick: (id: string) => void; openSkill?: (name: string) => void
  /** Older steps of the flow are not loaded: the map says it shows the loaded ones. */
  partial?: boolean
  /** The memory and instruction file updates marked on the loaded steps: the key names their colour. */
  memory?: number
  /** The session's commits, as its record lists them (the Commits tab's rows); not given while they are not read. */
  commits?: readonly Record<string, unknown>[] | null
}) {
  const axis = createMemo(() => axisOf(props.steps))
  const bins = createMemo(() => binsOf(props.steps, axis()))
  const totals = createMemo(() => workTotals(props.steps))
  const failedWork = createMemo(() => totals().reduce((sum, t) =>
    ({ count: sum.count + t.failed, seconds: sum.seconds + t.failedSeconds }), { count: 0, seconds: 0 }))
  const turns = createMemo(() => turnsOf(props.steps, axis(), props.scopeAgent))
  const [width, setWidth] = createSignal(760)
  const capacity = () => width() / CHAR_PX
  // Unfiltered Flow reads session_timeline, whose older rows still carry hashes. Reuse the Loaded
  // pane's session-scoped answer, not one full skill detail request per digest.
  const reading = useFlowReading()
  const aliasesRead = reading?.ctx.detail<{ skills?: { name: string; aliases?: string[] }[] }>(createMemo(() =>
    reading.session && props.steps.some(step => step.skills.some(use => use.name.startsWith('sha256:')))
      ? path(reading.ctx, '/api/board/agent', { id: reading.session, part: 'loaded' }) : undefined))
  const aliases = createMemo(() => new Map((aliasesRead?.()?.data?.skills ?? []).flatMap(skill =>
    (skill.aliases ?? []).map(ref => [ref, skill.name] as const))))
  const skillName = (name: string) => aliases().get(name) ?? name
  const skillGroups = createMemo(() => {
    const scale = axis()
    // skillMarks clusters consecutive uses in axis order. Keep each mark's actual steps for its actions.
    const ordered = props.steps.flatMap(step => step.skills.map(use => ({ name: skillName(use.name), ts: use.ts,
      failed: use.failed, step: step.id, x: scale.x(use.ts) }))).sort((a, b) => a.x - b.x)
    let offset = 0
    return skillMarks(props.steps, scale).map(mark => {
      const byName = new Map<string, typeof ordered>()
      for (const use of ordered.slice(offset, offset + mark.count)) {
        const group = byName.get(use.name)
        if (group) group.push(use)
        else byName.set(use.name, [use])
      }
      offset += mark.count
      return { mark: { ...mark, names: [...byName.keys()] }, groups: [...byName] }
    })
  })
  const skills = createMemo(() => labelMarks(skillGroups().map(group => group.mark), capacity()))
  const failures = createMemo(() => failureMarks(props.steps, axis(), FAIL_MARK_PX / width()))
  const spans = createMemo(() => spanBars(props.steps, axis(), props.scopeAgent))
  const context = createMemo(() => contextPoints(props.steps, axis(), props.scopeAgent))
  const contextMax = createMemo(() => Math.max(0, ...context().map(point => point.value)))
  const placed = createMemo(() => placeSteps(props.steps, axis()))
  const count = createMemo(() => usageCount(width()))
  const usage = createMemo(() => usageBins(props.steps, axis(), count(), props.scopeAgent))
  const loaded = createMemo(() => totalUsage(usage()))
  const costs = createMemo(() => costSeries(loaded()))
  const cacheRunning = createMemo(() => {
    let sum = 0
    return usage().map(bin => (sum += bin.cacheRead))
  })
  const knownCommits = createMemo(() => props.commits == null ? undefined : commitsOf(props.commits))
  const commits = createMemo(() => commitMarks(knownCommits() ?? [], props.steps, axis(), COMMIT_MARK_PX / width()))
  // A usage lane shows when some request reports its figure. It draws either the sum of each stretch of time (where the
  // spend was), each lane to the scale of its largest stretch, or the running total over the loaded steps (how fast it
  // grew), each lane to the scale of its own total.
  const [usageView, setUsageView] = createSignal<UsageView>(storedUsageView())
  const chooseUsageView = (view: string) => {
    const next: UsageView = view === 'running' ? 'running' : 'stretch'
    setUsageView(next)
    try { localStorage.setItem(USAGE_VIEW_KEY, next) } catch { /* not kept */ }
  }
  const usageLanes = createMemo(() => (['cost', 'in', 'out'] as const).flatMap(lane => {
    let sum = 0
    const sofar = usage().map(bin => (sum += usageValue[lane](bin)))
    const max = Math.max(0, ...usage().map(usageValue[lane]))
    return sum > 0 ? [{ lane, total: sum, sofar, max,
      series: lane === 'in' ? inputSeries : lane === 'out' ? outputSeries : costs() }] : []
  }))
  const usageLane = (lane: UsageLane) => usageLanes().find(item => item.lane === lane)
  const oneDay = () => {
    const first = axis().pieces[0], last = axis().pieces.at(-1)
    return !first || !last || new Date(first.from * 1000).toDateString() === new Date(last.to * 1000).toDateString()
  }
  // A hover, a title or a label names the day of its time: a clock time alone does not say which day.
  const time = (ts: number) => stampSec(ts)
  // A tick keeps the room of its own label from the next: "Nov 1 15:41:22" at the end never runs into the tick before it.
  const ticks = createMemo(() => {
    const { room, end } = tickRoom(stampSec(axis().pieces[0]?.from ?? 0).length, width())
    return ticksOf(axis(), room, end)
  })
  // On the axis the first and last ticks and each tick on a new day name the day; the others, on the same day as
  // the tick before, show the clock.
  const tickLabel = (index: number) => {
    const all = ticks(), ts = all[index].ts
    const before = all[index - 1]
    return index === 0 || all[index].end || !oneDay() && new Date(before.ts * 1000).toDateString() !== new Date(ts * 1000).toDateString()
      ? stampSec(ts) : clockTime(ts)
  }

  let plot!: HTMLDivElement
  let observer: ResizeObserver | undefined
  onCleanup(() => observer?.disconnect())
  const cardId = createUniqueId()
  const [hot, setHot] = createSignal<Hover>()
  const [skillTip, setSkillTip] = createSignal<Element>()
  const dismiss = () => setHot(undefined)
  const at = (clientX: number) => {
    const box = plot.getBoundingClientRect()
    return box.width ? Math.min(1, Math.max(0, (clientX - box.left) / box.width)) : 0
  }
  const scrub = (target: EventTarget | null, clientX: number, clientY: number, x: number) => {
    const el = target instanceof Element ? target : undefined
    const lane = el?.closest<HTMLElement>('[data-lane]')
    if (!lane || lane.dataset.lane === 'skills') { dismiss(); return }
    const kind = (lane.dataset.usageLane ?? lane.dataset.lane) as ScrubLane
    const index = el?.closest('[data-map-index]')?.getAttribute('data-map-index')
    if (['agents', 'commits', 'failed', 'turns'].includes(kind) && index == null) { dismiss(); return }
    setHot({ kind, mark: index != null ? Number(index) : undefined, lane, source: el?.closest('button') ?? undefined, clientX, clientY, x })
  }
  const stepIndex = createMemo(() => new Map(props.steps.map(s => [s.id, s])))
  const headline = (step: Step) => stepTitle(step.skills.some(use => aliases().has(use.name))
    ? { ...step, skills: step.skills.map(use => ({ ...use, name: skillName(use.name) })) } : step)
  const range = (x: number, w: number) => {
    const start = clockMs(timeAt(axis(), x)), end = clockMs(timeAt(axis(), x + w))
    return start === end ? start : `${start} – ${end}`
  }
  const kind = createMemo(() => hot()?.kind)
  const markIndex = createMemo(() => hot()?.mark)
  const column = createMemo(() => {
    const n = kind() === 'work' ? WORK_BINS : count()
    return Math.min(n - 1, Math.floor((hot()?.x ?? 0) * n))
  })
  const contextUnder = createMemo(() => kind() === 'context' ? context()[lastAt(context(), hot()!.x, p => p.x)] : undefined)
  const activeStep = createMemo(() => {
    if (kind() !== 'work') return
    const x = hot()!.x, step = stepAt(placed(), x)
    if (step && x >= axis().x(step.start) && x <= axis().x(step.kind === 'prompt' ? step.ts : step.end)) return step
  })
  const detail = createMemo((): MapDetail | undefined => {
    const lane = kind()
    if (!lane || skillTip()?.isConnected) return
    const mark = markIndex() ?? -1
    switch (lane) {
      case 'turns': {
        const t = turns()[mark]
        if (t) return { title: t.turn == null ? 'Turn (number not known)' : `Turn #${t.turn}`, time: time(t.ts), text: t.text, tone: 'prompt', footer: 'Click to jump to prompt' }
        break
      }
      case 'agents': {
        const s = spans()[mark]
        if (s) return { title: 'Subagent', time: time(stepIndex().get(s.step)!.ts), badge: s.outcome, text: s.text, tone: 'agent',
          facts: [{ label: 'Agent ID', value: s.agent, mono: true }], footer: 'Click to jump to step' }
        break
      }
      case 'commits': {
        const m = commits().marks[mark]
        if (m) return { title: m.commits.length === 1 ? 'Commit' : `${m.commits.length} commits`, time: time(m.ts), tone: 'change',
          facts: m.commits.map(c => ({ label: time(c.ts), value: `${c.sha} · ${c.subject || 'No subject recorded'}` })), footer: 'Click to jump to step' }
        break
      }
      case 'failed': {
        const m = failures()[mark]
        if (!m) break
        const step = stepIndex().get(m.step)!
        return { title: 'Failed', badge: `${m.count} failed ${m.count === 1 ? 'step' : 'steps'}`, time: time(m.ts), tone: 'error',
          text: headline(step), facts: [{ label: 'Step error', value: step.events.filter(failedEvent).map(e => e.redacted ? 'Redacted' : failureText(e)).filter(Boolean).join('; ') || 'No error detail reported' }],
          footer: 'Click to jump to step' }
      }
      case 'work': {
        const col = column()
        const bin = bins().find(b => Math.round(b.x * WORK_BINS) === col)
        const active = activeStep()
        return { title: 'Time spent', time: range(col / WORK_BINS, 1 / WORK_BINS), badge: active && stepKindLabels[active.kind],
          text: active ? headline(active) : 'No active step here', work: bin?.parts.map(p => ({ key: p.work,
            name: p.work === 'failed' ? 'Failed' : laneText[p.work].name, value: `${fmtRate(p.share)} · ${fmtDur(p.seconds)}` })),
          footer: 'Click to jump to step' }
      }
      case 'context': {
        const point = contextUnder()
        const step = point && stepIndex().get(point.step)
        return { title: 'Context window', time: step ? time(step.call?.ts ?? step.ts) : '',
          text: step ? headline(step) : 'No context reported yet', metrics: [
            { label: 'Context tokens', value: fmtNum(point?.value) }, { label: '% of max', value: fmtRate(point && contextMax() ? point.value / contextMax() : null) }] }
      }
      default: {
        const item = usageLane(lane)
        if (!item) break
        const n = count(), col = mark < 0 ? column() : Math.round((usage()[mark]?.x ?? 0) * n)
        const index = mark < 0 ? lastAt(usage(), col, b => Math.round(b.x * n)) : mark
        const previous = usage()[index], x = col / n
        const bin = previous && Math.round(previous.x * n) === col ? previous : emptyUsage(x, 1 / n, 0, 0)
        return usageDetail(lane, bin, range(x, 1 / n), item.sofar[index] ?? 0, usageView() === 'running', costs())
      }
    }
  })
  const chosen = createMemo(() => placed().find(item => item.step.id === props.selected))
  const shade = createMemo(() => {
    if (!props.visible) return undefined
    const from = axis().x(props.visible[0]), to = axis().x(props.visible[1])
    return { x: from, w: Math.max(0, to - from) }
  })
  const lanes = createMemo(() => ([
    ['turns', 'Turns', turns().length], ['skills', 'Skills', skills().length], ['agents', 'Subagents', spans().length],
    ['work', 'Time spent', bins().length], ['context', 'Context', context().length], ['cost', 'Cost', usageLane('cost')],
    ['tokens-in', 'Tokens in', usageLane('in')], ['tokens-out', 'Tokens out', usageLane('out')],
    ['commits', 'Commits', commits().marks.length], ['failed', 'Failed', failures().length],
  ] as const).filter(([, , visible]) => visible))
  const pauses = () => axis().breaks.length
  // The key names each colour as the diagram names its lane, with the time that kind of work took. What remains in
  // Other is named by its tools, so "other" never hides where the time went.
  const keyLabel = (total: WorkTotal) => total.work === 'other' && total.tools.length
    ? `${laneText.other.name}: ${total.tools.slice(0, OTHER_NAMED).map(tool => tool.name).join(', ')}${total.tools.length > OTHER_NAMED ? ` +${total.tools.length - OTHER_NAMED} more` : ''}`
    : laneText[total.work].name
  const keyTitle = (total: WorkTotal) => {
    const model = total.work === 'model'
    const tools = total.tools.length ? ` Tools: ${total.tools.map(tool => `${tool.name} ${fmtN(tool.count)} ${tool.count === 1 ? 'call' : 'calls'}, ${fmtDur(tool.seconds)}`).join('; ')}.` : ''
    return `${model ? 'Model requests: the time from sending each request to its reply' : `Tool calls: ${workLabels[total.work]}`}, summed over ${fmtN(total.count)} ${model ? 'requests' : 'calls'}${total.failed ? `; ${fmtN(total.failed)} failed` : ''}. Requests and calls that ran at the same time each count in full.${tools}`
  }
  const readout = () => [`${fmtDur(axis().active)} of activity`,
    pauses() ? `${waitLabel(axis().paused)} paused in ${fmtN(pauses())} ${pauses() === 1 ? 'pause' : 'pauses'}` : '',
    props.partial ? 'loaded steps only' : ''].filter(Boolean).join(' · ')

  return <section class={styles.map} aria-label="Session map">
    <div class={styles.mapGrid}>
      <div class={styles.laneNames} aria-hidden="true">
        <For each={lanes()}>{([id, name]) => <span class={styles.laneName} data-lane={id} data-lane-name>{name}</span>}</For>
      </div>
      <div ref={node => {
        plot = node
        if (typeof ResizeObserver === 'function') {
          observer = new ResizeObserver(entries => { const box = entries[0]?.contentRect; if (box?.width) setWidth(box.width) })
          observer.observe(node)
        }
      }} class={styles.mapPlot} role="group" aria-label="Session map lanes" data-map-plot
        onPointerMove={event => { if (event.pointerType !== 'touch') scrub(event.target, event.clientX, event.clientY, at(event.clientX)) }}
        onPointerOver={event => { if (event.pointerType !== 'touch') scrub(event.target, event.clientX, event.clientY, at(event.clientX)) }}
        onPointerLeave={dismiss} onPointerCancel={dismiss}
        onFocusIn={event => {
          const el = event.target as HTMLElement, box = el.getBoundingClientRect()
          scrub(el, box.left + box.width / 2, box.top, at(box.left + box.width / 2))
        }} onFocusOut={dismiss}
        onClick={event => {
          if ((event.target as Element).closest('button, [popover]')) return
          const step = stepAt(placed(), at(event.clientX))
          if (step) props.pick(step.id)
        }}>
        <Show when={turns().length}>
          <div class={styles.lane} data-lane="turns">
            <For each={turns()}>{(turn, i) => {
              const px = () => turn.w * width(), numText = String(turn.turn ?? '–'), minNumPx = numText.length * 7.5 + 10
              return <button type="button" class={styles.mapTurn} data-map-turn data-map-index={i()} style={{ 'inset-inline-start': pct(turn.x), 'inline-size': pct(turn.w) }}
                aria-label={`Turn ${turn.turn ?? '(number not known)'} at ${time(turn.ts)}: ${turn.text}`} onClick={() => props.pick(turn.step)}>
                <Show when={px() >= minNumPx}><strong>{numText}</strong></Show><Show when={px() >= minNumPx + 42}><span>{turn.text}</span></Show></button>
            }}</For>
          </div>
        </Show>
        <Show when={skills().length}>
          <div class={styles.lane} data-lane="skills" ref={el => {
            el.addEventListener('toggle', e => {
              if (!(e.target instanceof HTMLElement) || !e.target.hasAttribute('popover')) return
              if ((e as ToggleEvent).newState === 'open') { dismiss(); setSkillTip(e.target) }
              else if (skillTip() === e.target) setSkillTip(undefined)
            }, true)
          }}>
            <For each={skills()}>{(mark, i) => <div data-skill-card ref={skillCardFocus}>
              <V2HoverCard tabIndex={-1} tone="tool" label={mark.names.join(', ')}
                style={{ position: 'absolute', 'inset-block': '0', 'z-index': 1,
                  [mark.side === 'start' ? 'inset-inline-end' : 'inset-inline-start']: pct(mark.side === 'start' ? 1 - mark.x : mark.x) }}
                detail={<>
                  <InfoCardHead
                    title={mark.names.length <= 2 ? mark.names.join(', ') : `${mark.names[0]} +${mark.names.length - 1} skills`}
                    time={time(mark.ts)} icon={<Icon glyph="spark" small />}
                    meta={<InfoBadge tone="accent">{fmtNum(mark.count)} {mark.count === 1 ? 'use' : 'uses'}</InfoBadge>} />
                  <div style={{ 'max-height': '15rem', 'overflow-y': 'auto', display: 'grid', gap: '.25rem', 'padding-inline-end': '.15rem' }}>
                    <For each={skillGroups()[i()].groups}>{([name, uses]) => {
                      const failed = uses.some(u => u.failed)
                      return <section aria-label={name} style={{ display: 'flex', 'align-items': 'center', gap: '.4rem', padding: '.22rem 0', 'border-bottom': '1px solid var(--color-border-subtle)' }}>
                        <strong style={{ flex: '1 1 auto', 'min-width': 0, overflow: 'hidden', 'text-overflow': 'ellipsis', 'white-space': 'nowrap', 'font-size': 'var(--text-xs)' }} title={name}>{name}</strong>
                        <Show when={uses.length > 1}><span style={{ color: 'var(--color-muted)', 'font-size': 'var(--text-xs)', 'white-space': 'nowrap' }}>×{uses.length}</span></Show>
                        <Show when={failed}><InfoBadge tone="bad">Failed</InfoBadge></Show>
                        <Show when={props.openSkill}><button class={styles.button} type="button" data-open-skill
                          aria-label={`Open skill ${name}`} onClick={() => props.openSkill?.(name)}>Open</button></Show>
                        <button class={styles.button} type="button" data-jump-skill
                          aria-label={`Jump to step for ${name} at ${time(uses[0].ts)}`} onClick={() => props.pick(uses[0].step)}>Step</button>
                      </section>
                    }}</For>
                  </div>
                </>}>
                <button type="button" class={styles.mapSkill} data-map-skill data-side={mark.side}
                  style={{ position: 'relative', height: '100%' }}
                  aria-label={`${mark.count === 1 ? 'Skill' : `${mark.count} skill uses`} at ${time(mark.ts)}: ${mark.names.join(', ')}`}
                  onKeyDown={event => {
                    if (event.key !== 'Tab' || event.shiftKey) return
                    const first = event.currentTarget.closest('[data-skill-card]')?.querySelector<HTMLButtonElement>('[popover] button')
                    if (first) { event.preventDefault(); first.focus() }
                  }}
                  onClick={() => props.pick(mark.step)}>
                  <i class={styles.diamond} /><Show when={mark.label}><span>{mark.label}</span></Show></button>
              </V2HoverCard></div>
            }</For>
          </div>
        </Show>
        <Show when={spans().length}>
          <div class={styles.lane} data-lane="agents">
            <For each={spans()}>{(span, i) =>
              <button type="button" class={styles.mapSpan} data-map-index={i()} data-outcome={span.outcome} style={{ 'inset-inline-start': pct(span.x), 'inline-size': `max(3px, ${pct(span.w)})` }}
                aria-label={`Subagent ${span.agent.slice(0, 8)}, ${span.outcome}: ${span.text}`} onClick={() => props.pick(span.step)} />
            }</For>
          </div>
        </Show>
        <Show when={bins().length}>
          <div class={styles.lane} data-lane="work">
            <svg class={styles.mapSvg} viewBox="0 0 1000 100" preserveAspectRatio="none" aria-hidden="true">
              <For each={bins()}>{bin => {
                let top = 100
                return <For each={bin.parts}>{part => {
                  const height = part.share * 100
                  top -= height
                  return <rect class={styles.mapPart} data-work={part.work} x={+(bin.x * 1000).toFixed(2)} y={+top.toFixed(2)}
                    width={+(bin.w * 1000 + 0.3).toFixed(2)} height={+height.toFixed(2)} />
                }}</For>
              }}</For>
            </svg>
          </div>
        </Show>
        <Show when={context().length}>
          <div class={styles.lane} data-lane="context">
            <svg class={styles.mapSvg} viewBox="0 0 1000 100" preserveAspectRatio="none" aria-hidden="true">
              <path class={styles.mapContext} d={contextPath(context(), contextMax())} />
            </svg>
            <span class={styles.mapMax}>max {fmtN(contextMax())}</span>
          </div>
        </Show>
        {/* Cost, tokens in and tokens out: a column per stretch of the axis, its hover the exact sum and what it counts. */}
        <For each={usageLanes()}>{item =>
          <div class={styles.lane} data-lane={item.lane === 'cost' ? 'cost' : `tokens-${item.lane}`} data-usage-lane={item.lane}>
            <svg class={styles.mapSvg} viewBox="0 0 1000 100" preserveAspectRatio="none" aria-hidden="true">
              <Show when={usageView() === 'running'}>
                <path class={styles.mapRunning} data-running={item.lane} data-series={item.lane === 'in' ? 'nonCached' : undefined} d={runningPath(usage(), item.sofar, item.total)} />
                <Show when={item.lane === 'in' && loaded().cacheRead > 0}><path class={styles.mapCached} data-series="cacheRead"
                  d={runningPath(usage(), cacheRunning(), item.total)} /></Show>
              </Show>
              <For each={usage()}>{(bin, index) => {
                const x = bin.x * 1000, w = bin.w * 1000
                return <g data-usage-bin data-map-index={index()}>
                  <rect class={styles.mapHit} x={x} y={0} width={w} height={100} />
                  <Show when={usageView() === 'stretch'}>
                    <For each={stack(item.series, bin, item.max)}>{part =>
                      <rect class={styles.mapStretch} data-stretch={item.lane} data-series={part.key} fill={part.ink}
                        x={x + 0.08 * w} y={part.y} width={0.84 * w} height={part.height} />}</For>
                  </Show></g>
              }}</For>
            </svg>
            <span class={styles.mapMax}>{usageView() === 'running' ? `total ${usageMax[item.lane](item.total)}` : `max ${usageMax[item.lane](item.max)}`}</span>
          </div>
        }</For>
        <Show when={commits().marks.length}>
          <div class={styles.lane} data-lane="commits">
            <For each={commits().marks}>{(mark, i) =>
              <button type="button" class={styles.mapCommit} data-map-index={i()} data-map-commit style={{ 'inset-inline-start': pct(mark.x) }}
                aria-label={`${mark.commits.length === 1 ? 'Commit' : `${mark.commits.length} commits`} at ${time(mark.ts)}: ${mark.commits.map(commit => commit.sha.slice(0, 7)).join(', ')}`}
                onClick={() => props.pick(mark.step)}><Icon glyph="commit" small /><Show when={mark.commits.length > 1}><span>{mark.commits.length}</span></Show></button>
            }</For>
          </div>
        </Show>
        <Show when={failures().length}>
          <div class={styles.lane} data-lane="failed">
            <For each={failures()}>{(mark, i) =>
              <button type="button" class={styles.mapFail} data-map-index={i()} data-map-fail style={{ 'inset-inline-start': pct(mark.x) }}
                aria-label={`${mark.count === 1 ? 'A failed step' : `${mark.count} failed steps`} at ${time(mark.ts)}`}
                onClick={() => props.pick(mark.step)}><Icon glyph="warn" small /><Show when={mark.count > 1}><span>{mark.count}</span></Show></button>
            }</For>
          </div>
        </Show>
        {/* A pause is a see-through hatch over the lanes' backgrounds and under their marks (the plot's stacking: lane
            backgrounds, then the pause, then the marks and charts at z-index 1), so a mark in or near a pause stays in
            full view at any time range. It takes no pointer: the marks keep their hover and click; its own hover is on
            the axis below. */}
        <For each={axis().breaks}>{pause =>
          <span class={styles.mapBreak} data-map-break aria-hidden="true" style={{ 'inset-inline-start': pct(pause.x), 'inline-size': pct(pause.w) }} />
        }</For>
        <Show when={chosen()}>{item => <span class={styles.mapChosen} aria-hidden="true" style={{ 'inset-inline-start': pct(item().x0) }} />}</Show>
        <Show when={hot() && !skillTip()}><span class={styles.mapCursor} aria-hidden="true" style={{ 'inset-inline-start': pct(hot()!.x) }} /></Show>
      </div>
      <span />
      <div class={styles.mapAxis} aria-hidden="true">
        <Show when={shade()}>{range =>
          <span class={styles.mapShade} title="The rows in view below" style={{ 'inset-inline-start': pct(range().x), 'inline-size': `max(3px, ${pct(range().w)})` }} />}</Show>
        <For each={axis().breaks}>{pause =>
          <span class={styles.mapAxisBreak} data-axis-break style={{ 'inset-inline-start': pct(pause.x), 'inline-size': `max(4px, ${pct(pause.w)})` }}
            title={`Paused ${waitLabel(pause.seconds)}: no step was recorded`} />
        }</For>
        <For each={ticks()}>{(tick, index) => <time data-end={tick.end ? 'true' : undefined} title={stampSec(tick.ts)} style={{ 'inset-inline-start': tick.end ? undefined : pct(tick.x) }}>{tickLabel(index())}</time>}</For>
      </div>
    </div>
    <MapHoverCard id={cardId} detail={detail()} anchor={hot()} dismiss={dismiss} />
    <p class={styles.mapReadout} data-map-readout>{readout()}</p>
    <ul class={styles.workKey} aria-label="Where the time went" data-work-key>
      <li class={styles.keyLead}>Time spent, by colour:</li>
      <For each={totals()}>{total =>
        <LegendRow work={total.work} label={keyLabel(total)} value={fmtDur(total.seconds)} note={fmtN(total.count)} title={keyTitle(total)} />
      }</For>
      <Show when={failedWork().count}><LegendRow work="failed" label="Failed (included above)" value={fmtDur(failedWork().seconds)}
        note={fmtNum(failedWork().count)} title="Failed requests and tool calls are also counted in their work categories." /></Show>
      <Show when={pauses()}><LegendRow work="pause" label="Paused" value={waitLabel(axis().paused)} note={fmtN(pauses())}
        title="Time with no step recorded, in pauses longer than 30 s: waiting for a person, or the session was closed." /></Show>
      <Show when={props.memory}><LegendRow memory ink="var(--color-memory)" label="Memory update" value={fmtN(props.memory)}
        title="Steps that updated a memory or instruction file. A dashed mark means no tool call of the flow made the change." /></Show>
    </ul>
    <Show when={usageLanes().length || knownCommits()}>
      <ul class={styles.workKey} aria-label="Cost, tokens and commits of the loaded steps" data-usage-key>
        <li class={styles.keyLead} data-usage-view-choice={usageLanes().length ? '' : undefined}>
          <Show when={usageLanes().length}>
            <Segmented label="How cost and tokens are drawn" value={usageView()} onChange={chooseUsageView}
              options={[{ id: 'stretch', label: 'Per stretch' }, { id: 'running', label: 'Running total' }]} />
          </Show>
          <span>Totals of the loaded steps:</span></li>
        <Show when={usageLane('cost')}>
          <LegendRow total="cost" ink="var(--color-usage-cost)" label="Cost" value={costText(loaded().cost)}
            note={`${fmtNum(loaded().priced)} of ${fmtNum(loaded().requests)} priced`} title="Sum of reported cost_usd. Requests without a price do not contribute." />
          <For each={costs()}>{s => <LegendRow label={s.label} value={costText(s.value(loaded()))} ink={s.ink} />}</For>
        </Show>
        <Show when={usageLane('in')}>
          <LegendRow total="in" ink="var(--color-usage-in)" label="Tokens in" value={fmtNum(tokensIn(loaded()))}
            title="Uncached input + cache read + cache write for every loaded request." />
          <LegendRow label="Cache hit %" ink={inputSeries[0].ink} value={cacheHit(loaded())} title="Cache read divided by all input tokens." />
          <For each={inputSeries}>{s => <LegendRow label={s.label} ink={s.ink} value={fmtNum(s.value(loaded()))} />}</For>
          <Show when={usageView() === 'running'}><LegendRow label="Uncached + cache write" ink="var(--color-usage-in)"
            value={fmtNum(loaded().input + loaded().cacheWrite)} title="Upper band of the running input area; cache reads form the lower band." /></Show>
        </Show>
        <Show when={usageLane('out')}><LegendRow total="out" label="Tokens out" ink="var(--color-usage-out)" value={fmtNum(loaded().output)}
          title="Output tokens the model wrote, including tool calls." /></Show>
        <Show when={knownCommits()}>{list =>
          <LegendRow total="commits" ink="var(--color-text)" label="Commits" value={fmtNum(list().length - commits().outside)}
            note={commits().outside ? `${fmtNum(commits().outside)} outside the loaded steps` : undefined} />
        }</Show>
      </ul>
    </Show>
  </section>
}
