import { createMemo, createSignal, For, Show, untrack } from 'solid-js'
import type { FlowEvent } from '../data/contract.gen'
import type { PanelContext } from '../panels/types'
import { V2ThinkingBadge, V2ThinkingBlockCard } from '../panels/v2/V2Visuals'
import { CodeView } from '../ui/CodeView'
import { fullTime } from './flowModel'
import { path, Resource } from './shared'
import { blockNote, blockTitle, blockVisibility, isFullBlob, missingNote, reportsThinking, thinkingCard, thinkingQuery, type ThinkingDetail } from './thinkingModel'
import styles from './flow.module.css'

/**
 * The thinking text of one model call in the step inspector, read on demand: each block in order with its size and
 * time. A call that reported thinking reads it when the inspector shows the call; any other call offers a closed
 * "Look up thinking text" that reads it when opened (a source may store text without reporting its size).
 */
export function ThinkingBlocks(props: { ctx: PanelContext; session: string; call: FlowEvent }) {
  const ctx = untrack(() => props.ctx)
  const [opened, setOpened] = createSignal(false)
  const wanted = () => reportsThinking(props.call) || opened()
  const read = ctx.detail<ThinkingDetail>(createMemo(() =>
    wanted() ? path(ctx, '/api/board/thinking', thinkingQuery(props.session, props.call)) : undefined))
  const blocks = () => <Resource read={read} what="the thinking text" part>{data => <Show when={data().blocks.length}
    fallback={<p class={styles.notice} role="status">{missingNote(props.call)}</p>}>
    <For each={data().blocks}>{(block, index) =>
      <section class={styles.toolDetail}>
        <strong>{blockTitle(block, index(), data().blocks.length)}</strong> <time>{fullTime(block.ts)}</time>
        <Show when={isFullBlob(block)}> · Full blob</Show>
        <Show when={!block.visibility_class && !block.block_kind && !block.content_state && thinkingCard(block).text}
          fallback={<V2ThinkingBlockCard block={thinkingCard(block)} />}>
          <details open={data().blocks.length <= 3}>
            <summary><V2ThinkingBadge visibility_class={blockVisibility(block)} /> Thinking text</summary>
            <CodeView label={`Thinking block ${index() + 1}`} text={block.text} wrap copy />
          </details>
        </Show>
        <Show when={!block.text && ['visible', 'unknown'].includes(blockVisibility(block))}>
          <p class={styles.notice}>{blockNote(block)}</p>
        </Show>
      </section>
    }</For>
  </Show>}</Resource>
  return <Show when={reportsThinking(props.call)} fallback={
    <details class={styles.toolDetail} onToggle={event => { if (event.currentTarget.open) setOpened(true) }}>
      <summary>Look up thinking text <span class={styles.target}>not reported for this call</span></summary>
      <Show when={opened()}>{blocks()}</Show>
    </details>
  }>{blocks()}</Show>
}
