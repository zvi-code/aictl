// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createSignal, flush, type Accessor } from 'solid-js'
import type { PanelContext } from '../../src/panels/types'
import type { DrawerProps } from '../../src/shell/drawerTypes'
import { installDom, mount } from './dom'

// Flow reads routes of its own; it says when its first answer arrived (onAnswer), and the drawer reads its header after.
const flowState = vi.hoisted(() => ({ answers: true }))
vi.mock('../../src/drawer/tabs/Flow', () => ({ default: (props: { onAnswer?: () => void }) => {
  // eslint-disable-next-line solid/reactivity -- a stub tab: it answers once, as a real tab does from an effect
  if (flowState.answers) queueMicrotask(() => props.onAnswer?.())
  return <p>flow body</p>
} }))
vi.mock('../../src/drawer/tabs/Overview', () => ({ default: () => <p>overview body</p> }))
const { default: DrawerView } = await import('../../src/drawer/DrawerView')

const ID = '1f4c8ec7-7a9a-44a9-b1b5-056b06402d35'
// A Copilot CLI session: first event 08:10:49Z, last 12:45:26Z, a process started 1 h 37 min before the end.
const detail = {
  agent: { id: ID, title: 'aictl-test-session', status: 'idle', tool: 'copilot-cli', project: '/work/aictl', models: ['gemini-4-argon'],
    started_at: 1795421449.764, ended_at: null, last_activity_at: 1795437926.225, tool_calls: 25 },
  turns: new Array(7).fill({}), tool_calls: new Array(25).fill({}), errors: [{}], loop: null, checkpoints: [], context_files: { loaded: [] },
}

/** A drawer shell that answers each detail route from `routes` and records what it was asked. */
function harness(tab: string, observations = 0, answered = true, status = 'idle') {
  const asked: string[] = []
  const settled: (() => boolean)[] = []
  // Whether each read was settled at the moment its path was asked for, as the cache asks at acquire.
  const acquired: boolean[] = []
  const [tabNow, setTab] = createSignal(tab)
  const ctx = {
    scope: () => 'local', nodeId: () => null, stopped: () => false, copy() {}, stopAgent() {},
    board: (name: string) => name === 'agents' ? [] : name === 'tool_labels' ? { 'copilot-cli': 'Copilot CLI' } : undefined,
    client: { store: { topic: (name: string) => name === 'configuration.loaded' && observations
      ? new Map([['x', { data: { native_session_id: ID, session_id: ID, effective_known: true, unknown: [],
        evidence: Array.from({ length: observations }, (_, index) => ({ key: `k${index}`, source: 'usage', value: 'v', observed_at: 1795437926 })) } }]])
      : undefined, meta: { capabilities: { topics: {} } } }, status: { error: null, connected: true }, resync() {} },
    detail: <T,>(target: Accessor<string | undefined>, _format?: 'text', options?: { settled?: boolean | (() => boolean) }) => {
      const now = () => typeof options?.settled === 'function' ? options.settled() : !!options?.settled
      settled.push(now)
      let had = false
      const read = () => {
        const value = target()
        if (!value) { had = false; return undefined }
        if (!had) { had = true; acquired.push(now()) }
        if (!asked.includes(value)) asked.push(value)
        // The counts part answers the numbers of the tabs only, as the server does (session_details.detail_counts).
        if (answered && value.includes('part=counts')) {
          return { data: { counts: { turns: detail.turns?.length, errors: detail.errors?.length } } as T, status: 'ready' as const, error: null }
        }
        return answered ? { data: { ...detail, agent: { ...detail.agent, status } } as T, status: 'ready' as const, error: null }
          : { data: undefined, status: 'loading' as const, error: null }
      }
      return Object.assign(read, { retry: () => {} })
    },
  } as unknown as PanelContext
  const shell = { ctx, get stack() { return [{ type: 'agent', id: ID, tab: tabNow() }] }, open() {}, back() {}, close() {}, changeTab() {} } as unknown as DrawerProps
  return { asked, shell, settled, acquired, setTab }
}

beforeEach(() => { installDom(); flowState.answers = true })

describe('DRW-HDR-03 · The header does not depend on the tab', () => {
  it('reads the agent detail for a deep link to Flow and fills the header and the tab counts on first render', async () => {
    const { asked, shell } = harness('flow')
    const { host, dispose } = mount(() => <DrawerView {...shell} />)
    await new Promise(resolve => setTimeout(resolve, 0)); flush()
    // Flow reads routes of its own: the drawer reads the header and the numbers of the tabs, not a tab's part.
    expect(asked).toEqual([`/api/board/agent?id=${ID}&part=header`, `/api/board/agent?id=${ID}&part=counts`])
    const header = host.querySelector('aside')!.textContent!
    expect(header).toContain('aictl-test-session')
    expect(header).toContain('Copilot CLI')
    expect(header).toContain('gemini-4-argon')
    expect(header).toContain('aictl')
    const counts = Object.fromEntries(Array.from(host.querySelectorAll('[role=tab]')).map(tab =>
      [tab.getAttribute('aria-label'), tab.querySelector('span')?.textContent]))
    expect(counts).toMatchObject({ Turns: '7', 'Tool calls': '25', 'Failures and loops': '1' })
    dispose()
  })

  // On a small store, queries that run at once slow each other: a Turns part of 2.4 s took 17.6 s beside the
  // header and the counts.
  it('reads the open tab\'s part first, and the header and the tab numbers only after it', async () => {
    const waiting = harness('turns', 0, false)
    const first = mount(() => <DrawerView {...waiting.shell} />)
    await new Promise(resolve => setTimeout(resolve, 0)); flush()
    expect(waiting.asked).toEqual([`/api/board/agent?id=${ID}&part=turns`])
    first.dispose()
    const answered = harness('turns')
    const second = mount(() => <DrawerView {...answered.shell} />)
    await new Promise(resolve => setTimeout(resolve, 0)); flush()
    expect(answered.asked).toEqual([`/api/board/agent?id=${ID}&part=turns`, `/api/board/agent?id=${ID}&part=header`,
      `/api/board/agent?id=${ID}&part=counts`])
    second.dispose()
  })

  // Opened at Flow, the header and the counts were read beside Flow's own read, against the order the owner chose.
  it('reads nothing of its own until Flow\'s first answer arrives, then the header and the tab numbers', async () => {
    flowState.answers = false
    const waiting = harness('flow')
    const first = mount(() => <DrawerView {...waiting.shell} />)
    await new Promise(resolve => setTimeout(resolve, 0)); flush()
    expect(waiting.asked).toEqual([])
    expect(first.host.querySelector('aside')!.textContent).toContain('Reading the session…')
    first.dispose()
  })

  it('keeps the room of every count badge before the counts arrive, so the tab bar does not wrap again', async () => {
    const { shell } = harness('flow', 0, false)
    const { host, dispose } = mount(() => <DrawerView {...shell} />)
    await new Promise(resolve => setTimeout(resolve, 0)); flush()
    const reserved = Array.from(host.querySelectorAll('[role=tab]')).filter(tab => tab.querySelector('[data-reserved]'))
      .map(tab => tab.getAttribute('aria-label'))
    expect(reserved).toEqual(['Context', 'Instructions', 'Turns', 'Tool calls', 'Failures and loops', 'Changes', 'Artifacts', 'Commits'])
    dispose()
  })

  it('shows the session span from its own first and last activity, with the total, and no process exit time', async () => {
    const { shell } = harness('flow')
    const { host, dispose } = mount(() => <DrawerView {...shell} />)
    await new Promise(resolve => setTimeout(resolve, 0)); flush()
    const text = host.querySelector('aside')!.textContent!
    expect(text).toContain('→')
    expect(text).toContain('4 h 35 min')
    expect(text).not.toMatch(/Ended /)
    dispose()
  })

  it('counts the observations of the runtime settings in the singular and the plural', async () => {
    for (const [observations, word] of [[1, 'observation'], [2, 'observations']] as const) {
      const { shell } = harness('flow', observations)
      const { host, dispose } = mount(() => <DrawerView {...shell} />)
      await new Promise(resolve => setTimeout(resolve, 0)); flush()
      expect(host.querySelector('summary')?.textContent).toBe(`Effective runtime settings · ${observations} ${word}`)
      dispose()
    }
  })

  it('says the session is being read until the first answer, never that its times are not recorded', async () => {
    const { shell } = harness('flow', 0, false)
    const { host, dispose } = mount(() => <DrawerView {...shell} />)
    await new Promise(resolve => setTimeout(resolve, 0)); flush()
    const text = host.querySelector('aside')!.textContent!
    expect(text).toContain('Reading the session…')
    expect(text).not.toMatch(/not recorded|Not available/)
    dispose()
  })

  it('reads an ended session once: its reads are settled, those of a session still open are not', async () => {
    for (const [status, expected] of [['ended', true], ['stopped', true], ['idle', false], ['running', false]] as const) {
      const { shell, settled } = harness('flow', 0, true, status)
      const { dispose } = mount(() => <DrawerView {...shell} />)
      await new Promise(resolve => setTimeout(resolve, 0)); flush()
      expect(settled.length, status).toBeGreaterThan(0)
      expect(settled.map(read => read()), status).toEqual(settled.map(() => expected))
      dispose()
    }
  })

  it('still knows an ended session has ended at the moment a tab switch moves its detail to another read', async () => {
    const { shell, acquired, setTab } = harness('flow', 0, true, 'ended')
    const { dispose } = mount(() => <DrawerView {...shell} />)
    await new Promise(resolve => setTimeout(resolve, 0)); flush()
    // The first read of the session, its header, cannot know its status yet; the numbers of the tabs are read after
    // it, as ended.
    expect(acquired).toEqual([false, true])
    // Flow to Overview: the header read lets the detail go and the tab's read takes it. For that moment no read
    // holds the session, and the tab's read must still be settled, or the whole session is read again.
    setTab('overview')
    await new Promise(resolve => setTimeout(resolve, 0)); flush()
    setTab('flow')
    await new Promise(resolve => setTimeout(resolve, 0)); flush()
    expect(acquired.slice(1).every(Boolean)).toBe(true)
    expect(acquired.length).toBeGreaterThan(2)
    dispose()
  })
})
