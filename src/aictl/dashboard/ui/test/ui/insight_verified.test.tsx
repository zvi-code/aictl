// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { flush } from 'solid-js'
import { beforeEach, describe, expect, it } from 'vitest'
import VerifiedCommits from '../../src/panels/insights/VerifiedCommits'
import {
  SEGMENTS, passMissingText, segmentHover, segmentText, sessionHover, sessionSplit, shareText, untestedText, verifiedHero, verifiedLine, verifiedNotes,
  type VerifiedBody, type VerifiedTool,
} from '../../src/panels/insights/verifiedModel'
import type { DetailState, PanelContext } from '../../src/panels/types'
import { drawerPatch, nextAddress } from '../../src/shell/viewState'
import { createBoxes } from '../../src/ui/Box'
import { toneFill } from '../../src/panels/insights/tones'
import { installDom, layoutHeaders, mount } from './dom'

const label = (tool: string) => ({ 'copilot-cli': 'Copilot CLI', 'copilot-desktop': 'Copilot app', 'claude-code': 'Claude Code' }[tool] ?? tool)
const zero = {
  passed: 0, unreported: 0, failed: 0, changed_after: 0, never_tested: 0, no_change: 0, unknown_change: 0, not_recorded: 0,
  by_subagent: 0, own_unseen: 0, commit_sessions: 0, top_session_commits: 0, edit_sessions: 0, untested_sessions: 0, commands: 10,
  commands_with_text: 10, test_runs: 0, test_results: 0, remote_commits: 0, edits_no_file: 0, sessions_no_text: 0,
  sessions_edits_unrecorded: 0, unchecked: 0,
}
const tool = (values: Partial<VerifiedTool> & { tool: string; commits: number | null }): VerifiedTool => ({
  ...zero, classified: null, unseen: null, checked: false, unseen_share: null, own_unseen_share: null,
  pass_tool: ['copilot-cli', 'copilot-desktop'].includes(values.tool), ...values,
} as VerifiedTool)
const cli = tool({
  tool: 'copilot-cli', commits: 506, passed: 0, unreported: 190, changed_after: 211, never_tested: 4, no_change: 6, not_recorded: 95,
  own_unseen: 170, top_session_commits: 48, edit_sessions: 59, untested_sessions: 13, test_results: 269, classified: 411, unseen: 215,
  checked: true, unseen_share: 215 / 411, own_unseen_share: 170 / 411, unchecked: 95,
})
const app = tool({
  tool: 'copilot-desktop', commits: 141, passed: 2, changed_after: 3, not_recorded: 136, top_session_commits: 116, edit_sessions: 23,
  untested_sessions: 22, classified: 5, unseen: 3, checked: false, unchecked: 141,
})
const claude = tool({
  tool: 'claude-code', commits: 10, passed: null, unreported: 4, failed: 2, changed_after: 2, never_tested: 1, no_change: 1,
  unknown_change: 0, own_unseen: 1, top_session_commits: 3, edit_sessions: 6, untested_sessions: 2, classified: 10, unseen: 3,
  checked: true, unseen_share: 0.3, own_unseen_share: 0.1,
})
const codex = tool({
  tool: 'codex-cli', commits: null, passed: null, unreported: null, failed: null, changed_after: null, never_tested: null,
  no_change: null, unknown_change: null, not_recorded: null, own_unseen: null, untested_sessions: null, commands_with_text: 0,
  sessions_no_text: 3, unchecked: null,
})
const base = {
  card: 'verified', view: 'insights.verified_commits', range: { since: 1_700_000_000, until: 1_700_086_400 },
  data_range: { first_ts: 1_700_000_100, last_ts: 1_700_080_000 }, computed_at: 1_700_086_000,
  query: { view: 'insights.verified_commits', kql: '// aictl view insights.verified_commits\ntool_invocations | take 1', kusto_url: 'https://c.kusto.windows.net/db' },
}
const summary = {
  commits: 506, classified: 411, unseen: 215, unseen_share: 215 / 411, own_unseen: 170, own_unseen_share: 170 / 411, changed_after: 211,
  never_tested: 4, failed: 0, passed: 0, unchecked: 95, edit_sessions: 59, untested_sessions: 13, remote_commits: 0, sessions_no_text: 0,
  checked_tools: ['copilot-cli'], not_reported: [], not_classified: [], one_session: [],
}
const only = { ...base, tools: [cli], summary, sessions: [] } as unknown as VerifiedBody
const fleet = {
  ...base, tools: [cli, app, claude, codex],
  summary: { ...summary, commits: 657, classified: 421, unseen: 218, unseen_share: 218 / 421, own_unseen: 171, own_unseen_share: 171 / 421,
    failed: 2, unchecked: 236, edit_sessions: 88, untested_sessions: 37, checked_tools: ['copilot-cli', 'claude-code'],
    not_reported: ['codex-cli'], not_classified: ['copilot-desktop'], one_session: ['copilot-desktop'], sessions_no_text: 3 },
  sessions: [{ session_id: 's-commit', node_id: 'n', tool: 'copilot-cli', commits: 48, unseen: 30, never_tested: 1, own_unseen: 20,
    by_subagent: 5, last_commit: 1_700_050_000 }],
} as unknown as VerifiedBody

function context(state: DetailState<unknown> | undefined, opened: string[] = []) {
  const ctx = {
    scope: () => 'local', tools: () => null, nodeId: () => null, paused: () => false, copy() {}, board: () => undefined, filters: () => ({ projects: [], repos: [] }),
    openAgent(id: string, tab = 'flow') {
      opened.push(`${id}:${tab}`)
      history.pushState(null, '', nextAddress(drawerPatch({ type: 'agent', id, tab })))
    },
    detail: (path: () => string | undefined) => Object.assign(() => path() ? state : undefined, { retry() {} }),
  } as unknown as PanelContext
  return ctx
}
const props = (ctx: PanelContext) => ({ ctx, boxes: createBoxes('test-verified'), since: base.range.since, until: base.range.until })

beforeEach(() => { installDom(); layoutHeaders(); history.replaceState(null, '', '/?screen=insights&range=all') })

describe('INS-11 · Verified before commit', () => {
  it('says under the title what is counted, and leads with the share of classified commits no test run saw', () => {
    expect(verifiedLine(only)).toBe('Agent commits of the period, each classed by the test runs its session recorded before it; ' +
      'sessions that changed source files, by whether a test ran in them.')
    expect(verifiedLine(only)).not.toMatch(/\d/)
    expect(verifiedHero(only)).toEqual({ value: '52%',
      label: 'of classified agent commits were made after source changes no test run saw (215 of 411, all tools)' })
    expect(verifiedNotes(only, label)).toEqual([])
  })

  it('notes a source with no command text and a tool whose commits come from one session, nothing else', () => {
    expect(verifiedNotes(fleet, label)).toEqual(['The sources of codex-cli keep no command text in this period, so their commits ' +
      'cannot be seen.', "116 of Copilot app's 141 commits come from one session."])
  })

  it('never reads a figure the source does not keep as zero', () => {
    const none = { ...base, tools: [codex], sessions: [], summary: { ...summary, commits: null, classified: null, unseen: null,
      unseen_share: null, own_unseen: null, own_unseen_share: null, changed_after: null, never_tested: null, failed: null, passed: null,
      unchecked: null, edit_sessions: null, untested_sessions: null, checked_tools: [], not_reported: ['codex-cli'] } } as unknown as VerifiedBody
    expect(verifiedNotes(none, label)).toEqual(['The sources of codex-cli keep no command text in this period, so their commits cannot be seen.'])
    expect(verifiedHero(none)).toBeUndefined()
    expect(shareText(codex)).toBe('commits not reported: command text not kept')
    expect(untestedText(codex)).toBe('sessions that never tested: not reported')
    expect(shareText(app)).toBe('not classified: edits not recorded')
    const unchecked = { ...base, tools: [app], sessions: [], summary: { ...summary, commits: 141, classified: 0, unseen: null,
      unseen_share: null, own_unseen: null, own_unseen_share: null, unchecked: 141, edit_sessions: 23, untested_sessions: 22,
      checked_tools: [], not_classified: ['copilot-desktop'], one_session: ['copilot-desktop'] } } as unknown as VerifiedBody
    expect(verifiedHero(unchecked)).toBeUndefined()
  })

  it('builds the hover of a commit segment and of a session part from the figures and the rule', () => {
    const changed = SEGMENTS.find(segment => segment.id === 'changed_after')!
    expect(segmentText(cli, 211)).toBe('211 · 42%')
    expect(segmentHover(cli, changed, label)).toBe('Copilot CLI · Changed after last test: 211 of 506 commits (42%); 51% of the 411 ' +
      'classified commits. Rule: a test run came before the commit, and a source file changed after it.')
    const unclassified = SEGMENTS.find(segment => segment.id === 'unclassified')!
    expect(segmentHover(cli, unclassified, label)).toContain('Not classified: 95 of 506 commits (19%) (edits not recorded 95, file unknown 0). Rule: ')
    expect(sessionSplit(cli)).toEqual({ tested: 46, untested: 13, total: 59 })
    expect(sessionSplit(codex)).toBeNull()
    expect(sessionHover(cli, 'untested', label)).toBe('Copilot CLI: 13 of 59 sessions that changed source files (22%) ran no ' +
      'recognised test in the period. A source change is an edit-tool write or an in-place shell edit of a file that is not ' +
      'documentation or data.')
    for (const text of [verifiedLine(fleet), verifiedHero(fleet)!.label, ...verifiedNotes(fleet, label)]) {
      expect(text).not.toMatch(/only|should|problem|risk|bad|good/i)
    }
  })

  it('draws a 100% bar per tool, with a pass segment only where the tool records one, and opens a session', () => {
    const opened: string[] = []
    const ctx = context({ data: fleet, status: 'ready', error: null }, opened)
    const { host, dispose } = mount(() => <VerifiedCommits {...props(ctx)} />)
    const box = host.querySelector('#insight-verified')!
    expect(box.querySelector('[data-hero] strong')!.textContent).toBe('52%')
    const row = box.querySelector('[data-tool="copilot-cli"]')!
    expect(row.textContent).toContain('copilot-cli · 506 commits')
    expect(row.querySelector('[data-share]')!.textContent).toBe('52% no test saw (own agent 41%) · 215 of 411 classified')
    const segments = [...row.querySelectorAll('[data-segment]')]
    expect(segments.map(segment => segment.getAttribute('data-segment'))).toEqual(
      ['unreported', 'changed_after', 'never_tested', 'no_change', 'unclassified'])
    expect(segments[1].querySelector('button')!.textContent).toBe('211 · 42%')
    expect(segments[1].querySelector('[role="tooltip"]')!.textContent).toBe(segmentHover(cli, SEGMENTS[3], tool => tool))
    expect(segments[1].getAttribute('style')).toContain('inline-size: 41.70%')
    // A narrow segment keeps its value for screen readers and on hover; no second list of values under the bar.
    expect(segments[2].querySelector('button')!.textContent).toBe('4 · 1%')
    expect(row.querySelector('[data-values]')).toBeNull()
    // The sessions that changed source files have their own bar per tool.
    const sessionsRow = box.querySelector('[data-sessions-tool="copilot-cli"]')!
    expect(sessionsRow.textContent).toContain('59 sessions')
    expect(sessionsRow.querySelector('[data-part="tested"] button')!.textContent).toBe('46 · 78%')
    expect(sessionsRow.querySelector('[data-part="untested"] button')!.textContent).toBe('13 · 22%')
    expect(sessionsRow.querySelector('[data-part="untested"] [role="tooltip"]')!.textContent).toBe(sessionHover(cli, 'untested', tool => tool))
    expect(box.querySelector('[data-sessions-tool="codex-cli"] [data-untested]')!.textContent).toBe('sessions that never tested: not reported')
    const claudeRow = box.querySelector('[data-tool="claude-code"]')!
    expect(claudeRow.querySelector('[data-pass]')!.textContent).toBe('pass not recorded by this tool')
    expect(claudeRow.querySelector('[data-segment="passed"]')).toBeNull()
    expect(box.querySelector('[data-tool="copilot-desktop"] [data-segment="passed"]')).not.toBeNull()
    expect(box.querySelector('[data-tool="copilot-desktop"] [data-share]')!.textContent).toBe('not classified: edits not recorded')
    const text = box.querySelector('[data-tool="codex-cli"]')!
    expect(text.querySelector('[data-missing]')!.textContent).toBe('commits not reported: command text not kept')
    expect(text.querySelector('[role="group"]')).toBeNull()
    expect([...box.querySelectorAll('[data-verified-note]')].map(note => note.textContent)).toEqual(verifiedNotes(fleet, tool => tool))
    const sessions = host.querySelector<HTMLDetailsElement>('[data-sessions]')!
    sessions.open = true
    flush()
    host.querySelector<HTMLButtonElement>('button[aria-label="Open session s-commit"]')!.click()
    flush()
    expect(opened).toEqual(['s-commit:flow'])
    dispose()
  })

  it('draws the session bar of a tool with no commit beside a tool with commits, and names the tool with none', () => {
    const idle = tool({ tool: 'copilot-cli', commits: 0, edit_sessions: 2, untested_sessions: 2 })
    const pooled = { ...claude, untested_sessions: 0, edit_sessions: 5 }
    const body = { ...base, tools: [pooled, idle], sessions: [], summary: { ...summary, commits: 10, classified: 10, unseen: 3,
      unseen_share: 0.3, own_unseen: null, own_unseen_share: null, no_change: 1, failed: 0, unchecked: 0, edit_sessions: 7,
      untested_sessions: 2, checked_tools: ['claude-code'] } } as unknown as VerifiedBody
    const { host, dispose } = mount(() => <VerifiedCommits {...props(context({ data: body, status: 'ready', error: null }))} />)
    expect([...host.querySelectorAll('[data-sessions-tool]')].map(row => row.getAttribute('data-sessions-tool'))).toEqual(['claude-code', 'copilot-cli'])
    expect(host.querySelector('[data-sessions-tool="copilot-cli"] [data-part="untested"] button')!.textContent).toBe('2 · 100%')
    expect(host.querySelector('[data-tool="copilot-cli"]')).toBeNull()
    expect(host.querySelector('[data-idle]')!.textContent).toBe('No commit in this period by copilot-cli.')
    dispose()
  })

  it('gives no lead figure when no checked commit followed a source change', () => {
    const cli4 = tool({ tool: 'copilot-cli', commits: 4, passed: null, failed: null, no_change: 4, edit_sessions: 3, untested_sessions: 3,
      classified: 4, unseen: 0, checked: true, unseen_share: 0, own_unseen_share: 0 })
    const body = { ...base, tools: [cli4], sessions: [], summary: { ...summary, commits: 4, classified: 4, unseen: 0, unseen_share: 0,
      own_unseen: 0, own_unseen_share: 0, no_change: 4, failed: null, passed: null, unchecked: 0, edit_sessions: 3,
      untested_sessions: 3, checked_tools: ['copilot-cli'] } } as unknown as VerifiedBody
    expect(verifiedHero(body)).toBeUndefined()
    const most = { ...body, summary: { ...body.summary, classified: 10, unseen: 2, unseen_share: 0.2, own_unseen_share: null,
      no_change: 6 } } as unknown as VerifiedBody
    expect(verifiedHero(most)!.value).toBe('20%')
  })

  it('says a Copilot pass is missing for want of a recorded result, not because the tool never records one', () => {
    const quietCli = tool({ tool: 'copilot-cli', commits: 12, passed: null, failed: null, no_change: 12, test_results: 0, classified: 12,
      unseen: 0, checked: true, unseen_share: 0 })
    expect(passMissingText(quietCli)).toBe('no test run with a recorded result in this period')
    expect(passMissingText(claude)).toBe('pass not recorded by this tool')
    const body = { ...base, tools: [quietCli, claude], sessions: [], summary: { ...summary, commits: 14 } } as unknown as VerifiedBody
    const { host, dispose } = mount(() => <VerifiedCommits {...props(context({ data: body, status: 'ready', error: null }))} />)
    expect(host.querySelector('[data-tool="copilot-cli"] [data-pass]')!.textContent).toBe('no test run with a recorded result in this period')
    expect(host.querySelector('[data-tool="claude-code"] [data-pass]')!.textContent).toBe('pass not recorded by this tool')
    dispose()
  })

  it('draws only a recorded pass in the success colour', () => {
    // The success tone is the one tone that draws --color-success; only the recorded pass takes it.
    expect(toneFill('committed')).toContain('--color-success')
    expect(SEGMENTS.filter(segment => toneFill(segment.tone).includes('--color-success')).map(segment => segment.id)).toEqual(['passed'])
    const css = readFileSync(join(__dirname, '../../src/panels/insights/VerifiedCommits.module.css'), 'utf8')
    expect(css).not.toContain('--color-success')
  })

  it('keeps its own loading and error state', () => {
    const failing = mount(() => <VerifiedCommits {...props(context({ data: undefined, status: 'error',
      error: new Error('Kusto view insights.verified_commits failed') }))} />)
    expect(failing.host.textContent).toContain('Could not load Verified before commit: The request failed.')
    failing.dispose()
  })
})
