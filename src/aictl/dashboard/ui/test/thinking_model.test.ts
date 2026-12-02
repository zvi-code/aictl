import { describe, expect, it } from 'vitest'
import type { FlowEvent } from '../src/data/contract.gen'
import { blockNote, blockTitle, blockVisibility, canReadText, isFullBlob, missingNote, reportsThinking, thinkingCard,
  thinkingQuery, type ThinkingBlock } from '../src/drawer/thinkingModel'
import { deriveThinking } from '../src/offline/derive'

const call = (extra: Partial<FlowEvent> = {}): FlowEvent =>
  ({ type: 'api_call', ts: 1700000000.25, source: 'store', rt_tokens: null, cum_tokens: null, ...extra })
const block = (extra: Partial<ThinkingBlock> = {}): ThinkingBlock => ({
  thinking_key: 'k', request_key: 'r', ts: 1700000000, agent_id: '', model: 'm', turn_index: 1, block_index: 0,
  chars: 1204, tool: 'claude-code', text: '', text_state: 'kept', ...extra,
})

describe('Thinking text of a model call in the flow', () => {
  it('reads the blocks only of a call that reported thinking', () => {
    expect(reportsThinking(call())).toBe(false)
    expect(reportsThinking(call({ thinking_chars: 10 }))).toBe(true)
    expect(reportsThinking(call({ reasoning_tokens: 3 }))).toBe(true)
  })

  it('names the call by session, time and agent; the main agent sends no agent', () => {
    expect(thinkingQuery('s', call())).toEqual({ session_id: 's', ts: 1700000000.25, agent: undefined })
    expect(thinkingQuery('s', call({ agent_id: 'sub' }))).toEqual({ session_id: 's', ts: 1700000000.25, agent: 'sub' })
  })

  it('says why a block has no text, with the stored size, never an empty box', () => {
    expect(blockNote(block({ text_state: 'not_kept' }))).toBe('Text not kept: this node does not keep text (1,204 characters reported).')
    expect(blockNote(block({ text_state: 'expired', chars: null }))).toContain('an unknown number of characters')
    expect(blockNote(block({ text_state: 'not_stored' }))).toContain('No text was stored')
    expect(blockNote(block({ text: 'x' }))).toBe('')
    expect(blockTitle(block(), 1, 3)).toBe('Block 2 of 3 · 1,204 characters')
  })

  it('says what the call reported when no block is stored', () => {
    expect(missingNote(call({ thinking_chars: 5400 }))).toMatch(/^The model reported 5,400 characters of thinking/)
    expect(missingNote(call({ reasoning_tokens: 30 }))).toMatch(/^The model reported 30 tokens of thinking/)
  })

  it.each([
    ['encrypted', 'expired', 'Provider-encrypted; no plaintext is available'],
    ['redacted', 'not_kept', 'Redacted by provider'],
    ['empty', 'not_stored', 'Empty block reported'],
  ] as const)('shows %s independently of retention and never exposes a plaintext fallback', (visibility_class, text_state, note) => {
    const b = block({ visibility_class, text_state, text: 'not plaintext', encrypted_bytes: 4096, has_signature: true })
    expect(blockNote(b)).toBe(note)
    expect(canReadText(b)).toBe(false)
    expect(thinkingCard(b)).toMatchObject({ visibility_class, text: '', has_signature: true, encrypted_bytes: 4096 })
  })

  it('distinguishes encrypted-only blocks from summaries with a visible body and an encrypted component', () => {
    expect(blockVisibility(block({ block_kind: 'encrypted_only', has_encrypted_content: true }))).toBe('encrypted')
    const text = 'λ'.repeat(29_012) + 'last character'
    const b = block({ block_kind: 'summary_with_encrypted', has_encrypted_content: true, provider: 'vscode-chat',
      block_title: 'Inspect the inputs', duration_ms: 740, has_signature: true, text, chars: text.length, content_state: 'reassembled' })
    expect(thinkingCard(b)).toMatchObject({ visibility_class: 'visible', provider: 'vscode-chat', text_state: 'reassembled',
      block_title: b.block_title, duration_ms: 740, has_signature: true, text })
    expect(isFullBlob(b)).toBe(true)
    expect(isFullBlob({ ...b, content_state: 'missing_blob' })).toBe(false)
    const expired = { ...b, text_state: 'expired' }
    expect(blockNote(expired)).toContain('older than the text period')
    expect(isFullBlob(expired)).toBe(false)
    expect(blockVisibility({ visibility_class: 'future', chars: 100 })).toBe('unknown')
  })

  it('derives Flow blocks from saved trace and bulk data without losing metadata or restoring expired text', () => {
    const text = 'reason '.repeat(4100)
    const visible = block({ text: text.slice(0, 4000), chars: text.length })
    const expired = block({ thinking_key: 'expired', text_state: 'expired' })
    const bulk = [visible, expired].map(b => ({ ...b, call_ts: b.ts, call_agent: '' }))
    const meta = { provider: 'vscode-chat', block_kind: 'summary', visibility_class: 'visible', blob_hash: 'hash',
      has_encrypted_content: false, encrypted_bytes: 0, has_signature: true, block_title: 'A plan', duration_ms: 210 }
    const trace = bulk.map(b => ({ ...b, ...meta, session_id: 's', node_id: 'n', row_type: 'block', text_state: 'reassembled', text }))
    const ok = (body: unknown) => ({ status: 200, type: 'application/json', body: JSON.stringify(body) })
    const answers = { '/api/board/agent/offline?part=thinking': ok({ blocks: bulk, session_id: 's' }),
      '/api/v2/session/thinking?include_text=true&node=n&session_id=s': ok({ rows: trace }) }
    const q = new URLSearchParams({ session_id: '["n","s"]', ts: String(visible.ts) })
    const result = JSON.parse(deriveThinking(q, answers)!.body).blocks as ThinkingBlock[]
    expect(result.find(b => b.thinking_key === 'k')).toMatchObject({ ...meta, content_state: 'reassembled', text_state: 'kept', text })
    expect(result.find(b => b.thinking_key === 'expired')).toMatchObject({ text: '', block_title: '', text_state: 'expired' })
    expect(result[0]).not.toHaveProperty('call_ts')
    expect(result[0]).not.toHaveProperty('call_agent')
  })
})
