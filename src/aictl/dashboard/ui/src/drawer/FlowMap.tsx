import { createMemo, createSignal, For, onCleanup, Show } from 'solid-js'
import { fmtDur, fmtMoney, fmtN, fmtNum, fmtUsdEach, stampSec } from '../design/format'
import { V2HoverCard } from '../panels/v2/V2Visuals'
import { Icon } from '../ui/Icon'
import { InfoBadge, InfoCardHead } from '../ui/InfoCard'
import { Segmented } from '../ui/Segmented'
import { workLabels } from './chartModel'
import { laneText } from './diagramModel'
import { useFlowReading } from './FlowEvidence'
import { stepKindLabels } from './FlowParts'
import { clockTime } from './flowModel'
import {
  axisOf, binsOf, COMMIT_MARK_PX, commitMarks, commitsOf, contextPath, contextPoints, FAIL_MARK_PX, failureMarks, labelMarks, placeSteps, skillMarks,
  spanBars, stepAt, ticksOf, tokensIn, turnsOf, usageBins, usageCount, workTotals, type CommitMark, type UsageBin, type WorkTotal,
} from './mapModel'
import { stepTitle, totalsOf, waitLabel, type Step } from './flowSteps'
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
type UsageLane = 'cost' | 'in' | 'out'
const usageValue: Record<UsageLane, (bin: UsageBin) => number> = { cost: bin => bin.cost, in: tokensIn, out: bin => bin.output }
const usageMax: Record<UsageLane, (value: number) => string> = { cost: fmtUsdEach, in: fmtN, out: fmtN }

/** The hover of one column of a usage lane: the running total up to its end, its own exact value, what it counts and
 * the requests it holds. */
export function usageTitle(lane: UsageLane, bin: UsageBin, time: (ts: number) => string, sofar?: number) {
  const total = sofar == null ? '' : `${USAGE_NAME[lane]} so far ${usageMax[lane](sofar)}, by ${time(bin.to)}\nThis column: `
  return total + columnTitle(lane, bin, time)
}

const USAGE_NAME: Record<UsageLane, string> = { cost: 'Cost', in: 'Tokens in', out: 'Tokens out' }

function columnTitle(lane: UsageLane, bin: UsageBin, time: (ts: number) => string) {
  const when = bin.requests === 1 ? `1 request, its reply at ${time(bin.from)}` : `${fmtNum(bin.requests)} requests, replies from ${time(bin.from)} to ${time(bin.to)}`
  if (lane === 'cost') {
    const unpriced = bin.requests - bin.priced
    return `Cost ${fmtUsdEach(bin.cost)}: the price of ${fmtNum(bin.priced)} priced ${bin.priced === 1 ? 'request' : 'requests'}${unpriced ? `; ${fmtNum(unpriced)} without a price, not counted` : ''}\n${when}`
  }
  const uncounted = bin.requests - bin.counted
  const missing = uncounted ? `\n${fmtNum(uncounted)} ${uncounted === 1 ? 'request reports' : 'requests report'} no token counts, not counted` : ''
  return lane === 'in'
    ? `Tokens in ${fmtNum(tokensIn(bin))} = input ${fmtNum(bin.input)} + cache read ${fmtNum(bin.cacheRead)} + cache write ${fmtNum(bin.cacheWrite)}\n${when}${missing}`
    : `Tokens out ${fmtNum(bin.output)}: output tokens the model wrote, tool calls included\n${when}${missing}`
}

/** The running total as a stepped area over the axis: flat until a column adds to it, rising at that column, held to
 * the end of the loaded steps; 0 to 100 of the lane's height for 0 to its total. */
export function runningPath(bins: readonly UsageBin[], sofar: readonly number[], total: number): string {
  if (!bins.length || total <= 0) return ''
  const y = (value: number) => +(100 - value / total * 100).toFixed(2), x = (share: number) => +(share * 1000).toFixed(2)
  const points = bins.flatMap((bin, index) => [[x(bin.x), y(index ? sofar[index - 1] : 0)], [x(bin.x + bin.w), y(sofar[index])]])
  return `M${x(bins[0].x)},100 ${points.map(([px, py]) => `L${px},${py}`).join(' ')} L1000,${y(total)} L1000,100 Z`
}

/** The hover of a commit mark: each commit's short sha, time and subject. */
export function commitTitle(mark: CommitMark, time: (ts: number) => string) {
  const lines = mark.commits.map(commit => `${commit.sha.slice(0, 7)} · ${time(commit.ts)}${commit.subject ? ` · ${commit.subject}` : ''}`)
  return `${mark.commits.length === 1 ? 'Commit' : `${fmtNum(mark.commits.length)} commits`}\n${lines.join('\n')}\nClick: go to the step that made it`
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
  const usage = createMemo(() => usageBins(props.steps, axis(), usageCount(width())))
  const loaded = createMemo(() => totalsOf(props.steps))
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
    return sum > 0 ? [{ lane, total: sum, sofar, max }] : []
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
  const [hot, setHot] = createSignal<number>()
  const at = (event: MouseEvent) => {
    const box = plot.getBoundingClientRect()
    return box.width ? Math.min(1, Math.max(0, (event.clientX - box.left) / box.width)) : 0
  }
  const under = createMemo(() => hot() == null ? undefined : stepAt(placed(), hot()!))
  const chosen = createMemo(() => placed().find(item => item.step.id === props.selected))
  const shade = createMemo(() => {
    if (!props.visible) return undefined
    const from = axis().x(props.visible[0]), to = axis().x(props.visible[1])
    return { x: from, w: Math.max(0, to - from) }
  })
  const lanes = createMemo(() => [
    ...turns().length ? [{ id: 'turns', name: 'Turns', title: 'Each turn from its prompt to the next prompt. Select one to go to its prompt.' }] : [],
    ...skills().length ? [{ id: 'skills', name: 'Skills', title: 'Where a skill was used: the model called the Skill tool, or the tool recorded the skill as loaded or invoked.' }] : [],
    ...spans().length ? [{ id: 'agents', name: 'Subagents', title: 'Each subagent from its first loaded step to its last.' }] : [],
    ...bins().length ? [{ id: 'work', name: 'Time spent', title: 'Who had the clock: the share of each moment spent waiting for the model and inside each kind of tool call. Empty height is time with nothing running.' }] : [],
    ...context().length ? [{ id: 'context', name: 'Context', title: 'Tokens the model read for each request (input, cache read and cache write). A drop is a compaction.' }] : [],
    ...usageLane('cost') ? [{ id: 'cost', name: 'Cost', title: 'The price of the model requests, every agent\'s, at the time each reply arrived: per stretch of time, or as the running total, as the switch under the map chooses. Requests without a price are not counted.' }] : [],
    ...usageLane('in') ? [{ id: 'tokens-in', name: 'Tokens in', title: 'Tokens the model read (input + cache read + cache write), every agent\'s requests, at the time each reply arrived: per stretch of time, or as the running total, as the switch under the map chooses.' }] : [],
    ...usageLane('out') ? [{ id: 'tokens-out', name: 'Tokens out', title: 'Output tokens the model wrote (tool calls included), every agent\'s requests, at the time each reply arrived: per stretch of time, or as the running total, as the switch under the map chooses.' }] : [],
    ...commits().marks.length ? [{ id: 'commits', name: 'Commits', title: 'The session\'s commits, each at its time: what each git commit call printed or wrote in the reflog. Select one to go to the step that made it.' }] : [],
    ...failures().length ? [{ id: 'failed', name: 'Failed', title: 'Failed model requests and tool calls.' }] : [],
  ])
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
  const readout = () => {
    const step = under()
    if (step) {
      const took = step.end > step.start ? ` · ${fmtDur(step.end - step.start)}` : ''
      const title = step.skills.some(use => aliases().has(use.name))
        ? stepTitle({ ...step, skills: step.skills.map(use => ({ ...use, name: skillName(use.name) })) }) : stepTitle(step)
      return `${time(step.start)} · ${stepKindLabels[step.kind]} · ${title}${took}`
    }
    return [`${fmtDur(axis().active)} of activity`,
      pauses() ? `${waitLabel(axis().paused)} paused in ${fmtN(pauses())} ${pauses() === 1 ? 'pause' : 'pauses'} over 30 s, drawn as narrow breaks` : '',
      props.partial ? 'the loaded steps only' : ''].filter(Boolean).join(' · ')
  }

  return <section class={styles.map} aria-label="Session map">
    <div class={styles.mapGrid}>
      <div class={styles.laneNames} aria-hidden="true">
        <For each={lanes()}>{lane => <span class={styles.laneName} data-lane={lane.id} data-lane-name title={lane.title}>{lane.name}</span>}</For>
      </div>
      <div ref={node => {
        plot = node
        if (typeof ResizeObserver === 'function') {
          observer = new ResizeObserver(entries => { const box = entries[0]?.contentRect; if (box?.width) setWidth(box.width) })
          observer.observe(node)
        }
      }} class={styles.mapPlot} role="group" aria-label="Session map lanes" data-map-plot
        onPointerMove={event => { if (event.pointerType !== 'touch') setHot(at(event)) }} onPointerLeave={() => setHot(undefined)}
        onClick={event => {
          if ((event.target as Element).closest('button, [popover]')) return
          const step = stepAt(placed(), at(event))
          if (step) props.pick(step.id)
        }}>
        <Show when={turns().length}>
          <div class={styles.lane} data-lane="turns">
            <For each={turns()}>{turn =>
              <button type="button" class={styles.mapTurn} data-map-turn style={{ 'inset-inline-start': pct(turn.x), 'inline-size': pct(turn.w) }}
                title={`Turn ${turn.turn ?? '(number not known)'} · ${time(turn.ts)}\n${turn.text}\nClick: go to this prompt`}
                aria-label={`Turn ${turn.turn ?? '(number not known)'} at ${time(turn.ts)}: ${turn.text}`} onClick={() => props.pick(turn.step)}>
                <strong>{turn.turn ?? '–'}</strong><span>{turn.text}</span></button>
            }</For>
          </div>
        </Show>
        <Show when={skills().length}>
          <div class={styles.lane} data-lane="skills">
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
            <For each={spans()}>{span =>
              <button type="button" class={styles.mapSpan} data-outcome={span.outcome} style={{ 'inset-inline-start': pct(span.x), 'inline-size': `max(3px, ${pct(span.w)})` }}
                title={`Subagent ${span.agent.slice(0, 8)} · ${span.outcome}\n${span.text}\nClick: go to its start`}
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
            <span class={styles.mapMax} title="The largest context of a request in the loaded steps">max {fmtN(contextMax())}</span>
          </div>
        </Show>
        {/* Cost, tokens in and tokens out: a column per stretch of the axis, its hover the exact sum and what it counts. */}
        <For each={usageLanes()}>{item =>
          <div class={styles.lane} data-lane={item.lane === 'cost' ? 'cost' : `tokens-${item.lane}`} data-usage-lane={item.lane}>
            <svg class={styles.mapSvg} viewBox="0 0 1000 100" preserveAspectRatio="none" aria-hidden="true">
              <Show when={usageView() === 'running'}>
                <path class={styles.mapRunning} data-running={item.lane} d={runningPath(usage(), item.sofar, item.total)} />
              </Show>
              <For each={usage()}>{(bin, index) => {
                const x = +(bin.x * 1000).toFixed(2), w = +(bin.w * 1000).toFixed(2), value = usageValue[item.lane](bin)
                // A stretch with a value keeps a visible height however small; its hover gives the value.
                const height = +Math.max(6, value / Math.max(item.max, 1e-12) * 100).toFixed(2)
                return <g data-usage-bin><title>{usageTitle(item.lane, bin, time, usageView() === 'running' ? item.sofar[index()] : undefined)}</title>
                  <rect class={styles.mapHit} x={x} y={0} width={w} height={100} />
                  <Show when={usageView() === 'stretch' && value > 0}>
                    <rect class={styles.mapStretch} data-stretch={item.lane} x={+(x + 0.15 * w).toFixed(2)} y={+(100 - height).toFixed(2)}
                      width={+(0.7 * w).toFixed(2)} height={height} />
                  </Show></g>
              }}</For>
            </svg>
            <span class={styles.mapMax}>{usageView() === 'running' ? `total ${usageMax[item.lane](item.total)}` : `max ${usageMax[item.lane](item.max)}`}</span>
          </div>
        }</For>
        <Show when={commits().marks.length}>
          <div class={styles.lane} data-lane="commits">
            <For each={commits().marks}>{mark =>
              <button type="button" class={styles.mapCommit} data-map-commit style={{ 'inset-inline-start': pct(mark.x) }}
                title={commitTitle(mark, time)}
                aria-label={`${mark.commits.length === 1 ? 'Commit' : `${mark.commits.length} commits`} at ${time(mark.ts)}: ${mark.commits.map(commit => commit.sha.slice(0, 7)).join(', ')}`}
                onClick={() => props.pick(mark.step)}><Icon glyph="commit" small /><Show when={mark.commits.length > 1}><span>{mark.commits.length}</span></Show></button>
            }</For>
          </div>
        </Show>
        <Show when={failures().length}>
          <div class={styles.lane} data-lane="failed">
            <For each={failures()}>{mark =>
              <button type="button" class={styles.mapFail} data-map-fail style={{ 'inset-inline-start': pct(mark.x) }}
                title={`${mark.count === 1 ? 'A failed step' : `${mark.count} failed steps`} at ${time(mark.ts)}\nClick: go to the step`}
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
        <Show when={hot() != null}><span class={styles.mapCursor} aria-hidden="true" style={{ 'inset-inline-start': pct(hot()!) }} /></Show>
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
    <p class={styles.mapReadout} data-map-readout data-hot={under() ? 'true' : undefined}>{readout()}</p>
    <ul class={styles.workKey} aria-label="Where the time went" data-work-key>
      <li class={styles.keyLead}>Time spent, by colour:</li>
      <For each={totals()}>{total =>
        <li title={keyTitle(total)}>
          <span class={styles.swatch} data-work={total.work} />{keyLabel(total)} <strong>{fmtDur(total.seconds)}</strong><span class={styles.keyCount}>· {fmtN(total.count)}</span></li>
      }</For>
      <Show when={pauses()}><li title="Time with no step recorded, in pauses longer than 30 s: waiting for a person, or the session was closed.">
        <span class={styles.swatch} data-work="pause" />paused <strong>{waitLabel(axis().paused)}</strong></li></Show>
      <Show when={props.memory}><li data-memory-key title="Steps that updated a memory or instruction file (CLAUDE.md, AGENTS.md, Copilot instructions, memory files) carry a mark in this colour with the file name and the lines added and removed. A dashed mark: no tool call of the flow made the change, so it is shown at its time.">
        <span class={styles.memorySwatch} />memory update <strong>{fmtN(props.memory)}</strong></li></Show>
    </ul>
    <Show when={usageLanes().length || knownCommits()}>
      <ul class={styles.workKey} aria-label="Cost, tokens and commits of the loaded steps" data-usage-key>
        <Show when={usageLanes().length}>
          <li class={styles.keyLead} data-usage-view-choice>
            <Segmented label="How cost and tokens are drawn" value={usageView()} onChange={chooseUsageView}
              options={[{ id: 'stretch', label: 'Per stretch' }, { id: 'running', label: 'Running total' }]} /></li>
          <li class={styles.keyLead} title={usageView() === 'running'
            ? 'Cost, tokens in and tokens out are running totals over the loaded steps, each in its own colour and to the scale of its own total; Context is drawn in grey to the scale of its largest request.'
            : 'Cost, tokens in and tokens out are summed per stretch of time, at the time each reply arrived, each in its own colour and to the scale of its own largest stretch; Context is drawn in grey to the scale of its largest request.'}>
            Totals of the loaded steps:</li>
        </Show>
        <Show when={usageLane('cost')}><li data-usage-total="cost"
          title={`Cost: cost_usd summed over the ${fmtNum(loaded().costCalls)} priced of the ${fmtNum(loaded().requests)} model requests in the loaded steps, every agent's. ${loaded().requests - loaded().costCalls ? `${fmtNum(loaded().requests - loaded().costCalls)} ${loaded().requests - loaded().costCalls === 1 ? 'request has' : 'requests have'} no price and ${loaded().requests - loaded().costCalls === 1 ? 'is' : 'are'} not counted.` : 'Every request has a price.'}`}>
          <span class={styles.swatch} data-usage="cost" />cost <strong>{fmtMoney(loaded().cost)}</strong><span class={styles.keyCount}>· {fmtNum(loaded().costCalls)} of {fmtNum(loaded().requests)} priced</span></li></Show>
        <Show when={usageLane('in')}><li data-usage-total="in"
          title={`Tokens in ${fmtNum(tokensIn(loaded()))} = input ${fmtNum(loaded().input)} + cache read ${fmtNum(loaded().cacheRead)} + cache write ${fmtNum(loaded().cacheWrite)}, summed over the ${fmtNum(loaded().requests)} model requests in the loaded steps, every agent's.`}>
          <span class={styles.swatch} data-usage="in" />tokens in <strong>{fmtN(tokensIn(loaded()))}</strong></li></Show>
        <Show when={usageLane('out')}><li data-usage-total="out"
          title={`Tokens out ${fmtNum(loaded().output)}: output tokens the model wrote, tool calls included, summed over the ${fmtNum(loaded().requests)} model requests in the loaded steps, every agent's.`}>
          <span class={styles.swatch} data-usage="out" />tokens out <strong>{fmtN(loaded().output)}</strong></li></Show>
        <Show when={knownCommits()}>{list =>
          <li data-usage-total="commits" title={`The session's commits (the Commits tab's rows), each marked at its time${commits().outside ? `; ${fmtNum(commits().outside)} of them fall outside the time of the loaded steps and are not drawn` : ''}.`}>
            <span class={styles.commitKey}><Icon glyph="commit" small /></span>commits <strong>{fmtNum(list().length - commits().outside)}</strong>
            <Show when={commits().outside}><span class={styles.keyCount}>· {fmtNum(commits().outside)} outside the loaded steps</span></Show></li>
        }</Show>
      </ul>
    </Show>
  </section>
}
