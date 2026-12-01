import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import type { Answers } from '../src/offline/bundle'
import { callFigures, derive, failedCall, failureKey, quantile, SESSION_NOTE } from '../src/offline/derive'
import { estimate, LAYERS, layerSize, notIncluded, PAGE_BYTES, tabIncluded } from '../src/offline/layers'
import { offlineFetch } from '../src/offline/shim'

/**
 * A copy reads no drawer at save time: each drawer is made from the session's saved rows. The figures are checked
 * against the same figures computed from the fixture rows directly.
 */

type Event = Record<string, unknown> & { type: string; ts: number }
const T0 = 1_700_000_000

// 3 turns; Bash calls of two programs, Read calls of two files, Edit calls of one file, a Skill call, failures.
const events: Event[] = []
for (let turn = 0; turn < 3; turn++) {
  const at = T0 + turn * 100
  events.push({ type: 'user_message', ts: at, turn_index: turn, message: `prompt ${turn}`, agent_id: '' })
  events.push({ type: 'api_call', ts: at + 1, turn_index: turn, agent_id: '', tokens: { input: 100 + turn, output: 10, cache_read: 5, cache_creation: 1 }, cost_usd: 0.5,
    duration_ms: 800 + turn })
  // A subagent's model call: prompts.detail counts it in the prompt's calls and its subagent calls.
  events.push({ type: 'api_call', ts: at + 1.5, turn_index: turn, agent_id: `sub-${turn}`, tokens: { input: 1, output: 1 }, duration_ms: 0 })
  for (let n = 0; n < 6; n++) {
    const program = n % 2 ? 'git' : 'pytest'
    events.push({ type: 'tool_use', ts: at + 2 + n, turn_index: turn, agent_id: '', to: 'Bash', params: JSON.stringify({ command: `${program} -x` }),
      target: `${program} -x`, duration_ms: 100 * (n + 1), success: n !== 3 })
  }
  events.push({ type: 'tool_use', ts: at + 10, turn_index: turn, agent_id: '', to: 'Read', params: JSON.stringify({ file_path: `/w/${turn % 2}.py` }),
    target: `/w/${turn % 2}.py`, duration_ms: 5, success: true })
  events.push({ type: 'tool_use', ts: at + 11, turn_index: turn, agent_id: '', to: 'Edit', params: JSON.stringify({ file_path: '/w/a.py' }),
    target: '/w/a.py', duration_ms: 7, success: true })
  events.push({ type: 'tool_use', ts: at + 12, turn_index: turn, agent_id: '', to: 'Skill', params: JSON.stringify({ skill: 'deploy' }),
    duration_ms: 1, success: true })
  events.push({ type: 'api_response', ts: at + 20, turn_index: turn, agent_id: '' })
}
const skillEvents: Event[] = [{ type: 'skill_event', ts: T0 + 50, name: 'deploy', phase: 'invoked', agent_id: '' },
  { type: 'skill_event', ts: T0 + 150, name: 'review', phase: 'invoked', agent_id: '' }]
const failures = [{ ts: T0 + 5, key: 'bash-exit', detail: 'exit 1' }, { ts: T0 + 105, key: 'bash-exit', detail: 'exit 2' },
  { ts: T0 + 205, key: 'other', detail: 'boom' }]

const ok = (body: unknown) => ({ status: 200, type: 'application/json', body: JSON.stringify(body) })
const flowHead = '/api/board/agent/flow?id=sess-1&limit=500'
const answers: Answers = {
  [flowHead]: ok({ session_id: 'sess-1', title: 'A session', project: 'p', tool: 'claude-code', turns: events,
    summary: { offset: 0, first_offset: 0, flow_epoch: 'e' } }),
  '/api/board/agent/flow?category=skills&id=sess-1&limit=10000': ok({ turns: skillEvents }),
  '/api/board/agent?id=sess-1&part=errors': ok({ errors: failures.slice(0, 2), pages: { errors: 'c1' } }),
  '/api/board/agent?after=c1&id=sess-1&limit=10000&list=errors': ok({ rows: failures.slice(2), next: null }),
}
const range = 'since=1&until=2&buckets=48'
const read = async (url: string) => (await offlineFetch(answers)(url)).json()
const tools = (name: string) => events.filter(event => event.type === 'tool_use' && event.to === name)

describe('OFFLINE · drawers made from the session\'s rows', () => {
  it('answers a tool drawer with the session\'s calls and figures', async () => {
    const data = await read(`/api/board/tool?name=Bash&${range}`)
    const bash = tools('Bash')
    expect(data.total).toBe(bash.length)
    expect(data.calls).toHaveLength(bash.length)
    expect(data.calls.filter((call: { failed: boolean }) => call.failed)).toHaveLength(bash.filter(event => event.success === false).length)
    expect(data.offline_note).toBe(SESSION_NOTE)
    const git = bash.filter(event => String(event.target).startsWith('git'))
    const row = data.details.find((detail: { detail: string }) => detail.detail === 'git')
    const times = git.map(event => Number(event.duration_ms)).sort((a, b) => a - b)
    expect(row).toMatchObject({ calls: git.length, failed: git.filter(event => event.success === false).length,
      total_ms: times.reduce((a, b) => a + b, 0), p50_ms: quantile(times, 0.5), p95_ms: quantile(times, 0.95), max_ms: times.at(-1) })
  })

  it('answers a tool-group drawer with that group\'s calls only', async () => {
    const all = await read(`/api/board/tool?name=Bash&${range}`)
    const kind = all.details.find((detail: { detail: string }) => detail.detail === 'pytest').kind
    const data = await read(`/api/board/tool?name=Bash&${range}&kind=${kind}&detail=pytest`)
    const pytest = tools('Bash').filter(event => String(event.target).startsWith('pytest'))
    expect(data.total).toBe(pytest.length)
    expect(data.calls.every((call: { detail: string }) => call.detail === 'pytest')).toBe(true)
  })

  it('answers a skill drawer with its skill events and the Skill calls that started it', async () => {
    const data = await read(`/api/board/skill?name=deploy&${range}`)
    const uses = skillEvents.filter(event => event.name === 'deploy').length + tools('Skill').length
    expect(data.uses).toBe(uses)
    expect(data.total_uses).toBe(uses)
    expect(data.last_ts).toBe(Math.max(...tools('Skill').map(event => event.ts), T0 + 50))
    // The store's figures are not invented: null, and named as not in this copy.
    expect(data.file_reads).toBeNull()
    expect(data.locations).toBeNull()
    expect(data.offline_missing).toEqual(['file_reads', 'reads', 'locations'])
  })

  it('answers a file drawer with the session\'s edits of the file', async () => {
    const data = await read(`/api/board/file?path=${encodeURIComponent('/w/a.py')}&${range}`)
    expect(data.edits).toHaveLength(tools('Edit').length)
    expect(data.diff).toBeNull()
    expect(data.edits[0]).toMatchObject({ lines_added: null, lines_removed: null })
    expect(data.offline_missing).toEqual(['diff', 'lines_added', 'lines_removed'])
    // A file the session only read has no edit.
    expect((await read(`/api/board/file?path=${encodeURIComponent('/w/0.py')}&${range}`)).edits).toEqual([])
  })

  it('answers a failure drawer from the failure list, every page of it', async () => {
    const data = await read(`/api/board/error?key=bash-exit&${range}`)
    expect(data.total).toBe(failures.filter(row => row.key === 'bash-exit').length)
    expect((await read(`/api/board/error?key=other&${range}`)).total).toBe(1)
  })

  it('answers a prompt drawer as prompts.detail counts it', async () => {
    const data = await read(`/api/board/prompt?ts=${T0 + 100}&session_id=sess-1`)
    const turn = events.filter(event => event.turn_index === 1)
    expect(data.text).toBe('prompt 1')
    // Every model call up to the next prompt, the subagent's too; its subagent calls apart.
    expect(data.calls).toBe(2)
    expect(data.subagent_calls).toBe(1)
    expect(data.input).toBe(101 + 1)
    expect(data.tool_calls).toBe(turn.filter(event => event.type === 'tool_use').length)
    // The summed duration of the timed calls (a call of 0 ms is not timed), not the clock from prompt to reply.
    expect(data.reply_ms).toBe(801)
    expect(data.cost_usd).toBe(0.5)
  })

  it('answers a failure drawer from the flow\'s own failed calls without the Failures layer', async () => {
    const flowOnly: Answers = { [flowHead]: answers[flowHead] }
    const failed = events.filter(event => event.type === 'tool_use' && event.success === false)
    const key = failureKey(failed[0] as never)!
    expect(key).toBe('tool:Bash:')
    const answer = await offlineFetch(flowOnly)(`/api/board/error?key=${encodeURIComponent(key)}&${range}`)
    expect(answer.status).toBe(200)
    expect((await answer.json()).total).toBe(failed.length)
  })

  it('names the layer a drawer needs when the copy holds nothing it is made from', async () => {
    const answer = await offlineFetch({})(`/api/board/error?key=bash-exit&${range}`)
    expect(answer.status).toBe(404)
    expect((await answer.json()).error).toContain('"Failures and loops"')
    const thinking = await offlineFetch({}, ['flow'])(`/api/board/thinking?ts=${T0 + 1}&agent=`)
    expect(thinking.status).toBe(404)
    expect((await thinking.json()).error).toContain('"Thinking text"')
    const source = await offlineFetch({}, ['flow'])('/api/session-evidence?session_id=sess-1&step_key=k')
    expect((await source.json()).error).toContain('"Source evidence"')
    const diff = await offlineFetch({}, ['flow'])('/api/board/memory/diff?first=a&second=b')
    expect((await diff.json()).error).toContain('"Memory and rewind points"')
    // With the layer, a content read not saved was past the cap.
    expect((await (await offlineFetch({}, ['flow', 'memory'])('/api/board/memory/diff?first=a&second=b')).json()).error).toMatch(/at most \d+/)
  })

  it('reads a failed call\'s flags as booleans or as strings, as select_events does', () => {
    expect(failedCall({ type: 'tool_use', ts: 1, success: 'false' } as never)).toBe(true)
    expect(failedCall({ type: 'tool_use', ts: 1, is_error: 'true' } as never)).toBe(true)
    expect(failedCall({ type: 'tool_use', ts: 1, success: 'true', is_error: 'false' } as never)).toBe(false)
  })

  it('counts the source steps from the bulk rows', async () => {
    const rows = [{ kind: 'tool_call', tool_call_id: 'c1' }, { kind: 'tool_call', tool_call_id: 'c1' }, { kind: 'prompt' }]
    const counted = await (await offlineFetch({ '/api/board/agent/offline?id=s&part=evidence': ok({ rows }) })(
      '/api/session-evidence?session_id=s&counts=1')).json()
    expect(counted.total).toBe(3)
    expect(counted.kinds).toEqual([{ kind: 'tool_call', steps: 2, calls: 1 }, { kind: 'prompt', steps: 1 }])
  })

  it('answers an MCP server drawer and a memory file\'s versions from the session\'s rows', async () => {
    const mcp: Answers = {
      [flowHead]: ok({ session_id: 'sess-1', title: 'A session', summary: { offset: 0, first_offset: 0, flow_epoch: 'e' }, turns: [
        { type: 'tool_use', ts: T0, agent_id: '', to: 'mcp__github__get_issue', duration_ms: 30, success: true },
        { type: 'tool_use', ts: T0 + 1, agent_id: '', to: 'mcp__github__get_issue', duration_ms: 50, success: 'false', result_summary: 'Not found 4' },
        { type: 'tool_use', ts: T0 + 2, agent_id: '', to: 'Bash', duration_ms: 5 }] }),
      '/api/board/agent?id=sess-1&part=memory': ok({ memory_changes: [
        { ts: T0 + 3, path: '/w/AGENTS.md', mechanism: 'instructions', operation: 'edit', agent_id: '', actor: 'agent',
          before_hash: 'h1', after_hash: 'h2', before_source: 'stored', after_source: 'stored', lines_added: 2, lines_removed: 1 }] }),
    }
    const server = await (await offlineFetch(mcp)('/api/board/mcp/server?id=github')).json()
    expect(server.group).toMatchObject({ calls: 2, failures: 1, sessions: 1 })
    expect(server.errors).toEqual([expect.objectContaining({ key: 'tool:mcp__github__get_issue:Not found #', count: 1 })])
    const failure = await (await offlineFetch(mcp)(`/api/board/error?key=${encodeURIComponent(server.errors[0].key)}`)).json()
    expect(failure.total).toBe(1)
    const versions = await (await offlineFetch(mcp)('/api/board/memory/versions?path=%2Fw%2FAGENTS.md')).json()
    expect(versions.versions).toEqual([expect.objectContaining({ content_hash: 'h2', lines_added: 2 })])
  })

  it('computes the figures of a group of calls', () => {
    expect(callFigures([])).toEqual({ calls: 0, failed: 0, total_ms: null, p50_ms: null, p95_ms: null, max_ms: null })
    expect(derive('/api/board/tool?name=Bash', {})).toBeUndefined()
  })
})

describe('OFFLINE · the layers of a copy', () => {
  const counts = { tools: 13000, turns: 160, errors: 635, changes: 40, prompts: 160, replies: 2000 }

  it('estimates each layer from the counts the window has, Flow always in', () => {
    expect(estimate([], counts)).toBe(PAGE_BYTES + LAYERS[0].bytes(counts))
    const tools = LAYERS.find(layer => layer.id === 'tools')!
    expect(estimate(['tools'], counts) - estimate([], counts)).toBe(tools.bytes(counts))
    expect(tools.bytes(counts)).toBeGreaterThan(tools.bytes({ tools: 10 }))
    // No layer shows "about 0 B": one that adds no reads says why.
    for (const layer of LAYERS) expect(layerSize(layer, counts, bytes => `${bytes} B`)).not.toBe('about 0 B')
    expect(layerSize(LAYERS.find(layer => layer.id === 'memory')!, counts, String)).toMatch(/at most 300 reads/)
  })

  it('says a tab not in the copy is not included, naming its layer', () => {
    expect(tabIncluded('flow', ['flow'])).toBe(true)
    expect(tabIncluded('tools', ['flow'])).toBe(false)
    expect(tabIncluded('events', ['flow', 'tools'])).toBe(false)
    // A copy saved before layers holds what it holds.
    expect(tabIncluded('tools', undefined)).toBe(true)
    expect(notIncluded('tools')).toContain('"Tool calls"')
  })

  it('shows the not-included state in the session window of a copy', () => {
    const view = readFileSync(new URL('../src/drawer/DrawerView.tsx', import.meta.url), 'utf8')
    expect(view).toMatch(/!tabIncluded\(id, offlineCopy\(\)\?\.layers\) \? <p [^>]*data-not-included>\{notIncluded\(id\)\}<\/p>/)
  })
})
