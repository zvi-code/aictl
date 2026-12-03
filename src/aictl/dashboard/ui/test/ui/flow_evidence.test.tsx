// @vitest-environment jsdom
import { flush } from 'solid-js'
import { beforeEach, expect, it, vi } from 'vitest'
import type { FlowEvent } from '../../src/data/contract.gen'
import Flow from '../../src/drawer/tabs/Flow'
import { causalGraph, causalTurns } from '../../src/drawer/flowCausalModel'
import { flowModel } from '../../src/drawer/flowModel'
import { stepsOf } from '../../src/drawer/flowSteps'
import { droppedText } from '../../src/drawer/flowEvidenceModel'
import { StepPreview } from '../../src/drawer/FlowParts'
import { selectEvents } from '../../src/offline/derive'
import { installDom, mount } from './dom'
import { harness } from './drawer_harness'

const event = (type: string, ts: number, step: number, extra: Partial<FlowEvent>): FlowEvent =>
  ({ type, ts, step, step_n: step, source: 'store', rt_tokens: null, cum_tokens: null, turn_index: 1, ...extra })
const change = { path: '/spec/needle.ts', action: 'edit', lines_added: 8, lines_removed: 2 }
const visible = { thinking_key: 'block/1', request_key: 'r2', visibility_class: 'visible', block_title: 'Needle review',
  excerpt: 'Find the needle', chars: 403, has_signature: true, duration_ms: 87, has_blob: true }
const encrypted = { thinking_key: 'block/2', request_key: 'r2', visibility_class: 'encrypted', excerpt: 'must never render',
  block_title: 'must never render', encrypted_bytes: 14200, has_signature: false }
const events = [
  event('user_message', 1, 1, { message: 'Inspect the needle' }),
  event('api_call', 2, 2, { request_key: 'r1', model: 'm', thinking_dropped_blocks: 3, thinking_dropped_reasons: ['prefix_mismatch'] }),
  event('tool_use', 3, 2, { to: 'Write', success: false, error_message: 'needle failed', observed_changes: [change] }),
  event('api_call', 4, 3, { request_key: 'r2', api_call_id: 'a2', model: 'm', duration_ms: 900,
    thinking_preview: [visible, encrypted], thinking_block_count: 4 }),
  event('tool_use', 5, 3, { to: 'Edit', target: change.path, tool_call_id: 'edit', success: true,
    output_bytes: 39_601, observed_changes: [change] }),
  event('api_call', 6, 4, { request_key: 'r3', model: 'm', thinking_block_count: 0, thinking_preview: [],
    thinking_dropped_blocks: 0, thinking_dropped_reasons: [] }),
]
const full = 'Complete retained text\n'.repeat(30) + 'END OF BLOCK'
const render = (reference?: string, captureMode = 'full') => {
  const tools = harness({
    '/api/board/agent/flow': q => {
      const { visible, scope } = selectEvents(events, q)
      return { session_id: 'sess-1', turns: visible, scope, capture_mode: captureMode, summary: { total_turns: 1, session_turns: 1,
        total_api_calls: 3, matched_events: visible.length, total_tokens: 0, offset: 0, turn_marks: [] } }
    },
    '/api/board/agent': () => ({}), '/api/session-mcp-usage': () => ({}),
    '/api/board/thinking': () => ({ blocks: [{ ...visible, text: full, text_state: 'kept', content_state: 'reassembled' }] }),
  })
  if (reference) tools.tab.entry.flowRef = { field: 'request_id', id: reference }
  const view = mount(() => <Flow {...tools.tab} />)
  return { ...view, ...tools }
}
const press = (el: Element, label: string) => {
  const b = [...el.querySelectorAll('button')].find(b => b.textContent?.trim() === label)
  expect(b, label).toBeDefined(); b!.click(); flush()
}
beforeEach(installDom)

it('omits empty thinking stripes in Diagram, List and Table but keeps the inspector lookup', () => {
  const { host, asked, dispose } = render()
  try {
    const empty = () => host.querySelector<HTMLElement>('[data-row-id="step:4"]')!
    for (const view of ['Diagram', 'List', 'Table']) {
      press(host, view)
      for (const mode of ['Inline', 'Compact']) {
        press(host.querySelector('[aria-label="Thinking display"]')!, mode)
        expect(empty().querySelector('[data-step-row]')).not.toBeNull()
        expect(empty().querySelector('[aria-label="Round thinking"]')).toBeNull()
        expect(empty().textContent).not.toContain('No thinking reported')
        expect(host.querySelector('[data-row-id="step:2"] [aria-label="Round thinking"]')?.textContent).toContain('3 dropped')
      }
    }
    empty().querySelector<HTMLButtonElement>('[data-step-row]')!.click(); flush()
    const lookup = host.querySelector('[aria-label="Step inspector"] details > summary')
    expect(lookup?.textContent).toContain('Look up thinking text')
    expect(asked.filter(v => v.includes('/thinking'))).toEqual([])
  } finally { dispose() }
})

it('honors capture mode when the shared row popover opens outside the step list', () => {
  vi.useFakeTimers()
  const { host, dispose } = render(undefined, 'metadata')
  try {
    const row = host.querySelector('[data-row-id="step:3"] [data-step-row]')!
    const badge = row.querySelector('[data-return-size="heavy"]')!
    badge.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }))
    vi.advanceTimersByTime(350); flush()
    const card = document.getElementById(row.getAttribute('aria-describedby')!)!
    expect(card.textContent).toContain('Select to inspect')
    expect(card.textContent).toContain('↑ sent: not reported · ↓ returned: 39,601 B')
    expect(card.textContent).not.toContain('Find the needle')
  } finally { dispose(); vi.useRealTimers() }
})

it('counts repeated drop reasons and limits a mixed summary to its two most frequent reasons', () => {
  const reason = 'prefix_binding_mismatch', reasons = Array<string>(67).fill(reason)
  const call = event('api_call', 10, 1, { thinking_dropped_blocks: 67, thinking_dropped_reasons: reasons })
  expect(droppedText(call)).toBe(`67 dropped · ${reason} ×67`)
  expect(droppedText({ ...call, thinking_dropped_blocks: 71, thinking_dropped_reasons: [...reasons, 'budget', 'limit', 'budget', 'model'] }))
    .toBe(`71 dropped · ${reason} ×67 · budget ×2 · +2 more`)
})

it.each([0, 1])('shows labeled metrics and a single command with exit %i in the tool card', exit => {
  const command = 'cd C:\\project; Get-Location'
  const steps = stepsOf(flowModel([
    event('api_call', 10, 16, { model: 'test-model', finish_reason: 'tool_calls', request_n: 22,
      tokens: { input: 2, output: 233, cache_read: 116000, cache_creation: 544 }, duration_ms: 3800, ttft_ms: 2100, cost_usd: .03,
      thinking_preview: [encrypted, visible] }),
    event('tool_use', 11, 16, { to: 'powershell', target: command, duration_ms: 5700, exit_code: exit,
      input_bytes: 324, output_bytes: 556, success: !exit, observed_changes: [change] }),
  ]).events)
  const { host, dispose } = mount(() => <StepPreview step={steps[0]} />)
  try {
    expect(host.querySelector('header')?.textContent).toContain('Step #16 · Model request')
    expect(host.querySelector('header')?.textContent).not.toContain(command)
    expect(host.querySelector('code')?.textContent).toBe(command)
    expect(host.textContent!.split(command)).toHaveLength(2)
    expect(host.querySelector('[aria-label="Stop: Tool calls"]')?.textContent).toBe('Tool calls')
    expect(Object.fromEntries([...host.querySelectorAll('dt')].map(dt => [dt.textContent, dt.nextElementSibling?.textContent])))
      .toMatchObject({ Input: '2', Output: '233', 'Cache read': '116 k', 'Cache write': '544', Duration: '3.8 s', TTFT: '2.1 s', Cost: '$0.03' })
    const tools = host.querySelector('[aria-label="Tools (1)"]')!
    expect(tools.querySelector(`[data-tone="${exit ? 'bad' : 'ok'}"]`)?.textContent).toBe(`exit ${exit}`)
    expect(tools.textContent?.includes('+8 −2 · needle.ts')).toBe(!exit)
    expect(host.textContent).toContain('Find the needle')
    expect(host.textContent).not.toContain('must never render')
    expect(host.querySelector('footer')?.textContent).toBe('Select to inspect')
  } finally { dispose() }
})

it('opens on previews, distinguishes missing and encrypted evidence, and expands only the requested key', () => {
  const { host, asked, dispose } = render()
  try {
    expect(host.querySelector('[data-flow-context] button')?.getAttribute('aria-expanded')).toBe('false')
    const row = host.querySelector('[data-row-id="step:3"]')!, stripe = row.querySelector('[aria-label="Round thinking"]')!
    expect(stripe.textContent).toContain('Post-failure reasoning')
    expect(stripe.textContent).toContain('87 ms')
    expect(stripe.textContent).not.toContain('900 ms')
    expect(stripe.textContent).toContain('Encrypted reasoning · 14.2 KB · unsigned')
    expect(stripe.textContent).not.toContain('must never render')
    expect(stripe.querySelector('[data-visibility="encrypted"] button')).toBeNull()
    expect(stripe.textContent).toContain('+ 2 more blocks')
    expect(host.querySelector('[data-row-id="step:2"]')?.textContent).toContain('3 dropped · prefix_mismatch')
    expect(host.querySelector('[data-row-id="step:2"] [data-tone="change"]')).toBeNull()
    expect(row.querySelector('[data-tone="change"]')?.getAttribute('title')).toBe(change.path)
    expect(asked.filter(v => v.includes('/thinking'))).toEqual([])
    press(stripe, 'Expand full')
    expect(asked.filter(v => v.includes('/thinking'))).toEqual(['/api/board/thinking?session_id=sess-1&key=block%2F1'])
    expect(stripe.querySelector('code')?.textContent).toBe(full)
    press(host, 'Compact')
    expect(stripe.querySelector('[data-visibility]')).toBeNull()
    stripe.querySelector('button')!.click(); flush()
    expect(stripe.querySelector('[data-visibility="visible"]')).not.toBeNull()
    press(host, 'Off')
    expect(row.querySelector('[aria-label="Round thinking"]')).toBeNull()
    row.querySelector<HTMLButtonElement>('[data-step-row]')!.click(); flush()
    expect(host.querySelector('[aria-label="Step inspector"]')?.textContent).toContain('Needle review')
  } finally { dispose() }
})

it('finds exact request keys on arrival and connects graph selection to the diagram inspector', () => {
  localStorage.setItem('aictl-pref-flow-view', 'causal')
  const { host, dispose } = render('a2')
  try {
    expect(host.querySelector('[data-row-id="step:3"] [data-diagram-row]')?.getAttribute('aria-pressed')).toBe('true')
    expect(host.querySelector('[data-row-id="step:3"] [data-visibility="visible"]')).not.toBeNull()
    press(host, 'Causal Graph')
    const graph = host.querySelector('[aria-label="Turn causal graph"]')!
    expect(graph.querySelector('[data-keyed="true"]')).not.toBeNull()
    const edit = graph.querySelector<HTMLElement>('[role="button"][aria-label^="Edit:"]')!
    edit.focus(); flush()
    const tip = document.getElementById(edit.getAttribute('aria-describedby')!)!
    expect(tip.querySelector('code')?.textContent).toBe(change.path)
    expect(tip.textContent).toContain('Tool calledit')
    const failed = graph.querySelector<HTMLElement>('[role="button"][aria-label^="Tool failed"]')!
    failed.click(); flush()
    expect(host.querySelector('[aria-label="Step inspector"] h3')?.textContent).toBe('Step #2')
    press(graph, 'Reveal in Diagram')
    expect(host.querySelector('[data-row-id="step:2"] [data-diagram-row]')?.getAttribute('aria-pressed')).toBe('true')
  } finally { dispose() }
})

it('highlights literal matches across prompt, thinking, error, and observed path; counts groups, not events', () => {
  const { host, dispose } = render()
  try {
    const input = host.querySelector<HTMLInputElement>('[type="search"]')!
    input.value = 'needle'; input.dispatchEvent(new Event('input', { bubbles: true })); flush()
    input.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); flush()
    expect(host.textContent).toContain('3 matching steps in 1 turn')
    for (const selector of ['[data-turn-prompt]', '[data-visibility="visible"]', '[data-tone="failure"]', '[data-tone="change"]']) {
      expect(host.querySelector(`${selector} mark`)?.textContent?.toLowerCase()).toBe('needle')
    }
    press(host, 'Edits')
    expect(host.querySelectorAll('[data-step-row]')).toHaveLength(2)
    press(host, 'Thinking')
    expect(host.querySelectorAll('[data-step-row]')).toHaveLength(1)
  } finally { dispose() }
})

it('uses solid graph edges only for recorded identifiers and leaves failed edits without file effects', () => {
  const steps = stepsOf(flowModel(events).events)
  const { nodes, edges } = causalGraph(causalTurns(steps)[0])
  expect(nodes.filter(n => n.kind === 'change').map(n => n.step)).toEqual(['step:3'])
  expect(edges.filter(e => e.to.kind === 'thinking').every(e => e.keyed)).toBe(true)
  expect(edges.find(e => e.to.kind === 'change')?.keyed).toBe(true)
  expect(edges.filter(e => e.to.kind === 'tool').every(e => !e.keyed)).toBe(true)
  expect(edges.find(e => e.to.title === 'Post-failure reasoning')?.keyed).toBe(false)
  expect(JSON.stringify(nodes)).not.toContain('must never render')
})
