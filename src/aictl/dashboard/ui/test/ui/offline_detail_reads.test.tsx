// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest'
import type { DetailMemoryDiff } from '../../src/data/contract.gen'
import { MemoryDiff, absentSide, memoryDiffPath } from '../../src/drawer/MemoryViews'
import { File, skillPath, toolPath } from '../../src/drawer/OtherDetail'
import { fileDetail } from '../../src/drawer/shared'
import type { Answers } from '../../src/offline/bundle'
import { derive } from '../../src/offline/derive'
import { detailReads } from '../../src/offline/detailReads'
import { wholeReads } from '../../src/offline/exporter'
import { answerKey } from '../../src/offline/urlKey'
import type { Detail } from '../../src/panels/types'
import { harness } from './drawer_harness'
import { installDom, layoutHeaders, mount } from './dom'

beforeEach(() => { installDom(); layoutHeaders() })

const json = (value: unknown) => ({ status: 200, type: 'application/json', body: JSON.stringify(value) })
const keys = (urls: readonly string[]) => new Set(urls.map(answerKey))
const FLOW = '/api/board/agent/flow?id=sess-1&limit=10000&load=all'
const event = (ts: number, type: string, extra: Record<string, unknown> = {}) =>
  ({ ts, type, agent_id: '', step_key: `k-${ts}`, ...extra })
const events = [
  event(10, 'user_message', { message: 'start' }),
  event(11, 'api_call', { model: 'm' }),
  event(12, 'tool_use', { to: 'Bash', params: JSON.stringify({ command: 'git status' }) }),
  event(13, 'tool_use', { to: 'Skill', params: JSON.stringify({ skill: 'review' }) }),
  event(14, 'skill_event', { name: 'deploy', phase: 'start' }),
  event(20, 'api_call', { model: 'm' }),
]
const flowAnswer = { session_id: 'sess-1', capture_mode: 'full', turns: events, summary: { offset: 0, matched_events: events.length } }
const change = { ts: 15, path: '/work/AGENTS.md', before_hash: 'h1', after_hash: 'h2', before_source: 'stored', after_source: 'stored' }
// A change whose contents were not recorded: its diff is still read, and says why neither side is there.
const unrecorded = { ts: 17, path: '/work/CLAUDE.md', before_hash: '', after_hash: '', before_source: null, after_source: null }

describe('OFFLINE · the reads a step opens', () => {
  it('names the very paths the drawers and diffs of a session read', () => {
    const { shell } = harness({})
    const ctx = shell.ctx
    const answers: Answers = {
      [answerKey(FLOW)]: json(flowAnswer),
      [answerKey('/api/board/agent?id=sess-1&part=memory')]: json({ memory_changes: [change, unrecorded] }),
      [answerKey('/api/board/agent?id=sess-1&part=context')]: json({ checkpoints: [{ ts: 16, kind: 'rewind_point', message_id: 'msg-1' }] }),
    }
    const reads = keys(detailReads({ ctx, entry: 'sess-1', session: 'sess-1' }, answers))
    // A tool call opens its tool, its program's calls and its skill; a skill step opens its skill.
    for (const url of [toolPath(ctx, 'Bash'), toolPath(ctx, 'Bash', { kind: 'program', detail: 'git' }), toolPath(ctx, 'Skill'),
      toolPath(ctx, 'Skill', { kind: 'skill', detail: 'review' }), skillPath(ctx, 'review'), skillPath(ctx, 'deploy')])
      expect(reads).toContain(answerKey(url))
    // A memory change: what its file drawer and its diff ask, mounted as the session window mounts them.
    const drawer = harness({ '/api/board/file': () => ({ path: change.path, edits: [], diff: null, diff_as_of: null }),
      '/api/board/memory/versions': () => ({ path: change.path, mechanism: null, versions: [] }),
      '/api/board/memory/diff': () => ({ first: { state: 'not_recorded' }, second: { state: 'not_recorded' }, diff: null }) })
    const file = mount(() => <File shell={drawer.shell} entry={fileDetail(drawer.shell.ctx, change.path, 'sess-1') as Detail} />)
    const diff = mount(() => <MemoryDiff ctx={drawer.shell.ctx} label="Diff" first={change.before_hash} second={change.after_hash}
      absent={absentSide(change)} />)
    expect(drawer.asked.length).toBe(3)
    for (const url of drawer.asked) expect(reads).toContain(answerKey(url))
    file.dispose(); diff.dispose()
    expect(reads).toContain(answerKey(memoryDiffPath(ctx, unrecorded.before_hash, unrecorded.after_hash)))
    // A rewind point's files, and then the stored content of each of them.
    expect(reads).toContain(answerKey('/api/board/agent/checkpoint/files?id=sess-1&message_id=msg-1'))
    // The Flow context pane: what the session loaded and its MCP servers.
    expect(reads).toContain(answerKey('/api/board/agent?id=sess-1&part=loaded'))
    expect(reads).toContain(answerKey('/api/session-mcp-usage?session_id=sess-1'))
  })

  it("names the diff of each two adjacent versions of a file, as the version picker asks it", () => {
    const { shell } = harness({})
    const ctx = shell.ctx
    const version = (ts: number, hash: string) => ({ ts, origin: 'session', session_id: 'sess-1', title: '', agent_id: '',
      actor: 'agent', operation: 'edit', size_bytes: 10, content_hash: hash, lines_added: 1, lines_removed: 0, state: '', after_source: 'stored' })
    const versionsUrl = '/api/board/memory/versions?path=%2Fwork%2FAGENTS.md'
    const answers: Answers = {
      [answerKey(versionsUrl)]: json({ path: change.path, mechanism: 'instructions', versions: [version(30, 'v3'), version(20, 'v2'), version(10, 'v1')] }),
    }
    const reads = keys(detailReads({ ctx, entry: 'sess-1', session: 'sess-1' }, answers))
    // The picker shows two chosen versions in list order: the first chosen row's content is the first side.
    const drawer = harness({ '/api/board/memory/diff': () => ({ first: { hash: 'v3', state: 'kept', bytes: 1, text: 'b' }, second: { hash: 'v2', state: 'kept', bytes: 1, text: 'a' }, diff: [], truncated: false }) satisfies DetailMemoryDiff })
    const diff = mount(() => <MemoryDiff ctx={drawer.shell.ctx} label="Diff of the selected versions" first="v3" second="v2" />)
    expect(drawer.asked.length).toBe(1)
    expect(reads).toContain(answerKey(drawer.asked[0]))
    diff.dispose()
    expect(reads).toContain(answerKey(memoryDiffPath(ctx, 'v2', 'v1')))
    // Only adjacent pairs: the first and last version are two steps apart.
    expect(reads).not.toContain(answerKey(memoryDiffPath(ctx, 'v3', 'v1')))
  })

  it('reads the whole session beside the tabs: thinking, evidence and the skill evidence in one read each', () => {
    const { shell } = harness({})
    expect(wholeReads({ ctx: shell.ctx, session: 'sess-1' })).toEqual([
      '/api/board/nodes?view=nodes&scope=fleet',
      '/api/board/agent/offline?id=sess-1&part=thinking',
      '/api/board/agent/offline?id=sess-1&part=evidence',
      '/api/board/agent/flow?id=sess-1&category=skills&limit=10000',
    ])
  })
})

describe('OFFLINE · answers made from the whole session', () => {
  const answers: Answers = {
    [answerKey('/api/board/agent/offline?id=sess-1&part=thinking')]: json({ blocks: [
      { thinking_key: 't-2', ts: 11.5, agent_id: '', block_index: 1, text: 'second', call_ts: 11, call_agent: '' },
      { thinking_key: 't-1', ts: 11.4, agent_id: '', block_index: 0, text: 'first', call_ts: 11, call_agent: '' },
      { thinking_key: 't-s', ts: 11.4, agent_id: 'sub', block_index: 0, text: 'sub', call_ts: 11, call_agent: 'sub' },
    ] }),
    [answerKey('/api/board/agent/offline?id=sess-1&part=evidence')]: json({ rows: [
      { step_key: 'k-12', kind: 'command', text: 'git status', text_preview: 'git status' },
      { step_key: 'k-13', kind: 'message', text: 'review it', text_preview: 'review it' },
    ] }),
    [answerKey(FLOW)]: json(flowAnswer),
  }
  const body = (url: string) => JSON.parse(derive(answerKey(url), answers)!.body)

  it('gives a call its own blocks in block order, and one block by its key', () => {
    const call = body('/api/board/thinking?session_id=sess-1&ts=11')
    expect(call.blocks.map((block: { thinking_key: string }) => block.thinking_key)).toEqual(['t-1', 't-2'])
    expect(call.blocks[0]).not.toHaveProperty('call_ts')
    expect(body('/api/board/thinking?session_id=sess-1&ts=11&agent=sub').blocks.map((block: { text: string }) => block.text)).toEqual(['sub'])
    expect(body('/api/board/thinking?session_id=sess-1&ts=30').blocks).toEqual([])
    expect(body('/api/board/thinking?session_id=sess-1&key=t-2').blocks[0].text).toBe('second')
  })

  it('gives a step its evidence with its text, and a list without text', () => {
    expect(body('/api/session-evidence?session_id=sess-1&step_key=k-12&offset=0&limit=100').rows).toEqual([
      { step_key: 'k-12', kind: 'command', text: 'git status', text_preview: 'git status' }])
    const list = body('/api/session-evidence?session_id=sess-1&kind=message&offset=0&limit=100')
    expect(list.rows).toEqual([{ step_key: 'k-13', kind: 'message', text_preview: 'review it' }])
    expect(list.has_more).toBe(false)
  })

  it('answers Flow with a filter and a window from the whole flow', () => {
    const tools = body('/api/board/agent/flow?id=sess-1&category=tools&limit=500')
    expect(tools.turns.map((turn: { ts: number }) => turn.ts)).toEqual([12, 13])
    expect(tools.summary).toMatchObject({ offset: 0, matched_events: 2, complete: true })
    const window = body('/api/board/agent/flow?id=sess-1&since=11&until=14&limit=500')
    expect(window.turns.map((turn: { ts: number }) => turn.ts)).toEqual([11, 12, 13])
  })
})
