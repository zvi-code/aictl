import type { DetailAgentTranscript, TranscriptTurn, UsageTokens } from '../data/contract.gen'

export function responseOf(turn: TranscriptTurn) {
  const chunks = new Set<string>()
  const add = (value?: string | null) => { if (value?.trim()) chunks.add(value.trim()) }
  add(turn.response)
  for (const action of turn.actions) if (action.kind === 'api_response') add(action.text)
  return [...chunks].join('\n\n')
}

export function visibleTurns(transcript: DetailAgentTranscript) {
  return 'turns' in transcript ? transcript.turns : []
}

/**
 * The number of each card as Turns, Flow and Timeline number turns: prompt turns only, counted from the session's first
 * prompt; null for the part before the first prompt (a card with no prompt event). The list may hold the newest turns
 * only: the numbers then count back from the session's prompt total when it is known, as Turns does (numberedTurns).
 */
export function transcriptNumbers(turns: readonly Pick<TranscriptTurn, 'prompt_event'>[], prompts?: number | null) {
  const counted = turns.filter(turn => turn.prompt_event).length
  let n = Math.max(0, (prompts ?? 0) - counted)
  return turns.map(turn => turn.prompt_event ? ++n : null)
}

export function transcriptIdentity(turn: TranscriptTurn) {
  // The full-turn route addresses the turn by this same timestamp.
  return String(turn.ts)
}

export function tokenParts(tokens: UsageTokens) {
  return ([
    ['Input', tokens.input], ['Cache read', tokens.cache_read], ['Output', tokens.output],
  ] as const).flatMap(([label, count]) => count != null && count > 0 ? [{ label, count }] : [])
}
