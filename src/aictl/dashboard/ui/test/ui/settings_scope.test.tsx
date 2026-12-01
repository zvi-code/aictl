// @vitest-environment jsdom
import { flush } from 'solid-js'
import { beforeEach, describe, expect, it } from 'vitest'
import type { DetailBoardSettings } from '../../src/data/contract.gen'
import { setNodes } from '../../src/data/nodeNames'
import type { PanelContext } from '../../src/panels/types'
import { boardNodeScope, mergeSearch, type UrlPatch } from '../../src/data/urlState'
import Settings, { FLEET_SETTINGS } from '../../src/shell/Settings'
import { bodyRows, installDom, layoutHeaders, mount } from './dom'

const FILE = '/Users/a/.claude/settings.json'
const published: DetailBoardSettings = {
  generated_at: 3000, node_scope: { kind: 'fleet', node_id: null },
  nodes: [
    { node_id: 'mac', published_at: 2000, project_path: '/Users/a/app', tool_configs: [{
      tool: 'claude-code', model: 'opus-x', config_files: [FILE],
      sections: [{ id: 'model', title: 'Model', rows: [{ key: 'model', label: 'Model', value: 'opus-x', source: FILE,
        scope: 'user', set: true, line: 2, state: 'set-changed',
        chain: [{ scope: 'user', value: 'opus-x', source: FILE, line: 2, wins: true }] }] }],
      env_vars: [{ name: 'ANTHROPIC_API_KEY', value: '<hidden>', masked: true, set: true, source: 'env:ANTHROPIC_API_KEY',
        persisted: [{ origin: '~/.zshrc', kind: 'persisted', value: '<hidden>' }] }],
    }] },
    { node_id: 'win-box', published_at: 1500, project_path: 'C:\\work\\app', tool_configs: [{
      tool: 'copilot-cli', model: 'gpt-x',
      sections: [{ id: 'model', title: 'Model', rows: [{ key: 'model', label: 'Model', value: 'gpt-x', source: 'C:\\Users\\b\\.copilot\\config.json',
        scope: 'user', set: true }] }],
    }] },
  ],
}

function context(scope: 'fleet' | 'node' = 'fleet') {
  const navigations: unknown[] = [], opened: unknown[] = [], paths: string[] = []
  const ctx = {
    scope: () => scope, nodeId: () => scope === 'node' ? 'mac' : null, tools: () => null,
    filters: () => ({ projects: [], repos: [] }), read: () => ({ state: 'ready' }), refresh() {},
    navigate: (patch: unknown) => navigations.push(patch), openDetail: (detail: unknown) => opened.push(detail),
    detail: (path: () => string | undefined) => Object.assign(() => {
      const p = path()
      if (p) paths.push(p)
      return p?.startsWith('/api/board/settings') ? { data: published, status: 'ready', error: null } : undefined
    }, { retry() {} }),
  } as unknown as PanelContext
  return { ctx, navigations, opened, paths }
}

beforeEach(() => { installDom(); layoutHeaders(); setNodes('mac', ['mac', 'win-box']) })

// In All nodes scope the Settings screen was a bare notice: nodes published nothing, so it had no settings to show.
describe('Settings in All nodes scope', () => {
  it('shows every node\'s published settings with the node on each row, and each name opens what it names', () => {
    const { ctx, navigations, opened, paths } = context()
    const { host, dispose } = mount(() => <Settings ctx={ctx} />)
    flush()
    expect(paths).toContain('/api/board/settings?scope=fleet')
    expect(host.querySelector('[data-settings-scope]')!.textContent).toContain(FLEET_SETTINGS)
    const table = host.querySelector('[aria-label="Settings of every node"]')!
    const rows = bodyRows(table)
    const cells = (row: Element) => Object.fromEntries([...row.querySelectorAll<HTMLElement>('td[data-col]')]
      .map(cell => [cell.dataset.col, cell.textContent]))
    expect(rows.map(cells)).toEqual([
      expect.objectContaining({ node: 'mac', tool: 'Claude Code', setting: 'Model', value: 'opus-x', where: 'settings.json, line 2' }),
      expect.objectContaining({ node: 'mac', tool: 'Claude Code', setting: 'ANTHROPIC_API_KEY', value: '<hidden>' }),
      expect.objectContaining({ node: 'win-box', tool: 'Copilot CLI', setting: 'Model', value: 'gpt-x' }),
    ])
    const cell = (row: Element, col: string) => row.querySelector<HTMLElement>(`td[data-col="${col}"] button`)!
    cell(rows[2], 'node').click()
    cell(rows[0], 'tool').click()
    expect(navigations).toEqual([
      expect.objectContaining({ scope: 'node', node_id: 'win-box' }),
      expect.objectContaining({ tools: 'claude-code', screen: null }),
    ])
    cell(rows[0], 'where').click()
    expect(opened).toEqual([{ type: 'file', path: FILE, line: 2, record: JSON.stringify(['mac', FILE]) }])
    cell(rows[0], 'setting').click()
    flush()
    const facts = host.querySelector('[data-fleet-setting="model"]')!
    expect(facts.textContent).toContain('[0] mac')
    expect(facts.textContent).toContain('opus-x')
    const nodes = bodyRows(host.querySelector('[aria-label="Published settings by node"]')!)
    expect(nodes.map(row => row.querySelector('td[data-col="node"]')!.textContent)).toEqual(['mac', 'win-box'])
    const link = [...host.querySelectorAll('button')].find(b => b.textContent === 'Open the Settings of this node')!
    link.click()
    expect(navigations.at(-1)).toEqual(expect.objectContaining({ screen: 'settings', node_id: null, agent: null }))
    expect(boardNodeScope(mergeSearch('?scope=fleet', navigations.at(-1) as UrlPatch))).toBe('local')
    dispose()
    setNodes(null, [])
  })

  it('reads one node\'s published settings in that node\'s scope', () => {
    const { ctx, paths } = context('node')
    const { dispose } = mount(() => <Settings ctx={ctx} />)
    flush()
    expect(paths).toContain('/api/board/settings?scope=node&node_id=mac')
    dispose()
    setNodes(null, [])
  })
})
