import { createMemo, createSignal, Show } from 'solid-js'
import { fmtMs, fmtN } from '../../design/format'
import { Bars, type BarRow } from '../../panels/insights/Bars'
import { Markdown } from '../../ui/Markdown'
import { numberedTurns } from '../turnModel'
import { tokenTotals, TOKEN_PARTS, wallTimes } from '../turnTimeModel'
import { openAgent, Resource, Rows, Section, Stats, type TabProps } from '../shared'

/** The turns drawn as token bars: the newest ones; the table lists every listed turn. */
const BARS = 30

export default function Turns(props: TabProps) {
  const [turn, pick] = createSignal<number>()
  return <Resource read={props.detail}>{data => {
    const end = () => data().agent?.ended_at ?? data().agent?.last_activity_at
    const walls = createMemo(() => wallTimes(data().turns, end()))
    const newest = createMemo(() => Math.max(-Infinity, ...(data().turns ?? []).map(row => row.ts)))
    const rows = createMemo(() => numberedTurns(data().turns, props.agent()?.msgs?.user)?.map(row => ({ ...row, wall_ms: walls().get(row.ts) })))
    const totals = createMemo(() => tokenTotals(data().turns))
    const bars = createMemo((): BarRow[] => (rows() ?? []).slice(0, BARS).map(row => {
      const parts = TOKEN_PARTS.map(part => ({ key: part.key, label: part.label, value: row[part.key], text: fmtN(row[part.key]), tone: part.tone,
        hover: `Turn ${row.n}: ${fmtN(row[part.key])} ${part.label.toLowerCase()} tokens` }))
      const sum = parts.reduce((total, part) => total + (part.value ?? 0), 0)
      return { key: String(row.ts), label: `Turn ${row.n}`, parts, total: fmtN(sum),
        title: parts.map(part => `${part.label} ${part.text}`).join(' · '),
        open: { label: `Inspect turn ${row.n}`, run: () => pick(row.ts) } }
    }))
    const listed = () => rows()?.length ?? 0
    return <>
    <Section title="Turns">
      <Stats items={[{ label: 'Turns', value: data().turns?.length }]} />
      <Bars name="turn-tokens" title={`Tokens by turn${listed() > BARS ? `, newest ${fmtN(BARS)} of ${fmtN(listed())}` : ''}`}
        axis="Tokens, one scale from 0 to the largest turn" rows={bars()}
        legend={totals().filter(part => part.total != null).map(part => ({ label: `${part.label} ${fmtN(part.total)}`, tone: part.tone }))} />
      <Rows label="Turns" rows={rows()} identity={['ts']} actionColumn="n"
        columns={[['n', 'Turn'], ['ts', 'Time', 'timeSec'], ['text', 'Prompt'], 'model', ['wall_ms', 'Wall time'],
          ['reply_ms', 'Model time, summed across agents'], ['subagent_calls', 'Subagent model calls'], ['tools', 'Tool calls'],
          'input', 'output', 'cache_read', 'cache_write', 'cost_usd']}
        hints={{
          wall_ms: row => row.wall_ms == null ? undefined : `${fmtMs(row.wall_ms)} from this prompt to ${row.ts === newest()
            ? data().agent?.ended_at != null ? 'the end of the session' : 'the last activity of the session' : 'the next prompt'}`,
          reply_ms: row => row.reply_ms == null ? undefined : `${fmtMs(row.reply_ms)}: the durations of this turn's model requests added `
            + 'together, of the main agent and every subagent. Requests that ran at the same time each count, so the sum can exceed the wall time.',
          subagent_calls: row => row.subagent_calls == null ? undefined : `${fmtN(row.subagent_calls)} model requests made by subagents in this turn`,
        }}
        action={{ label: row => `Inspect turn ${row.n}`, run: row => pick(row.ts) }} />
    </Section>
    <Show when={data().turns?.find(row => row.ts === turn() || String(row.ts) === props.entry.turnId)}>{row =>
      <Section title="Turn detail">
        <Markdown text={row().text || 'Text not retained.'} />
        <button type="button" onClick={() => openAgent(props, props.entry.id, 'transcript')}>Open transcript</button>
      </Section>
    }</Show>
  </>}}</Resource>
}
