import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import type { Answers } from '../src/offline/bundle'
import { callFigures, derive, quantile, SESSION_NOTE } from '../src/offline/derive'
import { estimate, LAYERS, notIncluded, PAGE_BYTES, tabIncluded } from '../src/offline/layers'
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
  events.push({ type: 'api_call', ts: at + 1, turn_index: turn, agent_id: '', tokens: { input: 100 + turn, output: 10, cache_read: 5, cache_creation: 1 }, cost_usd: 0.5 })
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
  })

  it('answers a file drawer with the session\'s edits of the file', async () => {
    const data = await read(`/api/board/file?path=${encodeURIComponent('/w/a.py')}&${range}`)
    expect(data.edits).toHaveLength(tools('Edit').length)
    expect(data.diff).toBeNull()
    // A file the session only read has no edit.
    expect((await read(`/api/board/file?path=${encodeURIComponent('/w/0.py')}&${range}`)).edits).toEqual([])
  })

  it('answers a failure drawer from the failure list, every page of it', async () => {
    const data = await read(`/api/board/error?key=bash-exit&${range}`)
    expect(data.total).toBe(failures.filter(row => row.key === 'bash-exit').length)
    expect((await read(`/api/board/error?key=other&${range}`)).total).toBe(1)
  })

  it('answers a prompt drawer with its turn\'s model calls and tool calls', async () => {
    const data = await read(`/api/board/prompt?ts=${T0 + 100}&session_id=sess-1`)
    const turn = events.filter(event => event.turn_index === 1)
    expect(data.text).toBe('prompt 1')
    expect(data.calls).toBe(turn.filter(event => event.type === 'api_call').length)
    expect(data.input).toBe(101)
    expect(data.tool_calls).toBe(turn.filter(event => event.type === 'tool_use').length)
    expect(data.reply_ms).toBe(20000)
  })

  it('names the layer a drawer needs when the copy was saved without it', async () => {
    const without: Answers = { [flowHead]: answers[flowHead] }
    const answer = await offlineFetch(without)(`/api/board/error?key=bash-exit&${range}`)
    expect(answer.status).toBe(404)
    expect((await answer.json()).error).toContain('"Failures and loops"')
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
