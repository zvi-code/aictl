import { createContext, createMemo, createSignal, For, Show, untrack, useContext } from 'solid-js'
import type { FlowEvent } from '../data/contract.gen'
import type { PanelContext } from '../panels/types'
import { dropReasonExplain, formatBytes, formatMs, summarizeDropReasons, V2HoverCard, V2ThinkingBadge } from '../panels/v2/V2Visuals'
import { CodeView } from '../ui/CodeView'
import { InfoFacts } from '../ui/InfoCard'
import { basename, changesOf, diffText, droppedText, failureText, hasDrops, matchExcerpt, showThinking, signature, thinkingSummary, type Preview } from './flowEvidenceModel'
import { failedEvent } from './flowModel'
import { toolName, type Step } from './flowSteps'
import { path, Resource } from './shared'
import { blockNote, blockVisibility, canReadText, type ThinkingDetail } from './thinkingModel'
import styles from './flow.module.css'

export const FlowReading = createContext<{
  ctx: PanelContext; session?: string; mode: string; match?: RegExp; keepText: boolean
  inspect: (id: string) => void
} | null>(null)
export const useFlowReading = () => useContext(FlowReading)

export function Highlight(props: { text?: string | null; limit?: number }) {
  const reading = useFlowReading()
  const chunks = createMemo(() => {
    const match = reading?.match
    const text = matchExcerpt(props.text ?? '', match, props.limit ?? Infinity)
    return match ? text.split(match) : [text]
  })
  return <For each={chunks()} keyed={false}>{(part, index) => index % 2 ? <mark>{part()}</mark> : <>{part()}</>}</For>
}

function FullBlock(props: { ctx: PanelContext; session: string; block: Preview }) {
  const ctx = untrack(() => props.ctx)
  const read = ctx.detail<ThinkingDetail>(createMemo(() => path(ctx, '/api/board/thinking', {
    session_id: props.session, key: props.block.thinking_key,
  })))
  return <Resource read={read} part what="this thinking block">{data => {
    const block = () => data().blocks.find(b => b.thinking_key === props.block.thinking_key)
    return <Show when={read()?.status === 'ready'} fallback={<span role="status">{read()?.status === 'stale'
      ? 'Could not verify retained text.' : 'Checking retained text…'}</span>}>
    <Show when={block()} fallback={<span role="status">No retained block for this key.</span>}>{b =>
      <Show when={canReadText(b()) && b().text} fallback={<span role="status">{blockNote(b())}</span>}>{text => <>
        <Show when={b().content_state === 'missing_blob'}><span>{blockNote(b())}</span></Show>
        <CodeView label="Thinking block" text={text()} wrap copy />
      </>}</Show>
    }</Show></Show>
  }}</Resource>
}

function BlockStripe(props: { block: Preview }) {
  const reading = useFlowReading()
  const [expanded, expand] = createSignal(false)
  const block = () => props.block
  const visibility = () => blockVisibility(block())
  const visible = () => visibility() === 'visible' && reading?.keepText !== false
  const readable = () => visible() && !!(block().excerpt || block().block_title || block().has_blob)
  return <div class={styles.thinkingBlock} data-visibility={visibility()}>
    <Show when={visible()} fallback={
      <span class={styles.statusChip} data-tone={visibility()}>
        {visibility() === 'encrypted' ? ['Encrypted reasoning', block().encrypted_bytes != null && formatBytes(block().encrypted_bytes), signature(block())].filter(Boolean).join(' · ')
          : visibility() === 'redacted' ? 'Redacted by provider' : visibility() === 'empty' ? 'Empty block reported'
            : visibility() === 'visible' ? 'Text not retained' : 'Visibility not reported'}
      </span>
    }>
      <div class={styles.stripeHead}>
        <V2ThinkingBadge visibility_class="visible" />
        <strong><Highlight text={block().block_title || 'Thinking'} /></strong>
        <Show when={block().duration_ms != null}><span title="Measured duration of this block">{formatMs(block().duration_ms)}</span></Show>
        <span class={styles.statusChip}>{signature(block())}</span>
        <Show when={block().chars != null}><span>{block().chars!.toLocaleString()} chars</span></Show>
        <Show when={readable() && reading?.session && block().thinking_key}>
          <button type="button" class={styles.stripeButton} aria-expanded={expanded() ? 'true' : 'false'} onClick={() => expand(v => !v)}>
            {expanded() ? 'Collapse full' : 'Expand full'}</button>
        </Show>
      </div>
      <Show when={block().excerpt} fallback={<span class={styles.statusChip}>No retained excerpt</span>}>
        <p class={styles.thinkingProse}><Highlight text={block().excerpt} limit={reading?.match ? 120 : undefined} /></p>
      </Show>
      <Show when={expanded() && readable() && reading?.session}>{session =>
        <FullBlock ctx={reading!.ctx} session={session()} block={block()} />
      }</Show>
    </Show>
  </div>
}

export function ThinkingStripe(props: { step: Step; compact?: boolean; inspector?: boolean }) {
  const reading = useFlowReading()
  const [opened, open] = createSignal(false)
  const call = () => props.step.call
  const compact = () => !props.inspector && (props.compact || reading?.mode === 'compact')
  const blocks = () => call()?.thinking_preview ?? []
  const more = () => Math.max(0, (call()?.thinking_block_count ?? 0) - blocks().length)
  return <Show when={showThinking(call(), props.inspector ? undefined : reading?.mode)}>
    <section class={styles.stripe} aria-label="Round thinking" data-recovery={props.step.postFailure || undefined}>
      <Show when={props.step.postFailure}><strong class={styles.recovery}>Post-failure reasoning</strong></Show>
      <Show when={compact()}>
        <button type="button" class={styles.stripeButton} data-tone={hasDrops(call()!) ? 'warning' : undefined}
          aria-expanded={opened() ? 'true' : 'false'} onClick={() => open(v => !v)}>
          {hasDrops(call()!) ? '⚠' : blocks().some(b => blockVisibility(b) === 'encrypted') ? '🔒' : '🧠'} <Highlight text={thinkingSummary(call()!)} /></button>
      </Show>
      <Show when={!compact() || opened()}>
        <For each={blocks()} keyed={b => b.thinking_key}>{b => <BlockStripe block={b()} />}</For>
        <Show when={!blocks().length && !hasDrops(call()!)}>
          <span class={styles.noPreview}>{thinkingSummary(call()!)}{call()!.thinking_chars || call()!.reasoning_tokens || call()!.thinking_tokens ? ' · No block preview' : ''}</span>
        </Show>
        <Show when={hasDrops(call()!)}>{(() => {
          const groups = () => summarizeDropReasons(call()!.thinking_dropped_reasons)
          const explain = () => groups().length ? dropReasonExplain(groups()[0].reason) : 'Earlier thinking blocks were omitted from the outgoing request.'
          return <V2HoverCard class={styles.dropPill} label={droppedText(call()!)} title="Dropped prior thinking blocks" tone="warning"
            detail={<>
              <p class={styles.graphDetail}>{explain()}</p>
              <InfoFacts rows={groups().map(g => ({ label: g.reason, value: `×${g.count}`, mono: true }))} />
            </>}>
            <span class={styles.statusChip} data-tone="warning">⚠ <Highlight text={droppedText(call()!)} /></span>
          </V2HoverCard>
        })()}</Show>
        <Show when={more()}><button class={styles.stripeButton} type="button" onClick={() => reading?.inspect(props.step.id)}>
          + {more()} more blocks</button></Show>
      </Show>
    </section>
  </Show>
}

export function ChangeChips(props: { tool: FlowEvent }) {
  const reading = useFlowReading()
  return <For each={changesOf(props.tool)}>{change =>
    <span class={styles.statusChip} data-tone="change" title={change.path || 'Path not retained'}>Recorded change · <Highlight
      text={reading?.match?.test(change.path) ? change.path : basename(change.path)} />{diffText(change) && ` · ${diffText(change)}`}</span>
  }</For>
}

/** The tool is named even when the diagram groups several calls into one lane. */
export function Outcomes(props: { step: Step }) {
  const reading = useFlowReading()
  return <For each={props.step.events.filter(e => failedEvent(e) || changesOf(e).length || e.type === 'tool_use' && reading?.match?.test(e.target ?? ''))}>{e =>
    <div class={styles.outcome}>
      <Show when={e.type === 'tool_use'}><strong>{toolName(e)}</strong> <Highlight text={e.target} limit={140} /></Show>
      <ChangeChips tool={e} />
      <Show when={failedEvent(e)}><span class={styles.statusChip} data-tone="failure">Failed{failureText(e) && ' · '}<Highlight text={failureText(e)} limit={240} /></span></Show>
    </div>
  }</For>
}
