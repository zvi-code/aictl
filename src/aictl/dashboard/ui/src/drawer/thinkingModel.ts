// The thinking text of one model call in the flow: when the inspector reads it, and what it says when the text is
// not there. The text itself is read on demand (/api/board/thinking), never with the flow page.
import type { DetailThinking, FlowEvent } from '../data/contract.gen'
import type { V2ThinkingTraceRow } from '../data/v2'
import { fmtNum } from '../design/format'

export const visibilityClasses = ['visible', 'encrypted', 'redacted', 'empty'] as const
export type Visibility = typeof visibilityClasses[number] | 'unknown'
export interface ThinkingMetadata {
  provider?: string | null; block_kind?: string | null; visibility_class?: string | null
  has_encrypted_content?: boolean | null; encrypted_bytes?: number | null; has_signature?: boolean | null
  block_title?: string | null; duration_ms?: number | null; blob_hash?: string | null
  content_state?: string | null
}
export type ThinkingBlock = DetailThinking['blocks'][number] & ThinkingMetadata
export type ThinkingDetail = Omit<DetailThinking, 'blocks'> & { blocks: ThinkingBlock[] }
type BlockFacts = ThinkingMetadata & { text_state?: string; text?: string; snippet?: string; chars?: number | null }

/** Older offline copies have no visibility column. Only infer from their content, not their retention policy. */
export function blockVisibility(b: BlockFacts): Visibility {
  if (b.visibility_class) return visibilityClasses.find(v => v === b.visibility_class) ?? 'unknown'
  if (b.block_kind === 'redacted' || b.content_state === 'redacted') return 'redacted'
  if (b.block_kind === 'encrypted_only' || b.content_state === 'encrypted') return 'encrypted'
  if (b.block_kind === 'empty' || b.content_state === 'empty') return 'empty'
  if (['visible', 'summary', 'summary_with_encrypted'].includes(b.block_kind ?? '')) return 'visible'
  if (b.has_encrypted_content) return 'encrypted'
  return b.text || b.snippet || (b.chars ?? 0) > 0 ? 'visible' : 'unknown'
}

const withheld = (b: BlockFacts) => b.text_state === 'not_kept' || b.text_state === 'expired' || b.content_state === 'withheld'
export const canReadText = (b: BlockFacts) => blockVisibility(b) === 'visible' && !withheld(b) &&
  !['withheld', 'encrypted', 'redacted', 'empty'].includes(b.content_state ?? '')

export const isFullBlob = (b: BlockFacts) => canReadText(b) && b.content_state === 'reassembled' && !!b.text

/** The card takes the content state under the v2 name text_state; board text_state describes retention. */
export function thinkingCard(b: ThinkingBlock) {
  return {
    ...b, visibility_class: blockVisibility(b), text: canReadText(b) ? b.text : '',
    text_state: withheld(b) ? 'withheld' : b.content_state ?? b.text_state, provider: b.provider ?? '', block_kind: b.block_kind ?? '',
    block_title: withheld(b) ? '' : b.block_title ?? '', blob_hash: b.blob_hash ?? '',
  } satisfies Partial<V2ThinkingTraceRow>
}

/** Whether the call reported thinking: the inspector then reads its blocks at once, else when asked. */
export const reportsThinking = (call: FlowEvent) => !!(call.thinking_chars || call.reasoning_tokens || call.thinking_tokens ||
  call.thinking_block_count || call.thinking_preview?.length)

/** The query of the read of one call's blocks: the session, the call's time and its agent ("" for the main agent). */
export const thinkingQuery = (session: string, call: FlowEvent) =>
  ({ session_id: session, ts: call.ts, agent: call.agent_id || undefined })

const chars = (value: number | null | undefined) => value == null ? 'an unknown number of' : fmtNum(value)

/** Why a block shows no text, with the size the source reported. */
export function blockNote(block: BlockFacts): string {
  switch (blockVisibility(block)) {
    case 'encrypted': return 'Provider-encrypted; no plaintext is available'
    case 'redacted': return 'Redacted by provider'
    case 'empty': return 'Empty block reported'
  }
  const size = `${chars(block.chars)} characters`
  switch (block.text_state) {
    case 'not_kept': return `Text not kept: this node does not keep text (${size} reported).`
    case 'expired': return `Text no longer kept: older than the text period (${size} reported).`
    default:
      if (block.content_state === 'withheld') return 'Text withheld by policy or request.'
      if (block.content_state === 'missing_blob') return 'Full blob unavailable; only the stored fragment can be shown.'
      if (block.text_state === 'not_stored') return `No text was stored for this block (${size} reported).`
      return block.text || block.snippet ? '' : 'No plaintext returned for this block.'
  }
}

/** What a call that reported thinking says when none of its blocks is stored. */
export function missingNote(call: FlowEvent): string {
  if (!reportsThinking(call)) return 'No thinking text is stored for this call.'
  const size = call.thinking_chars ? `${fmtNum(call.thinking_chars)} characters`
    : call.reasoning_tokens ? `${fmtNum(call.reasoning_tokens)} tokens` : 'thinking'
  return `The model reported ${size} of thinking for this call; no block of its text is stored now ` +
    '(removed by retention, kept without text, or not linked to this call by its source).'
}

/** "Block 2 of 3 · 1,204 characters". */
export const blockTitle = (block: ThinkingBlock, index: number, count: number) =>
  `Block ${index + 1} of ${count} · ${chars(block.chars)} characters`
