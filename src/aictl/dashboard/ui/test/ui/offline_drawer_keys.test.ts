// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { beforeEach, describe, expect, it } from 'vitest'
import { skillPath } from '../../src/drawer/OtherDetail'
import type { Answers } from '../../src/offline/bundle'
import { detailReads } from '../../src/offline/detailReads'
import { answerKey } from '../../src/offline/urlKey'
import { harness } from './drawer_harness'
import { installDom, layoutHeaders } from './dom'

/** Shared with test/test_offline_bundle.py: the server's bundle names the same drawer reads for these answers. */
const shared = JSON.parse(readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../../../../../../test/offline_drawer_keys.json'), 'utf8')) as {
  entry: string; session_id: string; routes: string[]; answers: Record<string, unknown>
  expected: { route: string; query: [string, string][]; ranged: boolean }[]
}

beforeEach(() => { installDom(); layoutHeaders() })

describe('OFFLINE · the drawer reads the server and the page name alike', () => {
  it('names each tool, skill, file, MCP server and MCP usage read under the key the bundle reads it by', () => {
    const { shell } = harness({})
    const ctx = shell.ctx
    const answers: Answers = Object.fromEntries(Object.entries(shared.answers)
      .map(([url, body]) => [answerKey(url), { status: 200, type: 'application/json', body: JSON.stringify(body) }]))
    // The drawer's range as the bundle is given it (exporter.ts bundlePath).
    const range = new URL(skillPath(ctx, 'x'), 'http://offline.invalid').searchParams
    for (const key of ['name', 'scope', 'node_id']) range.delete(key)
    const routes = new Set(shared.routes)
    const named = detailReads({ ctx, entry: shared.entry, session: shared.session_id }, answers)
      .filter(url => routes.has(new URL(url, 'http://offline.invalid').pathname))
    const expected = shared.expected.map(({ route, query, ranged }) =>
      answerKey(`${route}?${new URLSearchParams([...query, ...ranged ? [...range] : []])}`))
    expect(new Set(named.map(answerKey))).toEqual(new Set(expected))
    expect(named.length).toBe(expected.length)
  })
})
