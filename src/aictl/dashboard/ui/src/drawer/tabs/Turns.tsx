import { createEffect, createMemo, createSignal, For, Show, untrack } from 'solid-js'
import type { DetailAgent } from '../../data/contract.gen'
import { fmtDur, fmtMs, fmtN, fmtNum, fmtUsd, stampSec } from '../../design/format'
import { Markdown } from '../../ui/Markdown'
import { json } from '../../panels/data'
import { numberedTurns, olderTurns } from '../turnModel'
import { sessionSpan } from '../sessionSpan'
import { tokenTotals, TOKEN_PARTS, wallTimes } from '../turnTimeModel'
import { readOn } from '../listPages'
import { useReadEverything } from '../../offline/mode'
import { agentPath, openAgent, Resource, Section, type TabProps } from '../shared'
import { changeKey, changeTitle, linesText, memoryFiles, turnMemory, type MemoryChange } from '../memoryMarks'
import { Icon } from '../../ui/Icon'
import { ModelLink } from '../NameLink'
import { promptPreview } from '../promptText'
import css from '../steer.module.css'

/** The turns shown before "Show all": the newest ones. */
const FIRST = 30
/** One colour per kind of token, the same in every turn's bar and in the legend. */
const PART_COLOUR = ['var(--color-series-1)', 'var(--color-series-2)', 'var(--color-series-3)', 'var(--color-series-4)']

/** The colour of a memory or instruction file update, in every view that marks one. */
const MEMORY_COLOUR = 'var(--color-memory)'

/** The files a turn updated, each a chip with its lines added and removed that opens the step that made it in Flow. */
function TurnMemory(props: { tab: TabProps; changes: readonly MemoryChange[]; turn: number }) {
  const files = createMemo(() => memoryFiles(props.changes).map(file => ({ ...file,
    changes: props.changes.filter(change => change.path === file.path) })))
  return <span class={css.memory} data-turn-memory>
    <For each={files()}>{file => {
      const lines = linesText(file.added, file.removed)
      return <button type="button" class={css.memoryChip} data-memory
        title={`${file.count === 1 ? 'Memory update' : `${file.count} memory updates`}\n\n${file.changes.map(change => changeTitle(change, !change.tool_call_id, props.turn)).join('\n\n')}\n\nClick: open the step that made it in Flow`}
        onClick={() => openAgent(props.tab, props.tab.entry.id, 'flow', { memoryKey: changeKey(file.changes[0]) })}>
        <Icon glyph="book" small /><span class={css.memoryName}>{file.name}</span>
        <Show when={lines}><span class={css.value}>{lines}</span></Show>
        <Show when={file.count > 1}><span class={css.value}>×{file.count}</span></Show>
      </button>
    }}</For>
  </span>
}

const tokensOf = (row: Partial<Record<(typeof TOKEN_PARTS)[number]['key'], number | null>>) =>
  TOKEN_PARTS.reduce((sum, part) => sum + (row[part.key] ?? 0), 0)

/**
 * One block per turn, newest first: its number (opens the turn in Flow), when it started, how long it ran until the next
 * prompt, its model and cost; the prompt in two lines (the whole prompt on a click); one bar of its tokens by kind on a
 * scale shared by every turn; its tool calls, subagent model calls and model time.
 */
export default function Turns(props: TabProps) {
  const [open, setOpen] = createSignal<number>()
  const [all, setAll] = createSignal(false)
  // The server lists the newest 200 turns; the older ones are read page by page when the reader asks for them.
  const [older, setOlder] = createSignal<DetailAgent['turns']>([])
  const [paging, setPaging] = createSignal(false)
  const [pageProblem, setPageProblem] = createSignal('')
  // The session's memory and instruction file changes (the same read as Flow's): each turn says which files it updated.
  // It is read after the turns, as reads that run at once slow each other on the store.
  const memoryRead = untrack(() => props.shell.ctx).detail<DetailAgent>(createMemo(() => props.detail()?.data != null
    ? agentPath(props, '', { part: 'memory' }) : undefined), undefined, { settled: () => props.ended?.() ?? false })
  return <Resource read={props.detail}>{data => {
    // The session's end as the header gives it (its last recorded activity); a process exit time stops earlier.
    const end = () => sessionSpan(props.agent()).end ?? props.agent()?.ended_at
    const turns = createMemo(() => olderTurns(data().turns, older()))
    // The turns of the whole session, as the Turns tab's number counts them (sessions.detail_counts).
    const total = () => data().totals?.turns ?? props.agent()?.msgs?.user ?? undefined
    const more = () => total() != null && turns().length < total()!
    const walls = createMemo(() => wallTimes(turns(), end()))
    const rows = createMemo(() => (numberedTurns(turns(), total()) ?? []).map(row => ({ ...row, wall_ms: walls().get(row.ts) })))
    const totals = createMemo(() => tokenTotals(turns()))
    /** The next older page, or every older page with *every*: each page is read before the next. */
    const readOlder = async (every: boolean) => {
      setPaging(true); setPageProblem('')
      try {
        let listed = turns().length
        const whole = total()
        await readOn(turns().at(-1)?.ts, every, async before => {
          const page = (await json<DetailAgent>(agentPath(props, '', { part: 'turns', before }))).turns ?? []
          setOlder(old => [...old, ...page])
          listed += page.length
          return page.length && (whole == null || listed < whole) ? page.at(-1)?.ts : undefined
        })
        if (every) setAll(true)
      } catch (error) {
        setPageProblem(error instanceof Error ? error.message : String(error))
      } finally {
        setPaging(false)
      }
    }
    // An offline copy holds every turn: while one is saved (off-screen), and when it is opened, the older pages are read.
    const everything = useReadEverything()
    createEffect(() => everything() && more() && !paging() && !pageProblem() && !all(), every => { if (every) void readOlder(true) })
    const largest = createMemo(() => Math.max(1, ...rows().map(tokensOf)))
    const span = () => sessionSpan(props.agent())
    const shown = () => all() ? rows() : rows().slice(0, FIRST)
    const cost = () => rows().reduce((sum, row) => sum + (row.cost_usd ?? 0), 0)
    // From the first listed prompt to the session's end as the header gives it: it read 10 h 3 min of a session whose
    // first prompt was 10 h 5 min before its end, for the newest turn was measured to the process exit.
    const wall = () => {
      const first = rows().at(-1)?.ts, last = end()
      return first != null && last != null && last >= first ? (last - first) * 1000 : 0
    }
    const opened = () => props.entry.turnId ? Number(props.entry.turnId) : open()
    const memory = createMemo(() => turnMemory(rows(), memoryRead()?.data?.memory_changes))
    const memoryCount = () => [...memory().byTurn.values()].reduce((total, list) => total + list.length, 0)
    const listed = () => more() ? 'listed ' : ''
    const sessionCost = () => props.agent()?.cost_usd
    return <Section title="Turns">
      <Show when={rows().length} fallback={<p class={css.note}>No prompt is recorded for this session.</p>}>
        <p class={css.lead} data-turns-lead><strong>{more() ? `${fmtNum(rows().length)} of ${fmtNum(total()!)} turns listed`
          : `${fmtNum(rows().length)} ${rows().length === 1 ? 'turn' : 'turns'}`}</strong>
          {wall() ? <>, <strong title={`From the first ${listed()}turn's prompt to the end of the session. The session's span, from its first to its last recorded activity (the header's), is ${span().seconds != null ? fmtDur(span().seconds!) : 'not recorded'}: it also holds what came before the first prompt.`}>
            {fmtMs(wall())}</strong> from the first {listed()}prompt to the end</> : ''}
          {cost() ? <>, <strong title={`The stored cost of the ${listed()}turns' model requests, at list price.${sessionCost() != null ? ` The session's cost (the header's) is ${fmtUsd(sessionCost()!)}: it also prices requests stored without a cost and counts the requests before the first prompt, which are in no turn.` : ''}`}>
            {fmtUsd(cost())}</strong> stored for the {listed()}turns' requests</> : ''}.</p>
        <ul class={css.legend} aria-label="Tokens by kind, all turns">
          <For each={totals()}>{(part, index) => <li><i class={css.swatch} style={{ '--swatch': PART_COLOUR[index()] }} />{part.label}
            <span class={css.value}>{part.total == null ? 'not reported' : fmtNum(part.total)}</span></li>}</For>
          <li class={css.note}>one scale for every turn, to the largest, {fmtNum(largest())} tokens</li>
          <Show when={memoryCount() || memory().outside}>
            <li data-memory-key title={`Memory and instruction file updates (CLAUDE.md, AGENTS.md, Copilot instructions, memory files) of the session, as Flow counts them. ${fmtNum(memoryCount())} are in the turns listed, each on the turn whose prompt came before it.${memory().outside ? ` ${fmtNum(memory().outside)} came before the first turn listed${more() ? ' (in an older turn not listed, or before the first prompt)' : ', before the first prompt'}.` : ''}`}>
              <i class={css.swatch} style={{ '--swatch': MEMORY_COLOUR }} />memory updates<span class={css.value}>{fmtNum(memoryCount() + memory().outside)}</span>
              <Show when={memory().outside}><span class={css.value}>{` (${fmtNum(memory().outside)} before the first ${listed()}turn)`}</span></Show></li>
          </Show>
        </ul>
        <ol class={css.turns}>
          <For each={shown()}>{row => {
            const total = () => tokensOf(row)
            return <li data-turn={row.n} aria-current={opened() === row.ts ? 'true' : undefined}>
              <div class={css.turnHead}>
                <button type="button" class={css.name} title={`Open turn ${row.n} in Flow, at its prompt`}
                  onClick={() => openAgent(props, props.entry.id, 'flow', { promptAt: row.ts,
                    ...(row.wall_ms == null ? {} : { window: { since: row.ts, until: row.ts + row.wall_ms / 1000 } }) })}>Turn {row.n}</button>
                <span class={css.count}>{stampSec(row.ts)}</span>
                <Show when={row.model}>{model => <ModelLink class={css.chip} model={model()} />}</Show>
                <Show when={memory().byTurn.get(row.ts)}>{changes => <TurnMemory tab={props} changes={changes()} turn={row.n} />}</Show>
                <span class={css.turnFigures}>
                  <Show when={row.wall_ms != null}><span class={css.value} title={`From this prompt to ${row === rows()[0]
                    ? (props.agent()?.ended_at != null ? 'the end of the session' : 'its last activity') : 'the next prompt'}`}>{fmtMs(row.wall_ms!)}</span></Show>
                  <Show when={row.cost_usd != null}><span class={css.value}>{fmtUsd(row.cost_usd!)}</span></Show>
                </span>
              </div>
              <button type="button" class={css.prompt} aria-expanded={opened() === row.ts ? 'true' : 'false'} title="Show the whole prompt"
                onClick={() => setOpen(opened() === row.ts ? undefined : row.ts)}>{promptPreview(row.text) || 'Prompt text not retained.'}</button>
              <div class={css.turnBar}>
                <span>
                  <span class={css.stack} role="img" style={{ 'inline-size': `${Math.max(.5, total() / largest() * 100)}%` }}
                    aria-label={`${fmtNum(total())} tokens`}>
                    <For each={TOKEN_PARTS}>{(part, index) => <Show when={row[part.key]}>{value =>
                      <span style={{ '--swatch': PART_COLOUR[index()], 'inline-size': `${value() / Math.max(1, total()) * 100}%` }}
                        title={`${part.label}: ${fmtNum(value())} tokens`} />}</Show>}</For>
                  </span>
                </span>
                <span class={css.value} title={TOKEN_PARTS.map(part => `${part.label} ${row[part.key] == null ? 'not reported' : fmtNum(row[part.key]!)}`).join('\n')}>
                  {fmtN(total())} tokens</span>
              </div>
              <p class={css.note}>{fmtNum(row.tools)} tool {row.tools === 1 ? 'call' : 'calls'}
                {row.subagent_calls ? ` · ${fmtNum(row.subagent_calls)} subagent model calls` : ''}
                <Show when={row.reply_ms != null}> · <span title="The durations of this turn's model requests added together, of the main agent and every subagent. Requests that ran at the same time each count, so the sum can exceed the wall time.">
                  model time {fmtMs(row.reply_ms!)}, summed across agents</span></Show></p>
              <Show when={opened() === row.ts}><div class={css.turnText}><Markdown text={row.text || 'Text not retained.'} /></div></Show>
            </li>
          }}</For>
        </ol>
        <Show when={rows().length > FIRST || more()}>
          <button type="button" class={css.more} aria-expanded={all() ? 'true' : 'false'} disabled={paging()}
            onClick={() => all() && !more() ? setAll(false) : more() ? void readOlder(true) : setAll(true)}>
            {paging() ? 'Reading older turns…' : all() && !more() ? `Show the newest ${FIRST}`
              : `Show all ${fmtNum(total() ?? rows().length)} turns`}</button>
          <Show when={more() && !paging()}>
            <button type="button" class={css.more} onClick={() => { setAll(true); void readOlder(false) }}>
              {`Read the next ${fmtNum(Math.min(200, total()! - turns().length))} older turns`}</button>
          </Show>
          <Show when={pageProblem()}><p class={css.note} role="alert">Could not read older turns: {pageProblem()}</p></Show>
        </Show>
      </Show>
    </Section>
  }}</Resource>
}

