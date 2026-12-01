// @vitest-environment jsdom
// F8: a colour names a category of context file or a scope, the same in every row; the legend carries the totals.
import { flush } from 'solid-js'
import { beforeEach, describe, expect, it } from 'vitest'
import ContextMap from '../../src/panels/overview/ContextMap'
import TokenSplit from '../../src/panels/overview/TokenSplit'
import { colorFor, legendTotals } from '../../src/panels/overview/categoryColours'
import { overviewA } from '../../src/panels/overview/a'
import type { PanelProps } from '../../src/panels/types'
import { installDom, mount } from './dom'

beforeEach(() => installDom())

const kind = (name: string, tokens: number, files = 1) => ({ kind: name, files, bytes: tokens * 4, tokens, always: tokens, on_demand: 0, conditional: 0 })
const tool = (id: string, kinds: ReturnType<typeof kind>[]) => ({
  tool: id, label: id, files: kinds.reduce((n, k) => n + k.files, 0), tokens: kinds.reduce((n, k) => n + k.tokens, 0),
  always: kinds.reduce((n, k) => n + k.tokens, 0), on_demand: 0, conditional: 0, kinds,
})
// Three tools whose categories come in a different order: blue was memory in one row, skills in the next.
const categories = [
  tool('claude-code', [kind('memory', 900), kind('skills', 500), kind('agent', 100)]),
  tool('copilot-cli', [kind('skills', 800), kind('agent', 300), kind('memory', 50)]),
  tool('codex', [kind('agent', 700), kind('memory', 20, 2)]),
]
const mapRows = [
  { tool: 'claude-code', kind: 'memory', scope: 'project', project: 'a', policy: 'yes', files: 2, tokens: 900 },
  { tool: 'claude-code', kind: 'memory', scope: 'global', project: 'a', policy: 'yes', files: 1, tokens: 100 },
  { tool: 'copilot-cli', kind: 'skills', scope: 'global', project: 'b', policy: 'yes', files: 3, tokens: 800 },
  { tool: 'copilot-cli', kind: 'skills', scope: 'project', project: 'b', policy: 'yes', files: 1, tokens: 20 },
]

function props(id: string) {
  const data = { categories, files: [], map: { rows: mapRows, items: [], total: 1820 } }
  const ctx = {
    scope: () => 'local', nodeId: () => null, tools: () => null, paused: () => false, metadata: () => undefined,
    filters: () => ({ range: { id: '24h' }, projects: [], repos: [], model: 'all', status: 'all', q: '', sel: null }),
    detail: () => Object.assign(() => ({ data, status: 'ready', error: null }), { retry() {} }),
    openDetail() {}, refresh() {},
  } as unknown as PanelProps['ctx']
  return { ctx, def: overviewA.find(panel => panel.id === id)!, params: {} } as PanelProps
}

const background = (element: Element) => (element as HTMLElement).style.background

describe('colorFor', () => {
  it('gives each category and each scope one colour from the tokens, whatever the order it comes in', () => {
    expect(colorFor('category', 'memory')).toBe('var(--color-memory)')
    expect(colorFor('category', 'Skills')).toBe(colorFor('category', 'skills'))
    expect(colorFor('scope', 'project')).not.toBe(colorFor('scope', 'global'))
    // A name the map does not hold still has one colour of its own, from the tokens.
    expect(colorFor('category', 'hooks')).toBe(colorFor('category', 'hooks'))
    expect(colorFor('category', 'hooks')).toMatch(/^var\(--color-series-\d\)$/)
  })

  it('sums each name over every row for the legend, largest first', () => {
    expect(legendTotals('category', [{ key: 'a', tokens: 1, files: 1 }, { key: 'b', tokens: 5, files: 2 }, { key: 'a', tokens: 6, files: 1 }]))
      .toEqual([{ key: 'a', colour: colorFor('category', 'a'), tokens: 7, files: 2 }, { key: 'b', colour: colorFor('category', 'b'), tokens: 5, files: 2 }])
  })
})

describe('Tokens by category', () => {
  it('draws a category in the same colour in every tool row, and the legend gives its total over all tools', () => {
    const { host, dispose } = mount(() => <TokenSplit {...props('tokenSplit')} />)
    flush()
    for (const name of ['memory', 'skills', 'agent']) {
      const parts = Array.from(host.querySelectorAll(`[data-kind="${name}"]`))
      expect(parts.length).toBeGreaterThan(1)
      expect(new Set(parts.map(background))).toEqual(new Set([background(parts[0])]))
    }
    expect(background(host.querySelector('[data-kind="memory"]')!)).not.toBe(background(host.querySelector('[data-kind="skills"]')!))
    const legend = Array.from(host.querySelectorAll('[data-legend]')).map(item => item.textContent?.replace(/\s+/g, ' ').trim())
    expect(legend).toEqual(['skills · 1,300 tokens · 2 files', 'agent · 1,100 tokens · 3 files', 'memory · 970 tokens · 4 files'])
    dispose()
  })
})

describe('Context window map', () => {
  it('draws a scope in the same colour in every row and lists each scope once with its total', () => {
    const { host, dispose } = mount(() => <ContextMap {...props('ctxMap')} />)
    flush()
    const project = Array.from(host.querySelectorAll('[data-part="project"]'))
    const global = Array.from(host.querySelectorAll('[data-part="global"]'))
    expect(project).toHaveLength(2)
    expect(global).toHaveLength(2)
    expect(new Set(project.map(background)).size).toBe(1)
    expect(new Set(global.map(background)).size).toBe(1)
    expect(background(project[0])).not.toBe(background(global[0]))
    expect(Array.from(host.querySelectorAll('[data-legend]')).map(item => item.getAttribute('data-legend'))).toEqual(['project', 'global'])
    expect(host.querySelector('[data-legend="global"]')!.textContent).toContain('900 tokens')
    dispose()
  })
})
