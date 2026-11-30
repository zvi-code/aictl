import { createMemo, createSignal, For, Show } from 'solid-js'
import { fmtMs, fmtN, fmtNum, fmtUsd, stampSec } from '../../design/format'
import { Markdown } from '../../ui/Markdown'
import { numberedTurns } from '../turnModel'
import { tokenTotals, TOKEN_PARTS, wallTimes } from '../turnTimeModel'
import { openAgent, Resource, Section, type TabProps } from '../shared'
import css from '../steer.module.css'

/** The turns shown before "Show all": the newest ones. */
const FIRST = 30
/** One colour per kind of token, the same in every turn's bar and in the legend. */
const PART_COLOUR = ['var(--color-series-1)', 'var(--color-series-2)', 'var(--color-series-3)', 'var(--color-series-4)']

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
  return <Resource read={props.detail}>{data => {
    const end = () => props.agent()?.ended_at ?? props.agent()?.last_activity_at
    const walls = createMemo(() => wallTimes(data().turns, end()))
    const rows = createMemo(() => (numberedTurns(data().turns, props.agent()?.msgs?.user) ?? []).map(row => ({ ...row, wall_ms: walls().get(row.ts) })))
    const totals = createMemo(() => tokenTotals(data().turns))
    const largest = createMemo(() => Math.max(1, ...rows().map(tokensOf)))
    const shown = () => all() ? rows() : rows().slice(0, FIRST)
    const cost = () => rows().reduce((sum, row) => sum + (row.cost_usd ?? 0), 0)
    const wall = () => rows().reduce((sum, row) => sum + (row.wall_ms ?? 0), 0)
    const opened = () => props.entry.turnId ? Number(props.entry.turnId) : open()
    return <Section title="Turns">
      <Show when={rows().length} fallback={<p class={css.note}>No prompt is recorded for this session.</p>}>
        <p class={css.lead} data-turns-lead><strong>{fmtNum(rows().length)} {rows().length === 1 ? 'turn' : 'turns'}</strong>
          {wall() ? <>, <strong>{fmtMs(wall())}</strong> from the first prompt to the end</> : ''}
          {cost() ? <>, <strong>{fmtUsd(cost())}</strong> at list price</> : ''}.</p>
        <ul class={css.legend} aria-label="Tokens by kind, all turns">
          <For each={totals()}>{(part, index) => <li><i class={css.swatch} style={{ '--swatch': PART_COLOUR[index()] }} />{part.label}
            <span class={css.value}>{part.total == null ? 'not reported' : fmtNum(part.total)}</span></li>}</For>
          <li class={css.note}>one scale for every turn, to the largest, {fmtNum(largest())} tokens</li>
        </ul>
        <ol class={css.turns}>
          <For each={shown()}>{row => {
            const total = () => tokensOf(row)
            return <li data-turn={row.n} aria-current={opened() === row.ts ? 'true' : undefined}>
              <div class={css.turnHead}>
                <button type="button" class={css.name} title={`Open turn ${row.n} in Flow, at its prompt`}
                  onClick={() => openAgent(props, props.entry.id, 'flow', { promptAt: row.ts })}>Turn {row.n}</button>
                <span class={css.count}>{stampSec(row.ts)}</span>
                <Show when={row.model}>{model => <span class={css.chip}>{model()}</span>}</Show>
                <span class={css.turnFigures}>
                  <Show when={row.wall_ms != null}><span class={css.value} title={`From this prompt to ${row === rows()[0]
                    ? (props.agent()?.ended_at != null ? 'the end of the session' : 'its last activity') : 'the next prompt'}`}>{fmtMs(row.wall_ms!)}</span></Show>
                  <Show when={row.cost_usd != null}><span class={css.value}>{fmtUsd(row.cost_usd!)}</span></Show>
                </span>
              </div>
              <button type="button" class={css.prompt} aria-expanded={opened() === row.ts ? 'true' : 'false'} title="Show the whole prompt"
                onClick={() => setOpen(opened() === row.ts ? undefined : row.ts)}>{row.text || 'Prompt text not retained.'}</button>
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
        <Show when={rows().length > FIRST}>
          <button type="button" class={css.more} aria-expanded={all() ? 'true' : 'false'} onClick={() => setAll(value => !value)}>
            {all() ? `Show the newest ${FIRST}` : `Show all ${fmtNum(rows().length)} turns`}</button>
        </Show>
      </Show>
    </Section>
  }}</Resource>
}

