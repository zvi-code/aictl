import { createMemo } from 'solid-js'
import { windowOf } from '../../data/filters'
import { projectKey } from '../../data/projectKey'
import { governanceUrl, type ConfigAgent, type ConfigLoad, type ConfigValue, type GovernanceEndpoints, type V2QueryParams } from '../../data/v2'
import { detailPath } from '../../panels/data'
import type { Detail, PanelContext } from '../../panels/types'
import type { ProjectCatalog } from '../../shell/ProjectPicker'
import { pathLabels } from '../../ui/Table'
import { basename, plainValue, samePath, title } from '../model'

export const known = (value: string | null | undefined) => value && value !== 'unknown' ? value : undefined
export const display = (value: ConfigValue | undefined) => value == null || value === 'unknown' ? 'Not reported' : plainValue(value)
export const onOff = (flag: boolean | null) => flag === true ? 'On' : flag === false ? 'Off' : 'Not reported'
export const fileName = (name: string, path: string) => /^skill\.md$/i.test(name || basename(path))
  ? path.split(/[\\/]/).filter(Boolean).slice(-2).join('/') || name : name || basename(path)

export function configPathKey(path: string) {
  const key = projectKey(path.replaceAll('\\', '/'))
  return key.startsWith('//') ? key.toLowerCase() : key
}

export function sessionLoads(agent: ConfigAgent) {
  const seen = new Set<string>(), counts = new Map<string, number>()
  const name = (f: ConfigLoad) => fileName(f.name, f.path) || 'Unnamed file'
  const unique = (files: ConfigLoad[]) => files.filter(f => {
    const key = configPathKey(f.path)
    if (key && seen.has(key)) return false
    seen.add(key)
    counts.set(name(f), (counts.get(name(f)) ?? 0) + 1)
    return true
  })
  const skills = unique(agent.loaded_skills), agents = unique(agent.loaded_agents)
  const prompts = unique(agent.loaded_prompts), other = unique(agent.loaded_other)
  const repeated = [...skills, ...agents, ...prompts, ...other].filter(f => f.path && counts.get(name(f))! > 1)
  const labels = pathLabels(repeated.map(f => f.path), () => 2)
  return { skills, agents, prompts, other, label: (f: ConfigLoad) => labels.get(f.path) ?? name(f) }
}

type SwitchEvent = ConfigAgent['config_events'][number]
export function switchValue({ detail: d }: SwitchEvent) {
  return d.newModel ?? d.newEffort ?? d.newMode ?? d.value ?? d.model ?? d.effort ?? d.mode ?? d.reasoningEffort ?? d.selectedModel ?? d.chosenModel
}

export function sessionSwitches(events: SwitchEvent[]) {
  const seen = new Set<string>()
  return [...events].sort((a, b) => (a.ts ?? 0) - (b.ts ?? 0)).filter(e => {
    if (e.ts == null) return true
    let value = switchValue(e) ?? e.detail
    if (typeof value === 'string') value = /model|mode|effort/.test(e.kind) ? value.trim().toLowerCase() : value.trim()
    const target = e.kind.includes('setting') ? e.detail.key || e.detail.setting || null : null
    const key = JSON.stringify([Math.trunc(e.ts), e.kind, target, value], (_, v) =>
      v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v)
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}
export const layerLabel = (layer: string) => ({
  'managed/global': 'Managed / Global', user: 'User', 'parent-dir': 'Parent directory', project: 'Project',
  'repo-local': 'Repo-local', env: 'Environment', cli: 'CLI', unknown: 'Unspecified',
})[layer] ?? title(layer)
export const policyLabel = (policy: string) => ({ 'on-demand': 'On demand', always: 'Always', never: 'Never',
  conditional: 'Conditional', partial: 'Partial', unknown: 'Load policy unknown' })[policy] ?? (title(policy) || 'Load policy unknown')

// The file drawer accepts a path and node-qualified record, not a local filesystem URL.
export function fileDetail(openUrl: string | null, line?: number | null): Detail | undefined {
  if (!openUrl?.startsWith('/api/board/file?')) return
  const q = new URLSearchParams(openUrl.slice(openUrl.indexOf('?') + 1))
  const path = q.get('path'), node = q.get('node_id')
  if (q.get('scope') !== 'node' || !node || !path) return
  return { type: 'file', path, record: JSON.stringify([node, path]), ...(line && line > 0 ? { line } : {}) }
}

export function configSelection(ctx: PanelContext) {
  // The governance routes take projects, not repository roots. Resolve the picker's exact members before reading.
  const catalog = ctx.detail<ProjectCatalog>(() => ctx.filters().repos.length ? detailPath(ctx, '/api/board/projects') : undefined)
  const projects = createMemo(() => {
    const f = ctx.filters()
    if (!f.repos.length) return f.projects
    const repos = catalog()?.data?.repos
    if (!repos) return
    return [...new Set([...f.projects, ...repos.filter(r => f.repos.some(root => samePath(root, r.root))).flatMap(r => r.members.map(m => m.project))])]
  })
  const params = createMemo((): V2QueryParams | undefined => {
    const list = projects(), f = ctx.filters(), tools = ctx.tools()
    if (!list || (!list.length && f.repos.length) || (ctx.scope() === 'node' && !ctx.nodeId())) return
    const win = f.sel ?? windowOf(f.range, ctx.startedAt)
    return { scope: ctx.scope(), node_id: ctx.scope() === 'node' ? ctx.nodeId() : null, project: list,
      tool: tools ? tools.join(',') || '-' : null, since: win.all ? 'all' : win.since,
      // The local current inventory is available only for a window ending now.
      until: ctx.scope() === 'local' && !f.sel && f.range.id !== 'custom' ? undefined : win.until }
  })
  return { params, catalog, projects }
}

export function readConfig<K extends keyof GovernanceEndpoints>(ctx: PanelContext, part: K, params: () => V2QueryParams | undefined) {
  return ctx.detail<GovernanceEndpoints[K]>(() => {
    const p = params()
    return p && governanceUrl(part, p)
  })
}
