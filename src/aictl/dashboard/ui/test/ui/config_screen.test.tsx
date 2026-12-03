// @vitest-environment jsdom
import { createSignal, flush } from 'solid-js'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { parseFilters } from '../../src/data/filters'
import { boardNodeScope, mergeSearch, type UrlPatch } from '../../src/data/urlState'
import type { ConfigAgent, ConfigFileItem, ConfigInventory, ConfigLayer, ConfigProject, LayerItem, ProjectConfig } from '../../src/data/v2'
import type { PanelContext } from '../../src/panels/types'
import ConfigScreen from '../../src/settings/ConfigScreen'
import { installDom, mount } from './dom'

const file = (name: string, category: string, recent: boolean): ConfigFileItem => {
  const path = `/work/example/${name}`, node = 'node-a'
  return { path, name: name.split('/').at(-1)!, node_id: node, tool: 'codex-cli', category, scope: 'user', project_path: '', tokens: 1200,
    lines: 20, size_bytes: 4200, mtime: 500, meta: {}, load_policy: 'on-demand', modified_in_window: recent,
    open_url: '/api/board/file?' + new URLSearchParams({ scope: 'node', node_id: node, path }) }
}
const skill = file('review/SKILL.md', 'skill', true), rule = file('rules.md', 'rule', false)
const project = (name: string, sessions: number): ConfigProject => ({ project: `/work/${name}`, short_name: name, nodes: ['node-a'], tools: ['codex-cli'],
  repositories: [], total_files: 2, total_tokens: 1200, active_sessions_30d: sessions, sessions_in_window: sessions, recent_changes_7d: 2, files: [skill],
  counts: { instructions: 0, rules: 1, skills: 1, agents: 0, memory: 0, hooks: 0, commands: 0, config: 0, hidden: 0 } })
const inventory: ConfigInventory = { view: 'governance.atlas', nodes: ['node-a', 'node-b'],
  summary: { node_count: 2, tool_count: 1, project_count: 2, global_item_count: 2, drift_count: 1 },
  tools: [{ node_id: 'node-a', tool: 'codex-cli', project_path: '/work/example', ts: 500, source: 'snapshot', observed_in_window: false,
    inventory_reported: { hooks_count: false, mcp_count: true }, posture: { otel_enabled: false, otel_endpoint: 'unknown', otel_protocol: 'grpc',
      thinking_mode: 'xhigh', pinned_model: 'gpt-test', subagents: 'inherited', autonomy_permissions: 'ask', auto_update: null,
      launch_at_startup: null, hooks_count: 0, mcp_count: 0, config_files_present: 1, config_files_total: 2, env_vars_set: 1, configured_knobs: 1 },
    sections: [{ id: 'telemetry', title: 'Telemetry', total_rows: 1, rows: [{ key: 'otel.capture', label: 'Prompt capture', value: true, risky: true, scope: 'user', source: '/settings/config.json' }] }],
    scopes: [{ path: '/settings/config.json', present: true, catalog: false, format: 'json', layer: 'user', platform: '' },
      { path: '/template/config.json', present: null, catalog: true, format: 'json', layer: 'user', platform: '' }], hook_inventory: [], mcp_inventory: [],
    env_vars: [{ name: 'EXAMPLE', value: 'do-not-display', masked: true, set: true, source: 'process environment' }], hints: [] }],
  projects: [project('quiet', 1), project('busy', 5)], global_items: [skill, rule],
  drift: [{ tool: 'codex-cli', field: 'otel_enabled', same_project: false, values: [{ node_id: 'node-a', project_path: '/work/example', value: false },
    { node_id: 'node-b', project_path: '/work/busy', value: true }] }] }
const layer = (name: string): ConfigLayer => ({ layer: name, prompts: [], rules: [], skills: [], custom_agents: [],
  commands: [], restrictions: [], memory: [], hooks: [], model_pins: [], mcp_servers: [], config_files: [], settings: [] })
const layerItem: LayerItem = { ...rule, key: 'example-rule', value: null, inherited: true, overrides: [] }
function stack(path: string): ProjectConfig {
  const base = inventory.tools[0]
  return { project: path, view: 'governance.project', nodes: ['node-a'],
    layers: [{ ...layer('user'), rules: [layerItem] }, { ...layer('project'), restrictions: [{ ...layerItem, inherited: false, name: 'Permission',
      value: 'ask', risky: true, locked: true, overrides: [{ layer: 'user', key: 'test-mode', path: '/lower/file' }] }] }],
    other_layers: [{ ...layer('cli'), settings: [{ ...layerItem, name: 'CLI setting' }] }], effective_summary: {
      always_loaded_tokens: 600, on_demand_tokens: 1200, model_pins: [{ ...layerItem, key: 'model', value: 'gpt-test' }],
      posture: [{ ...base.posture, tool: base.tool, node_id: base.node_id, project_path: path, coverage: 'inherited_only' }],
      token_totals_by_node: [], recently_modified_count: 1, recently_modified: [skill] } }
}
const agent = (live: boolean): ConfigAgent => ({ node_id: 'node-a', session_id: String(live), title: live ? 'Running task' : 'Earlier task',
  tool: 'codex-cli', model: 'gpt-test', repository: '/repo/example', project_path: '/work/example', surface: 'cli', is_live: live,
  started_at: 300, last_activity_at: 350, loaded_prompts: [{ ...rule, how: 'rule', ts: 300, agent_id: '' }],
  loaded_skills: [{ ...skill, how: 'skill', ts: 301, agent_id: '' }], loaded_agents: [], loaded_other: [], loaded_count: 2,
  config_events: [{ event_id: '1', ts: 310, kind: 'config.model_change', trigger: 'manual', agent_id: '', interaction_id: '', turn_index: 1, detail: { newModel: 'gpt-next' } }],
  config_change_count: 1, drawer: { id: JSON.stringify(['node-a', String(live)]), tabs: { flow: 'flow', thinking: 'thinking', loaded: 'instructions' } } })

function fixture(address = '?screen=settings', { repoOnly, atlas = () => inventory, agents = [agent(false), agent(true)] }: {
  repoOnly?: boolean; atlas?: () => ConfigInventory | undefined; agents?: ConfigAgent[]
} = {}) {
  const [search, setSearch] = createSignal(address), paths = new Set<string>(), openDetail = vi.fn(), openAgent = vi.fn()
  const ctx = { openDetail, openAgent, startedAt: 200000, scope: () => boardNodeScope(search()),
    nodeId: () => new URLSearchParams(search()).get('node_id'), tools: () => ['codex-cli', 'copilot-cli'], filters: () => parseFilters(search()),
    navigate: (patch: UrlPatch) => setSearch(s => mergeSearch(s, patch)), detail: (key: () => string | undefined) => Object.assign(() => {
      const path = key(); if (!path) return
      paths.add(path)
      const url = new URL(path, location.href), route = url.pathname.split('/').at(-1)
      const data = route === 'atlas' ? atlas() : route === 'project' ? stack(url.searchParams.get('project')!) :
        route === 'agents' ? { view: 'governance.agent_runtime', rows: agents, count: agents.length } :
          repoOnly ? { repos: [{ root: '/repo', members: [{ project: '/work/quiet' }] }] } : undefined
      return { status: 'ready', data }
    }, { retry() {} }) } as unknown as PanelContext
  const view = mount(() => <ConfigScreen ctx={ctx} search={search()} />)
  const by = (selector: string, word: string, parent: ParentNode = view.host) => [...parent.querySelectorAll<HTMLElement>(selector)].find(el => el.textContent?.includes(word))!
  const click = (el: HTMLElement) => { el.click(); flush() }
  return { ...view, paths, search, openDetail, openAgent, by, click }
}
beforeEach(installDom)

describe('Configuration', () => {
  it('distinguishes unreported inventory from zero and opens section evidence without native tooltips', () => {
    const v = fixture()
    try {
      expect(v.host.querySelector('nav a[aria-current]')?.textContent).toBe('AI Tools')
      const banner = v.host.querySelector<HTMLDetailsElement>('#config-divergences')!
      expect(banner.open).toBe(false)
      expect(banner.nextElementSibling?.getAttribute('aria-label')).toBe('Tool configurations')
      const card = v.host.querySelector('article')!
      expect(card.textContent).toContain('— hooks · 0 MCP · 1/2 files')
      expect(card.textContent).toContain('Risky')
      expect(card.querySelector('[data-vendor=openai]')).not.toBeNull()
      v.click(card.querySelector('button')!)
      const chip = v.by('[role=group]', 'Prompt capture', card)
      chip.focus(); flush()
      expect(v.host.querySelector('[role=tooltip][data-open]')?.textContent).toContain('/settings/config.json')
      expect(chip.closest('[title]')).toBeNull()
      v.click(v.by('button', 'Config files', card))
      expect(v.by('[role=group]', 'Reference path', card)).toBeDefined()
      v.click(v.by('[role=button]', 'Present', card))
      expect(v.openDetail).toHaveBeenLastCalledWith({ type: 'file', path: '/settings/config.json', record: '["node-a","/settings/config.json"]' })
      v.click(v.by('button', 'Environment variables', card))
      expect(card.textContent).toContain('Masked')
      expect(card.textContent).not.toContain('do-not-display')
    } finally { v.dispose() }
  })

  it('filters named skill files and opens the returned node-qualified record', () => {
    const v = fixture()
    try {
      v.click(v.by('nav a', 'Global & User'))
      expect(v.search()).toContain('tab=global')
      const input = v.host.querySelector('input[type=checkbox]') as HTMLInputElement
      input.click(); flush()
      expect(v.host.querySelector('[aria-label="Open rules.md on node-a"]')).toBeNull()
      const chip = v.host.querySelector<HTMLElement>('[aria-label="Open review/SKILL.md on node-a"]')!
      expect(chip.textContent).toContain('On demand'); v.click(chip)
      expect(v.openDetail).toHaveBeenCalledWith({ type: 'file', path: skill.path, record: JSON.stringify(['node-a', skill.path]) })
      expect(v.host.querySelector('td')).toBeNull()
    } finally { v.dispose() }
  })

  it('resolves repository members, selects the filtered project and separates unordered sources', () => {
    const v = fixture('?screen=settings&tab=projects&repo=%2Frepo&project=%2Fwork%2Fquiet', { repoOnly: true })
    try {
      const paths = [...v.paths].map(p => new URL(p, location.href))
      expect(paths.find(p => p.pathname.endsWith('/atlas'))?.searchParams.getAll('project')).toEqual(['/work/quiet'])
      expect(paths.find(p => p.pathname.endsWith('/project'))?.searchParams.getAll('project')).toEqual(['/work/quiet'])
      expect(v.host.textContent).toContain('Inherited only'); expect(v.host.textContent).toContain('Environment / CLI / Other')
      v.click(v.by('button', 'Restrictions'))
      expect(v.host.textContent).not.toContain('CLI setting')
      const item = v.host.querySelector<HTMLElement>('[aria-label="Open Permission on node-a"]')!
      expect(item.textContent).toContain('Locked'); item.focus(); flush()
      expect(v.host.querySelector('[role=tooltip][data-open]')?.textContent).toContain('/lower/file')
    } finally { v.dispose() }
  })

  it('selects a project with files and shows only its nonzero categories and full path on focus', () => {
    const empty = { ...project('empty', 9), total_tokens: 0, total_files: 0, files: [], recent_changes_7d: 0 }
    const counts = { ...empty.counts, skills: 0, rules: 0 }
    const populated = { ...project('populated', 1), total_files: 261, counts: { ...counts, hidden: 200, config: 50, commands: 10, hooks: 1 } }
    const v = fixture('?screen=settings&tab=projects', { atlas: () => ({ ...inventory, projects: [{ ...empty, counts }, populated] }) })
    try {
      const selected = v.host.querySelector<HTMLElement>('aside button[aria-pressed=true]')!
      expect(selected.textContent).toContain('261 files')
      for (const count of ['200 hidden', '50 config', '10 commands', '1 hooks']) expect(selected.textContent).toContain(count)
      expect(selected.textContent).not.toMatch(/\b0 (instructions|rules|skills|agents|memory)/)
      selected.focus(); flush()
      expect(v.host.querySelector('[role=tooltip][data-open]')?.textContent).toContain(populated.project)
      v.click(v.host.querySelector('aside button[aria-pressed=false]')!)
      expect(v.host.querySelector('aside button[aria-pressed=true]')?.textContent).toContain('0 files')
    } finally { v.dispose() }
  })

  it('reads the summary on an agents deep link and opens the full divergence from its KPI', async () => {
    const [atlas, setAtlas] = createSignal<ConfigInventory>()
    const v = fixture('?screen=settings&tab=agents', { atlas })
    try {
      const metrics = v.host.querySelector('[aria-label="Configuration summary"]')!
      expect(metrics.textContent).toContain('Loading')
      expect(metrics.textContent).not.toContain('—')
      const permissions = 'requireApproval=false; '.repeat(40) + 'allowAll=false'
      setAtlas({ ...inventory, drift: [{ ...inventory.drift[0], field: 'autonomy_permissions',
        values: [{ ...inventory.drift[0].values[0], value: permissions }, { ...inventory.drift[0].values[1], value: 'ask' }] }] })
      flush()
      expect([...metrics.querySelectorAll('b')].map(b => b.textContent)).toEqual(['2', '1', '2', '2', '1'])
      v.click(v.by('button', 'Cross-Node Divergences', metrics))
      await Promise.resolve(); flush()
      const banner = v.host.querySelector<HTMLDetailsElement>('#config-divergences')!
      expect(banner.open).toBe(true)
      expect(document.activeElement).toBe(banner.querySelector('summary'))
      const chip = v.by('[role=group]', 'Permissions', banner)
      chip.focus(); flush()
      const diff = v.host.querySelector('[role=tooltip][data-open]')!
      for (const detail of [permissions, 'ask', '/work/busy', 'Different workspaces']) expect(diff.textContent).toContain(detail)
      v.click(banner.querySelector('summary')!)
      expect(banner.open).toBe(false)
      v.click(v.by('nav a', 'Running & Recent Agents'))
      expect([...metrics.querySelectorAll('b')].map(b => b.textContent)).toEqual(['2', '1', '2', '2', '1'])
    } finally { v.dispose() }
  })

  it('deduplicates older runtime payloads before labeling files or listing switches', () => {
    const a = agent(true), f = a.loaded_prompts[0], e = a.config_events[0]
    a.loaded_prompts = [String.raw`C:\one\.github\rules.md`, 'c:/ONE/.github/RULES.md', 'C:/two/.github/rules.md']
      .map(path => ({ ...f, path }))
    a.loaded_skills.push(a.loaded_skills[0])
    a.loaded_agents = [{ ...f, name: 'reviewer', path: '/agents/reviewer.md' }]
    a.loaded_other = a.loaded_agents
    a.config_events.push({ ...e, ts: 310.9, event_id: 'two', detail: { key: 'model', model: ' GPT-NEXT ' } },
      { ...e, detail: { newModel: 'different' } }, { ...e, ts: 311 })
    const v = fixture('?screen=settings&tab=agents', { agents: [a] })
    try {
      const card = v.host.querySelector('article')!
      expect([...card.querySelectorAll('[aria-label^="Open "]')].map(el => el.getAttribute('aria-label'))).toEqual([
        'Open one/.github/rules.md', 'Open two/.github/rules.md', 'Open review/SKILL.md', 'Open reviewer'])
      const switches = card.querySelectorAll('[aria-label="Model change"]')
      expect([...switches].map(el => el.textContent?.endsWith('gpt-next'))).toEqual([true, false, true])
    } finally { v.dispose() }
  })

  it('orders live sessions first, honors scope and time, and uses the reported drawer tab IDs', () => {
    const v = fixture('?screen=settings&tab=agents&scope=node&node_id=node-a&range=custom&since=100&until=700&project=a&project=b')
    try {
      const url = new URL([...v.paths].find(p => p.includes('/agents?'))!, location.href)
      expect(Object.fromEntries(url.searchParams)).toMatchObject({ scope: 'node', node_id: 'node-a', tool: 'codex-cli,copilot-cli', since: '100', until: '700' })
      expect(url.searchParams.getAll('project')).toEqual(['a', 'b'])
      const card = v.host.querySelector('article')!
      expect(card.textContent).toContain('Running task'); expect(card.textContent).toContain('gpt-next')
      for (const [label, tab] of [['Flow', 'flow'], ['Thinking', 'thinking'], ['Loaded', 'instructions']]) {
        v.click(v.by('button', label, card))
        expect(v.openAgent).toHaveBeenLastCalledWith('["node-a","true"]', tab)
      }
      v.click(card.querySelector<HTMLElement>('[aria-label="Open rules.md"]')!)
      expect(v.openDetail).toHaveBeenCalledWith({ type: 'file', path: rule.path, record: JSON.stringify(['node-a', rule.path]) })
    } finally { v.dispose() }
  })
})
