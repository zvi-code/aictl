// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { beforeEach, describe, expect, it } from 'vitest'
import { errorPath, filePath, promptPath, skillPath, toolPath } from '../../src/drawer/OtherDetail'
import { path, sessionOfEntry } from '../../src/drawer/shared'
import { thinkingQuery } from '../../src/drawer/thinkingModel'
import type { FlowEvent } from '../../src/data/contract.gen'
import { windowQuery } from '../../src/panels/overview/b/patternsModel'
import type { Answers } from '../../src/offline/bundle'
import { NODES_ROUTE } from '../../src/offline/exporter'
import { offlineFetch } from '../../src/offline/shim'
import { answerKey } from '../../src/offline/urlKey'
import type { PanelContext } from '../../src/panels/types'
import { harness } from './drawer_harness'
import { installDom, layoutHeaders } from './dom'

/** Shared with test/test_offline_bundle.py: the server's bundle plans the key that answers each of these reads. */
const shared = JSON.parse(readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../../../../../../test/offline_window_keys.json'), 'utf8')) as {
  entry: string; session_id: string; fleet_entry: string
  opens: Record<'local' | 'fleet', { route: string; query: [string, string][] }[]>
  details: { name: string; layer: string; window: { route: string; query: [string, string][]; range?: 'drawer' | 'window' }
    planned: { route: string; query: [string, string][] } }[]
  answers: Record<string, unknown>
}

const key = (route: string, query: [string, string][], extra: Iterable<[string, string]> = []) =>
  answerKey(`${route}?${new URLSearchParams([...query, ...extra])}`)

beforeEach(() => { installDom(); layoutHeaders() })

/** The reads the session window makes when it opens on Flow, built as DrawerView, Shell and the Flow tab build them. */
function opens(ctx: PanelContext, entry: string, session: string) {
  return [
    path(ctx, '/api/board/agent', { id: entry, part: 'header' }),
    path(ctx, '/api/board/agent', { id: entry, part: 'counts' }),
    NODES_ROUTE,
    ...ctx.scope() !== 'local' ? [path(ctx, '/api/board/agent/resolve', { id: JSON.parse(entry)[1] })] : [],
    path(ctx, '/api/board/agent/recalls', { id: entry }),
    path(ctx, '/api/board/agent/flow', { id: entry, limit: 500 }),
    path(ctx, '/api/board/agent/flow', { id: entry, category: 'skills', limit: 10000 }),
    ...['memory', 'record', 'loaded'].map(part => path(ctx, '/api/board/agent', { id: entry, part })),
    ctx.scope() === 'local' ? path(ctx, '/api/session-mcp-usage', { session_id: session })
      : path(ctx, '/api/board/session/records', { session_id: session, part: 'mcp' }),
  ]
}

describe('OFFLINE · the reads the window makes are the reads the bundle plans', () => {
  it('builds every read of the window opening on Flow under the fixture\'s keys, in each scope', () => {
    const local = harness({}).shell.ctx
    expect(new Set(opens(local, shared.entry, shared.session_id).map(answerKey)))
      .toEqual(new Set(shared.opens.local.map(read => key(read.route, read.query))))
    const fleet = harness({}, { scope: 'fleet' }).shell.ctx
    expect(new Set(opens(fleet, shared.fleet_entry, sessionOfEntry(shared.fleet_entry)!).map(answerKey)))
      .toEqual(new Set(shared.opens.fleet.map(read => key(read.route, read.query))))
  })

  it('builds each Flow detail read with the window\'s own path builders', () => {
    const ctx = harness({}).shell.ctx
    const drawer = [...new URL(skillPath(ctx, 'x'), 'http://offline.invalid').searchParams].filter(([name]) => name !== 'name')
    const board = [...windowQuery(ctx)]
    const built: Record<string, string> = {
      'a model call\'s thinking': path(ctx, '/api/board/thinking', thinkingQuery(shared.session_id, { ts: 1700000011, agent_id: '' } as FlowEvent)),
      'a step\'s source': path(ctx, '/api/session-evidence', { session_id: shared.session_id, step_key: 'k-12', offset: 0, limit: 100 }),
      'the source steps\' counts': path(ctx, '/api/session-evidence', { session_id: shared.session_id, counts: 1 }),
      'a tool': toolPath(ctx, 'Bash'),
      'a skill': skillPath(ctx, 'deploy'),
      'a file': filePath(ctx, '/work/a.py', undefined),
      'a prompt': promptPath(ctx, 1700000010, shared.session_id),
      'an MCP server': path(ctx, '/api/board/mcp/server', { ...Object.fromEntries(windowQuery(ctx)), id: 'github' }),
      'a failure': errorPath(ctx, 'tool:mcp__github__get_issue:Not found #'),
      'a memory file\'s versions': path(ctx, '/api/board/memory/versions', { path: '/work/AGENTS.md' }),
      'the memory recalls': path(ctx, '/api/board/agent/recalls', { id: shared.entry }),
      'a memory change\'s diff': path(ctx, '/api/board/memory/diff', { first: 'h1', second: 'h2' }),
    }
    for (const detail of shared.details) {
      const extra = detail.window.range === 'drawer' ? drawer : detail.window.range === 'window' ? board : []
      expect(answerKey(built[detail.name]), detail.name).toBe(key(detail.window.route, detail.window.query, extra))
    }
    expect(Object.keys(built).sort()).toEqual(shared.details.map(detail => detail.name).sort())
  })

  it('answers each Flow detail from the planned answers of its layer, and names the layer without it', async () => {
    const ctx = harness({}).shell.ctx
    const drawer = [...new URL(skillPath(ctx, 'x'), 'http://offline.invalid').searchParams].filter(([name]) => name !== 'name')
    const board = [...windowQuery(ctx)]
    const all: Answers = Object.fromEntries(Object.entries(shared.answers)
      .map(([url, body]) => [answerKey(url), { status: 200, type: 'application/json', body: JSON.stringify(body) }]))
    for (const detail of shared.details) {
      const extra = detail.window.range === 'drawer' ? drawer : detail.window.range === 'window' ? board : []
      const url = `${detail.window.route}?${new URLSearchParams([...detail.window.query, ...extra])}`
      // The copy holds Flow's answers and this detail's layer's: it answers.
      const layers = ['flow', detail.layer]
      const answered = await offlineFetch(all, layers)(url)
      expect(answered.status, detail.name).toBe(200)
      if (detail.layer === 'flow') continue
      // Saved without its layer: the answer names the layer, never a bare "not saved".
      const plannedKey = key(detail.planned.route, detail.planned.query)
      const without: Answers = Object.fromEntries(Object.entries(all).filter(([saved]) => saved !== plannedKey))
      const refused = await offlineFetch(without, ['flow'])(url)
      expect(refused.status, detail.name).toBe(404)
      expect((await refused.json()).error, detail.name).toMatch(/save it with the ".+" layer/)
    }
  })
})
