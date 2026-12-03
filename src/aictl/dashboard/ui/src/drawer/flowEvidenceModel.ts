import type { FlowEvent } from '../data/contract.gen'
import { fmtBytes, fmtN } from '../design/format'
import { formatDropReasons } from '../panels/v2/V2Visuals'
import { failedEvent } from './flowModel'
import { blockVisibility, reportsThinking } from './thinkingModel'

export type Preview = NonNullable<FlowEvent['thinking_preview']>[number]
export type FileEffect = NonNullable<FlowEvent['observed_changes']>[number]
export const changesOf = (tool: FlowEvent) => tool.type === 'tool_use' && !failedEvent(tool) ? tool.observed_changes ?? [] : []
export const basename = (path: string) => path.split(/[/\\]/).at(-1) || 'Path not retained'
export const diffText = (change: FileEffect) =>
  [change.lines_added != null && `+${change.lines_added}`, change.lines_removed != null && `−${change.lines_removed}`].filter(Boolean).join(' ')
export const failureText = (event: FlowEvent) => [event.error_type, event.error_message ||
  (event.type === 'tool_use' ? event.result_summary || event.result_preview : ''), event.http_status && `HTTP ${event.http_status}`,
  event.exit_code != null && `exit ${event.exit_code}`].filter(Boolean).join(' · ')

export const hasDrops = (call: FlowEvent) => !!(call.thinking_dropped_blocks || call.thinking_dropped_reasons?.length)
export const showThinking = (call: FlowEvent | undefined, mode?: string) =>
  !!call && (mode == null ? reportsThinking(call) || hasDrops(call) : mode !== 'off')
export const droppedText = (call: FlowEvent) => {
  const lead = call.thinking_dropped_blocks ? `${call.thinking_dropped_blocks} dropped` : 'Dropped blocks'
  const summary = formatDropReasons(call.thinking_dropped_reasons)
  return summary ? `${lead} · ${summary}` : lead
}
export const signature = (block: Preview) => block.has_signature == null ? 'signature not reported' : block.has_signature ? 'signed' : 'unsigned'

export function thinkingSummary(call: FlowEvent) {
  const blocks = call.thinking_preview ?? []
  const groups = new Map<string, number>()
  for (const block of blocks) {
    const visibility = blockVisibility(block)
    groups.set(visibility, (groups.get(visibility) ?? 0) + 1)
  }
  const parts: string[] = []
  for (const [kind, count] of groups) {
    const members = blocks.filter(b => blockVisibility(b) === kind)
    parts.push(kind === 'encrypted' && count === 1 ? 'Encrypted' : `${count} ${kind}`)
    if (kind === 'visible' && members.every(b => b.chars != null)) parts.push(`${fmtN(members.reduce((n, b) => n + b.chars!, 0))} chars`)
    if (kind === 'encrypted' && members.every(b => b.encrypted_bytes != null)) parts.push(fmtBytes(members.reduce((n, b) => n + b.encrypted_bytes!, 0)))
  }
  if (!blocks.length && reportsThinking(call)) {
    if (call.thinking_chars) parts.push(`${fmtN(call.thinking_chars)} thinking chars`)
    else if (call.reasoning_tokens || call.thinking_tokens) parts.push(`${fmtN(call.reasoning_tokens || call.thinking_tokens)} reasoning tokens`)
    else parts.push(`${call.thinking_block_count} blocks`)
  }
  if (hasDrops(call)) parts.push(droppedText(call))
  return parts.join(' · ') || 'No thinking reported'
}

/** Match the Flow filter's whitespace-separated literal terms, including punctuation in paths. */
export function searchTerms(query: string) {
  const terms = [...new Set(query.trim().split(/\s+/).filter(Boolean))].sort((a, b) => b.length - a.length)
  return terms.length ? new RegExp(`(${terms.map(t => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`, 'iu') : undefined
}

/** Keep a match in view even when it falls beyond the ordinary prompt/target excerpt. */
export function matchExcerpt(text: string, match: RegExp | undefined, limit: number) {
  if (text.length <= limit) return text
  const at = match ? text.search(match) : -1
  const start = Math.max(0, at - Math.min(24, Math.floor(limit / 4)))
  return `${start ? '…' : ''}${text.slice(start, start + limit)}${start + limit < text.length ? '…' : ''}`
}
