// @vitest-environment jsdom
import { flush } from 'solid-js'
import { beforeEach, describe, expect, it } from 'vitest'
import type { DetailThinkingSearch } from '../../src/data/contract.gen'
import { setNodes } from '../../src/data/nodeNames'
import type { PanelContext } from '../../src/panels/types'
import Thinking from '../../src/shell/Thinking'
import { bodyRows, installDom, layoutHeaders, mount } from './dom'

const SESSION = JSON.stringify(['win-box', 'e18ba2be-2c4a-4a8a-9a16-90df716ac2d7'])
const body: DetailThinkingSearch = {
  range: { since: 0, until: 1_800_000_000 },
  search: { q: 'parser', terms: ['parser'], phrases: [], sort: 'ts', ascending: false, offset: 0, limit: 50 },
  text_kept: true, total: 2, chars: 300, first_ts: 1_799_900_000, last_ts: 1_799_990_000,
  by_tool: [{ name: 'claude-code', blocks: 2, chars: 300 }],
  by_model: [{ name: 'claude-opus-5-5', blocks: 2, chars: 300 }],
  by_day: [{ day: 1_799_884_800, blocks: 1, chars: 100 }, { day: 1_799_971_200, blocks: 1, chars: 200 }],
  blocks: [{
    thinking_key: 'k1', request_key: 'r1', ts: 1_799_990_000, agent_id: '', model: 'claude-opus-5-5', turn_index: 1,
    block_index: 0, chars: 200, tool: 'claude-code', session_id: SESSION, call_ts: 1_799_990_000.5, snippet_at: 0,
    snippet: 'check the parser before the release', node_id: 'win-box', position: 1, title: '',
  }],
} as DetailThinkingSearch

function context() {
  const navigations: unknown[] = [], opened: unknown[] = []
  const ctx = {
    scope: () => 'fleet', nodeId: () => null, startedAt: 1_800_000_000, tools: () => null,
    filters: () => ({ projects: [], repos: [], model: 'all' }),
    board: (field: string) => field === 'tool_labels' ? { 'claude-code': 'Claude Code' } : undefined,
    navigate: (patch: unknown) => navigations.push(patch),
    openAgent: (...args: unknown[]) => opened.push(args),
    detail: (path: () => string | undefined) => Object.assign(() => {
      const p = path()
      return p?.startsWith('/api/board/thinking/search') ? { data: body, status: 'ready', error: null } : undefined
    }, { retry() {} }),
  } as unknown as PanelContext
  return { ctx, navigations, opened }
}

beforeEach(() => { installDom(); layoutHeaders(); setNodes('mac', ['mac', 'win-box']) })

// The Search screen drew raw tool ids, the raw JSON id pair on a session's hover, plain names that led nowhere, and
// split rows that only showed shares.
describe('Search screen in All nodes scope', () => {
  it('names tools as the board does, sessions by their short id and node, and opens what each name names', () => {
    const { ctx, navigations, opened } = context()
    const { host, dispose } = mount(() => <Thinking ctx={ctx} search="?scope=fleet&screen=thinking" />)
    flush()
    const [row] = bodyRows(host)
    const cell = (col: string) => row.querySelector<HTMLElement>(`td[data-col="${col}"]`)!
    expect(cell('tool').textContent).toBe('Claude Code')
    expect(cell('title').textContent).toBe('e18ba2be')
    expect(cell('title').title).toContain('Node: [1] win-box')
    expect(cell('title').title).toContain('Session id: e18ba2be-2c4a-4a8a-9a16-90df716ac2d7')
    expect(cell('title').title).not.toContain('["win-box"')
    // The match is marked in the snippet.
    expect([...cell('snippet').querySelectorAll('mark')].map(mark => mark.textContent)).toEqual(['parser'])
    for (const col of ['node_id', 'tool', 'model', 'title']) cell(col).querySelector('button')!.click()
    expect(navigations).toEqual([
      expect.objectContaining({ scope: 'node', node_id: 'win-box' }),
      expect.objectContaining({ tools: 'claude-code', screen: null }),
      expect.objectContaining({ model: 'claude-opus-5-5', screen: null }),
    ])
    expect(opened).toEqual([[SESSION]])
    // The split rows filter the search itself.
    const split = [...host.querySelectorAll<HTMLButtonElement>('button[aria-pressed]')]
    expect(split.map(button => button.textContent)).toEqual(['Claude Code', 'claude-opus-5-5'])
    split[0].click(); split[1].click()
    expect(navigations.slice(3)).toEqual([{ tools: 'claude-code' }, { model: 'claude-opus-5-5' }])
    dispose()
    setNodes(null, [])
  })
})
