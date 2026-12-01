import { createMemo, createSignal, For, Show } from 'solid-js'
import { baseName, fmtN, fmtNum, stamp } from '../../design/format'
import { CodeView } from '../../ui/CodeView'
import { Segmented } from '../../ui/Segmented'
import { additionsOf, agentsOf, compositionOf, curveOf, median, promptGroups, resultsOf, withFreed, type Addition, type AgentContext, type Result } from '../contextView'
import { bytes, Composition, ContextCurve, PromptParts, Ranked, when } from '../ContextViews'
import { partLabel } from '../contextModel'
import { fileDetail, number, openAgent, records, Resource, Section, text, type TabProps } from '../shared'
import { EvidenceBrowser } from './Evidence'
import { ToolName } from '../NameLink'
import css from '../steer.module.css'

const groups = [{ id: 'measurements', label: 'Measurements' }, { id: 'model_input', label: 'Model input' },
  { id: 'skills_mcp', label: 'Skills and MCP' }, { id: 'changes', label: 'Changes' }]
const share = (part: number, whole?: number | null) => whole ? `${Math.round(part / whole * 100)} %` : ''
const plural = (n: number, noun: string) => `${fmtNum(n)} ${n === 1 ? noun : `${noun}s`}`
const isPath = (value?: string) => !!value && /^(?:[A-Za-z]:)?[\\/]|^~[\\/]/.test(value) && !/\s/.test(value.trim())
const READS = /^(view|read|read_file|cat|open|str_replace_based_edit_tool)$/i

/** The sentence over the curve: what the last request sent, against the window, and how the context moved. */
export type LeadFigures = { last?: number | null; first?: number | null; peak?: number | null; calls?: number | null; prompt_limit?: number | null }
export function contextLead(context: LeadFigures, peakCall?: number, freed?: { count: number; tokens: number }) {
  const parts: string[] = []
  if (context.last != null) parts.push(`The last request sent ${fmtNum(context.last)} tokens${context.prompt_limit ? `, ${share(context.last, context.prompt_limit)} of the ${fmtNum(context.prompt_limit)}-token window` : ''}.`)
  if (context.first != null && context.peak != null) {
    parts.push(`Over ${plural(context.calls ?? 0, 'model call')} the context went from ${fmtNum(context.first)} to a peak of ${fmtNum(context.peak)}`
      + `${peakCall ? ` around call ${fmtNum(peakCall)}` : ''}${context.prompt_limit ? ` (${share(context.peak, context.prompt_limit)} of the window)` : ''}`
      + `${freed?.count ? `; ${freed.count === 1 ? 'a compaction' : `${freed.count} compactions`} freed ${fmtNum(freed.tokens)} tokens` : ''}.`)
  }
  return parts.join(' ')
}

/**
 * What this agent's context held and how it moved: the curve over its model calls, what the last request carried, part
 * by part, what grew it, the context of its subagents, and its compactions. Every name opens what it names.
 */
export default function Context(props: TabProps) {
  const [group, setGroup] = createSignal('measurements')
  const [basis, setBasis] = createSignal<'last' | 'reported'>('last')
  const [picked, pick] = createSignal<string>()
  const [summary, showSummary] = createSignal<number>()
  const openFile = (path: string) => props.shell.open(fileDetail(props.shell.ctx, path, props.entry.id, 1))
  return <>
    <Resource read={props.detail}>{data => {
      const context = () => data().context
      const composition = createMemo(() => {
        const read = compositionOf(data(), basis())
        // A part says where its figure comes from: tool definitions of the last call, or of the session's split.
        return { ...read, slices: read.slices.map(slice => slice.key === 'tool_definitions'
          ? { ...slice, label: partLabel({ key: slice.key, label: slice.label, tokens: slice.tokens }, context()?.split) } : slice) }
      })
      const toolsNote = () => {
        const last = context()?.tool_tokens, part = composition().slices.find(slice => slice.key === 'tool_definitions')
        return last != null && part && part.tokens !== last ? `The last model call reported ${fmtNum(last)} tokens of tool definitions.` : ''
      }
      const reported = () => {
        const value = context()?.breakdown?.reported
        return value != null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
      }
      const pickedKey = () => picked() ?? composition().slices.find(slice => slice.key === 'system_prompt' && slice.items.length)?.key
        ?? composition().slices.find(slice => slice.items.length)?.key
      const selected = () => composition().slices.find(slice => slice.key === pickedKey())
      const additions = createMemo(() => additionsOf(data()))
      const results = createMemo(() => resultsOf(data().tool_calls))
      const agents = createMemo(() => agentsOf(data()))
      const compactions = createMemo(() => (records(context()?.compactions) ?? []).map(row => {
        const ts = number(row.ts)
        const checkpoint = data().checkpoints?.find(item => ts != null && Math.abs(Number(item.ts) - ts) <= 300 && text(item.summary))
        return { ts, trigger: text(row.trigger) ?? 'compaction', before: number(row.before), after: number(row.after),
          freed: number(row.freed), summary: text(checkpoint?.summary), dropped: number(checkpoint?.dropped_messages) }
      }))
      const curve = createMemo(() => withFreed(curveOf(context()?.series, context()?.series_step ?? 1, context()?.calls), compactions()))
      const freed = () => ({ count: compactions().length || curve().drops.length,
        tokens: compactions().length ? compactions().reduce((sum, row) => sum + (row.freed ?? 0), 0)
          : curve().drops.reduce((sum, drop) => sum + drop.before - drop.after, 0) })
      const targetLabel = (tool: string | undefined, target: string | undefined) => {
        if (!target) return <span class={css.count} title="The call that made this addition is not among the listed calls">output</span>
        if (isPath(target)) {
          const name = baseName(target.replace(/[\\/]+$/, '')) || target
          return READS.test(tool ?? '') || /\.\w{1,6}$/.test(name)
            ? <button type="button" class={css.name} title={`Open ${target}`} onClick={() => openFile(target)}>{name}</button>
            : <span title={target}>{name}</span>
        }
        return <span title={target}>{target}</span>
      }
      const subPeaks = () => agents().subagents.map(row => row.peak)
      return <>
        <Section title="Context of this agent">
          <p class={css.lead} data-context-lead>{contextLead(context() ?? {}, curve().peak?.call, freed())}</p>
          <ContextCurve curve={curve()} window={context()?.prompt_limit} />
          <Show when={number(data().otel?.context?.current)}>{current =>
            <p class={css.note}>OpenTelemetry reports {fmtNum(current())} tokens in the context now{number(data().otel?.context?.limit) ? ` of ${fmtNum(number(data().otel?.context?.limit)!)}` : ''}.</p>}</Show>
        </Section>

        <Section title="What the last request carried">
          <Show when={reported()}>
            <Segmented label="Context source" value={basis()} onChange={value => { setBasis(value as 'last' | 'reported'); pick(undefined) }}
              options={[{ id: 'last', label: 'Last model call' }, { id: 'reported', label: 'Tool context report' }]} />
          </Show>
          <Show when={composition().slices.length} fallback={<p class={css.note}>This tool did not report what its requests carried.</p>}>
            <p class={css.note}>{composition().at ? `${stamp(composition().at, true)}: ` : ''}{fmtNum(composition().total)} tokens
              {composition().window ? `, ${share(composition().total, composition().window)} of the window` : ''}. {toolsNote()} A part of the legend shows what it holds.</p>
            <Composition slices={composition().slices} total={composition().total} window={composition().window} picked={pickedKey()} pick={key => pick(key)} />
            <Show when={composition().slices.some(slice => slice.scaled)}>
              <p class={css.note} data-scaled>The conversation's parts are estimates by size, scaled to the conversation of the last request: the context also shrank between requests.</p>
            </Show>
            <Show when={selected()}>{slice => slice().key === 'system_prompt'
              ? <PromptParts groups={promptGroups(slice().items)} total={slice().tokens} colour={slice().colour} open={openFile} />
              : <div class={css.group}><div class={css.groupHead}><h4>{slice().label}</h4>
                  <span class={css.count}>{fmtNum(slice().tokens)} tokens · {plural(slice().items.length, 'part')}</span></div>
                <Ranked rows={slice().items} first={12} colour={slice().colour}
                  label={item => item.path ? <button type="button" class={css.name} title={`Open ${item.path}`} onClick={() => openFile(item.path!)}>{item.name}</button> : <span>{item.name}</span>}
                  value={item => item.tokens} text={item => `${item.estimated ? '≈' : ''}${fmtNum(item.tokens)}`} /></div>}</Show>
          </Show>
        </Section>

        <Section title="What grew the context">
          <Show when={additions().length}>
            <div class={css.group} data-additions><div class={css.groupHead}><h4>Largest additions the tool measured</h4>
              <span class={css.note}>Tokens one step added to the context.</span></div>
              <Ranked rows={additions()} colour="var(--color-series-3)"
                label={(row: Addition) => row.tool ? <><ToolName class={css.chip} name={row.tool} open={props.shell.open} />{targetLabel(row.tool, row.target)}</> : <span>{row.kind}</span>}
                value={row => row.tokens} text={row => `+${fmtNum(row.tokens)}`} sub={row => when(row.ts)}
                title={row => `${row.kind}${row.tool ? ` of ${row.tool}` : ''}${row.target ? `: ${row.target}` : ''}`} /></div>
          </Show>
          <Show when={results().length}>
            <div class={css.group} data-results><div class={css.groupHead}><h4>Largest tool results, by what they read</h4>
              <span class={css.note}>Bytes returned into the context; a target read again is one row.</span></div>
              <Ranked rows={results()} colour="var(--color-series-3)"
                label={(row: Result) => <><ToolName class={css.chip} name={row.tool} open={props.shell.open} />{targetLabel(row.tool, row.target)}</>}
                value={row => row.bytes} text={row => bytes(row.bytes)}
                sub={row => `${row.reads === 1 ? when(row.last) : `${plural(row.reads, 'read')}, largest ${bytes(row.largest)}`}${row.failed ? `, ${fmtN(row.failed)} failed` : ''}`}
                title={row => `${row.tool} ${row.target}`} /></div>
          </Show>
          <Show when={!additions().length && !results().length}><p class={css.note}>No addition or tool result size is recorded for this agent.</p></Show>
        </Section>

        <Show when={agents().subagents.length}>
          <Section title="Context of the subagents">
            <p class={css.lead} data-subagents-lead>{plural(agents().subagents.length, 'subagent')}: median peak {fmtNum(median(subPeaks()) ?? 0)} tokens,
              {' '}{fmtN(subPeaks().filter(peak => peak >= 100_000).length)} above 100,000; the highest, {fmtNum(agents().subagents[0].peak)}, is {agents().subagents[0].name}'s.</p>
            <Ranked rows={agents().subagents} first={12} colour="var(--color-series-1)" max={Math.max(1, agents().subagents[0].peak, context()?.prompt_limit ?? 0)}
              label={(row: AgentContext) => <button type="button" class={css.name} title={`Open ${row.name}'s context`}
                onClick={() => openAgent(props, row.address, 'context')}>{row.name}</button>}
              value={row => row.peak} text={row => fmtNum(row.peak)} sub={row => plural(row.calls, 'call')}
              title={row => `${row.name}: ${plural(row.calls, 'model call')}, first ${fmtNum(row.first)}, peak ${fmtNum(row.peak)}, last ${fmtNum(row.last)} tokens`} />
          </Section>
        </Show>

        <Show when={compactions().length}>
          <Section title="Compactions">
            <ul class={css.ranked} data-compactions>
              <For each={compactions()}>{(row, index) => <li>
                <span class={css.label}><span class={css.chip}>{row.trigger}</span><span>{when(row.ts)}</span></span>
                <span class={css.size} title={`${fmtNum(row.before ?? 0)} → ${fmtNum(row.after ?? 0)} tokens`}>
                  <i class={css.fill} style={{ 'inline-size': `${(row.after ?? 0) / Math.max(1, row.before ?? 1) * 100}%`, '--swatch': 'var(--color-series-1)' }} /></span>
                <span class={css.value}>{fmtNum(row.before ?? 0)} → {fmtNum(row.after ?? 0)}<span class={css.sub}> · freed {fmtNum(row.freed ?? 0)}
                  {row.dropped != null ? `, ${plural(row.dropped, 'message')} dropped` : ''}</span>
                  <Show when={row.summary}>{' '}<button type="button" class={css.name} aria-expanded={summary() === index() ? 'true' : 'false'}
                    onClick={() => showSummary(summary() === index() ? undefined : index())}>what it kept</button></Show></span>
              </li>}</For>
            </ul>
            <Show when={summary() != null ? compactions()[summary()!]?.summary : undefined}>{body => <CodeView label="Compaction summary" text={body()} wrap />}</Show>
          </Section>
        </Show>
      </>
    }}</Resource>
    <Section title="Context records">
      <details class={css.details}>
        <summary>The source records behind these figures</summary>
        <Segmented label="Context history group" options={groups} value={group()} onChange={setGroup} />
        <Show keyed when={group()}>{value => <EvidenceBrowser tab={props} contextOnly={value === 'measurements'}
          contextGroup={value === 'measurements' ? undefined : value} />}</Show>
      </details>
    </Section>
  </>
}
