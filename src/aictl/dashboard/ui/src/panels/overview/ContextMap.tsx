import { createMemo, createSignal, For, Show, untrack } from 'solid-js'
import { nodeName } from '../../data/nodeNames'
import { fmtN, fmtNum, fmtPct } from '../../design/format'
import { InfoBadge, InfoCardHead, InfoCardShell, InfoFacts, InfoFooter } from '../../ui/InfoCard'
import { Segmented } from '../../ui/Segmented'
import { seriesToken } from '../../ui/seriesColours'
import { States } from '../kinds/States'
import type { PanelProps, Row } from '../types'
import { V2HoverCard } from '../v2/V2Visuals'
import { amount, instructionLabels, inventoryFiles, openFile, pathKey, records, sameProject, scopeLabel, shortName,
  text, useContext, type ContextNode } from './contextData'
import { logWidth, type MapDimension } from './overviewMath'
import s from './ContextMap.module.css'

const dimensions = [
  { id: 'kind', label: 'Category' }, { id: 'scope', label: 'Scope' }, { id: 'project', label: 'Project' }, { id: 'policy', label: 'When loaded' },
] as const
const policies = [
  ['Always loaded', '--color-series-1'], ['On demand', '--color-series-3'], ['Conditional', '--color-series-4'],
  ['Not sent', '--color-series-other'], ['Not reported', '--color-border'],
] as const
const policyName = (value: unknown) => ({
  always: 'Always loaded', yes: 'Always loaded', 'always loaded': 'Always loaded', 'on demand': 'On demand',
  conditional: 'Conditional', partial: 'Conditional', no: 'Not sent', never: 'Not sent', 'not sent': 'Not sent',
} as Record<string, string>)[text(value).toLowerCase().replace(/[-_]/g, ' ')] ?? 'Not reported'
const all = ''
const projectLabel = (name: string) => /^\(.+\)$/.test(name) ? scopeLabel(name.slice(1, -1)) : name
const dimLabel = (by: MapDimension, key: string) => by === 'project' ? projectLabel(key) : scopeLabel(key)
const tokenText = (n: number | null | undefined) => n == null ? '—' : fmtN(n)
type Cell = Record<MapDimension, string> & { tokens: number | null; count: number | null }
type File = Cell & { id: string; path: string; name: string; tool: string; node: string; color: string }
type Total = { tokens: number | null; count: number | null }
const total = (): Total => ({ tokens: 0, count: 0 })
function add(target: Total, row: Total) {
  target.tokens = target.tokens == null || row.tokens == null ? null : target.tokens + row.tokens
  target.count = target.count == null || row.count == null ? null : target.count + row.count
}
const ranked = (a: Total, b: Total) => (b.tokens ?? -1) - (a.tokens ?? -1)
function totalsBy(rows: readonly Cell[], keyOf: (r: Cell) => string) {
  const totals = new Map<string, Total>()
  for (const r of rows) {
    const key = keyOf(r)
    if (!totals.has(key)) totals.set(key, total())
    add(totals.get(key)!, r)
  }
  return totals
}
const projectKind = (r: Cell) => JSON.stringify([r.project, r.kind])
function cell(row: Row, count: number | null): Cell {
  return { kind: text(row.kind) || 'Unreported', project: text(row.project) || '(unknown)', scope: text(row.scope) || 'Unreported',
    policy: policyName(row.policy ?? row.sent_to_llm ?? row.load), tokens: amount(row.tokens), count }
}

function report(node: ContextNode, choices: readonly string[]) {
  const map = node.map
  const complete = records((map as Row | undefined)?.files)
  const items = records(map?.items)?.filter(row => text(row.path))
  const inventory = inventoryFiles(node)
  if (!map && !inventory) return
  const rawRows = records(map?.rows) ?? []
  const projectKeys = [...new Set(rawRows.map(row => text(row.project)))]
  const roots = choices.map(choice => {
    const root = pathKey(choice.includes('/') || choice.includes('\\') ? choice :
      sameProject(text(node.root), choice) ? text(node.root) : '')
    return { root, label: projectKeys.find(key => sameProject(key, choice)) ?? choice }
  }).filter(choice => choice.root).sort((a, b) => b.root.length - a.root.length)
  const keyOf = (r: Row) => JSON.stringify([r.project, r.kind, r.tool ?? ''])
  const cells = new Map<string, Row[]>()
  for (const row of rawRows) for (const key of new Set([keyOf(row), keyOf({ ...row, tool: '' })])) {
    if (!cells.has(key)) cells.set(key, [])
    cells.get(key)!.push(row)
  }
  // Legacy items are ranked names, not addresses. Only join an item to an inventory
  // file using a real path and an unambiguous tool; never derive paths from a label.
  const source = [...(complete ?? inventory ?? [])]
  if (!complete && items?.length) {
    const indexes = new Map<string, number[]>()
    source.forEach((f, index) => {
      const path = pathKey(text(f.path))
      if (!indexes.has(path)) indexes.set(path, [])
      indexes.get(path)!.push(index)
    })
    for (const item of items) {
      const hits = (indexes.get(pathKey(text(item.path))) ?? []).filter(i => !item.tool || !source[i].tool || source[i].tool === item.tool)
      if (hits.length === 1) source[hits[0]] = { ...source[hits[0]], ...item }
      else if (!hits.length) source.push(item)
    }
  }
  const files = source.flatMap(row => {
    const path = text(row.path)
    if (!path) return []
    const related = cells.get(keyOf(row))
    const data = cell(related?.length === 1 ? { ...related[0], ...row, tokens: row.tokens } : row, 1)
    // Older reports call files directly under the scan root "(root)" or name their first folder.
    // Attribute only addresses actually under the chosen project, never the whole root aggregate.
    const actual = pathKey(path), owner = roots.find(choice => actual.startsWith(`${choice.root}/`))
    if (owner) data.project = owner.label
    const tool = text(row.tool ?? (related?.length === 1 ? related[0].tool : '')), host = nodeName(node.node_id || text(row.node_id))
    return [{ ...data, id: JSON.stringify([host, tool, path, data.project, data.scope, data.kind]), path, name: shortName(path), tool, node: host, color: '' }]
  })
  const rows = rawRows.map(row => cell(row, amount(row.files)))
  const covered = new Set(rows.map(r => JSON.stringify([r.project, r.kind])))
  const notSent = new Set(rows.filter(r => r.policy === 'Not sent').map(r => JSON.stringify([r.project, r.kind])))
  for (const f of files) {
    const key = JSON.stringify([f.project, f.kind])
    if (!covered.has(key) || (f.policy === 'Not sent' && !notSent.has(key))) rows.push(f)
  }
  const policy = new Map<string, number>()
  for (const [key, value] of Object.entries(map?.policy ?? {})) {
    const name = policyName(key), n = amount(value)
    if (n != null) policy.set(name, (policy.get(name) ?? 0) + n)
  }
  return [{ files, rows, policy }]
}

/** Reuse the eight theme hues with alternating lighter and darker variants for larger inventories. */
function fileColour(i: number) {
  const base = `var(${seriesToken(undefined, i)})`, band = Math.floor(i / 8)
  if (!band) return base
  const tint = band % 2 ? 'surface' : 'text', mix = 6 * (1 + Math.floor((band - 1) / 2) % 8)
  return `color-mix(in srgb, ${base} ${100 - mix}%, var(--color-${tint}))`
}
const share = (n: number | null, base: number | null | undefined) => n == null || !base ? '—' : fmtPct(100 * n / base)
type Group = Total & { key: string; files: File[]; listedTokens: number }

function FileCard(props: { file: File; group: Group; by: MapDimension; projectTokens?: number | null; categoryTokens?: number | null; open: () => void }) {
  const f = () => props.file
  return <InfoCardShell tone="prompt">
    <InfoCardHead title={f().name} meta={<><InfoBadge tone="accent">{dimLabel('kind', f().kind)}</InfoBadge><InfoBadge>{scopeLabel(f().scope)}</InfoBadge></>} />
    <InfoFacts rows={[
      { label: 'path', value: f().path, mono: true }, { label: 'project', value: projectLabel(f().project) },
      { label: 'load_policy', value: f().policy },
      { label: 'estimated_tokens', value: f().tokens == null ? '—' : fmtNum(f().tokens) },
      { label: 'category_share_in_project', value: share(f().tokens, props.categoryTokens) },
      { label: 'project_share', value: share(f().tokens, props.projectTokens) },
      ...(props.by === 'project' || (props.by === 'kind' && props.group.tokens === props.categoryTokens) ? [] :
        [{ label: 'share_of_this_bar', value: share(f().tokens, props.group.tokens) }]),
      ...(f().tool ? [{ label: 'tool', value: f().tool }] : []), ...(f().node ? [{ label: 'node', value: f().node }] : []),
    ]} />
    <InfoFooter><button type="button" class={s.open} onClick={() => props.open()}>Open file →</button></InfoFooter>
  </InfoCardShell>
}

function MapGroup(props: { group: Group; by: MapDimension; maximum: number; log: boolean; projectTotals: Map<string, Total>;
  categoryTotals: Map<string, Total>; open: (f: File) => void }) {
  const [more, setMore] = createSignal(false)
  const g = () => props.group
  const width = () => g().tokens == null || props.maximum <= 0 ? 0
    : props.log ? logWidth(g().tokens!, props.maximum) : 100 * g().tokens! / props.maximum
  const unlisted = () => g().count == null ? null : Math.max(0, g().count! - g().files.length)
  const remainder = () => Math.max(0, (g().tokens ?? 0) - g().listedTokens)
  return <section class={s.group} aria-label={`${dimLabel(props.by, g().key)} files`}>
    <div class={s.groupHead}><strong>{dimLabel(props.by, g().key)}</strong>
      <span>{g().count == null ? 'File count not reported' : `${fmtNum(g().count)} ${g().count === 1 ? 'file' : 'files'}`}</span>
      <b>{tokenText(g().tokens)} <small>tokens</small></b></div>
    <div class={s.track} role="group" aria-label={`${dimLabel(props.by, g().key)} token shares`}>
      <div class={s.fill} style={{ width: `${width()}%` }}>
        <For each={g().files.filter(f => (f.tokens ?? 0) > 0)} keyed={f => f.id}>{f =>
          <V2HoverCard class={s.segment} style={{ 'flex-grow': f().tokens!, background: f().color }}
            label={`Open ${f().name} · ${fmtNum(f().tokens)} tokens`} onClick={() => props.open(f())}
            detail={<FileCard file={f()} group={g()} by={props.by} projectTokens={props.projectTotals.get(f().project)?.tokens}
              categoryTokens={props.categoryTotals.get(projectKind(f()))?.tokens} open={() => props.open(f())} />}>
            <span class={s.sr}>{f().name}</span>
          </V2HoverCard>}</For>
        <Show when={remainder() > 0}><span class={s.remainder} aria-hidden="true" style={{ 'flex-grow': remainder() }} /></Show>
      </div>
    </div>
    <div class={s.fileList}><For each={more() ? g().files : g().files.slice(0, 8)} keyed={f => f.id}>{f =>
      <button type="button" class={s.file} onClick={() => props.open(f())}>
        <i aria-hidden="true" style={{ background: f().color }} /><span>{f().name}</span><b>· {tokenText(f().tokens)}</b>
      </button>}</For>
      <Show when={g().files.length > 8}><button type="button" class={s.more} aria-expanded={more() ? 'true' : 'false'} onClick={() => setMore(!more())}>
        {more() ? 'Show fewer files' : `+${fmtNum(g().files.length - 8)} more`}</button></Show>
    </div>
    <Show when={unlisted() || remainder() > 0}><small class={s.note}>{unlisted() ? `${fmtNum(unlisted())} ${unlisted() === 1 ? 'file' : 'files'}` : 'Additional tokens'} without individual paths in this report{remainder() > 0 ? ` · ${fmtNum(remainder())} tokens` : ''}.</small></Show>
  </section>
}

export default function ContextMap(props: PanelProps) {
  const context = untrack(() => useContext(props.ctx))
  const [by, setBy] = createSignal<MapDimension>('kind'), [log, setLog] = createSignal(true)
  const [pick, setPick] = createSignal<{ scope: string; key: string }>()
  const choices = createMemo(() => [...props.ctx.filters().projects, ...props.ctx.filters().repos])
  const read = createMemo(() => {
    const selected = choices()
    return context.projectRows(node => report(node, selected))
  })
  const scope = () => JSON.stringify(choices())
  const allows = (key: string) => !choices().length || choices().some(choice => sameProject(key, choice))
  const rows = createMemo(() => (read().value ?? []).flatMap(r => r.rows).filter(r => allows(r.project)))
  const projects = createMemo(() => new Map([...totalsBy(rows(), r => r.project)].sort(([a, x], [b, y]) => ranked(x, y) || a.localeCompare(b))))
  const categories = createMemo(() => totalsBy(rows(), projectKind))
  const keys = createMemo(() => [...projects().keys()])
  const project = createMemo(() => {
    const current = pick()
    if (current?.scope === scope() && (!current.key || projects().has(current.key))) return current.key
    if (choices().length > 1) return all
    if (choices().length) return keys().find(k => sameProject(k, choices()[0])) ?? choices()[0]
    return keys().find(k => !k.startsWith('(')) ?? keys()[0] ?? all
  })
  const choose = (key: string) => setPick({ scope: scope(), key })
  const selected = (key: string) => project() === all || key === project()
  const files = createMemo(() => {
    const listed = (read().value ?? []).flatMap(r => r.files).filter(f => allows(f.project))
    const labels = instructionLabels(listed.map(f => f.path))
    return listed.sort((a, b) => a.project.localeCompare(b.project) || a.kind.localeCompare(b.kind) || ranked(a, b) || a.id.localeCompare(b.id))
      .map((f, index) => ({ ...f, name: labels.get(f.path) ?? f.name, color: fileColour(index) }))
  })
  const groups = createMemo(() => {
    const groups = new Map<string, Group>(), reported = new Set<string>()
    const get = (key: string) => {
      if (!groups.has(key)) groups.set(key, { key, ...total(), files: [], listedTokens: 0 })
      return groups.get(key)!
    }
    for (const r of rows()) if (selected(r.project)) { add(get(r[by()]), r); reported.add(r[by()]) }
    for (const f of files()) if (selected(f.project)) {
      const g = get(f[by()]); g.files.push(f); g.listedTokens += f.tokens ?? 0
      if (!reported.has(g.key)) add(g, f)
    }
    for (const g of groups.values()) g.files.sort((a, b) => ranked(a, b) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
    return [...groups.values()].sort((a, b) => ranked(a, b) || a.key.localeCompare(b.key))
  })
  const maximum = createMemo(() => groups().reduce((max, g) => Math.max(max, g.tokens ?? 0), 0))
  const breakdown = createMemo(() => policies.map(([name, color]) => {
    let tokens: number | null = 0
    for (const report of read().value ?? []) {
      if (!choices().length && !project() && report.policy.has(name)) { tokens += report.policy.get(name)!; continue }
      const inScope = report.rows.filter(r => allows(r.project) && selected(r.project))
      const matching = inScope.filter(r => r.policy === name)
      if (matching.some(r => r.tokens == null) || (name === 'Not sent' && !matching.length && !report.policy.has(name))) { tokens = null; break }
      tokens += matching.reduce((sum, r) => sum + (r.tokens ?? 0), 0)
    }
    return { name, color, tokens }
  }).filter(p => p.name !== 'Not reported' || p.tokens))
  const projectNames = createMemo(() => instructionLabels(keys()))
  const name = (key: string) => projectLabel(projectNames().get(key) || shortName(key))
  const open = (f: File) => openFile(props.ctx, f)?.run()
  return <States result={read} empty={props.def.empty} retry={context.retry}>
    <div class={s.map}>
      <div class={s.policies} aria-label="Estimated tokens by load policy"><For each={breakdown()} keyed={p => p.name}>{p =>
        <div class={s.policy}><i aria-hidden="true" style={{ background: `var(${p().color})` }} />
          <span>{p().name}</span><b>{tokenText(p().tokens)}</b></div>}</For></div>
      <div class={s.rail} role="group" aria-label="Projects">
        <button type="button" class={s.project} aria-pressed={!project() ? 'true' : 'false'} onClick={() => choose(all)}>All projects</button>
        <For each={keys().slice(0, 10)}>{key => <button type="button" class={s.project} aria-pressed={project() === key ? 'true' : 'false'} onClick={() => choose(key)}>
          {name(key)} <b>· {tokenText(projects().get(key)?.tokens)}</b></button>}</For>
        <Show when={keys().length > 10}><select aria-label="More projects" value={keys().slice(10).includes(project()) ? project() : ''}
          onChange={e => { if (e.currentTarget.value) choose(e.currentTarget.value) }}>
          <option value="">+{fmtNum(keys().length - 10)} projects</option>
          <For each={keys().slice(10)}>{key => <option value={key}>{name(key)} · {tokenText(projects().get(key)?.tokens)}</option>}</For>
        </select></Show>
      </div>
      <div class={s.toolbar}><Segmented label="Map by" options={dimensions} value={by()} onChange={d => setBy(d as MapDimension)} />
        <Segmented label="Bar scale" options={[{ id: 'log', label: 'Log' }, { id: 'linear', label: 'Linear' }]}
          value={log() ? 'log' : 'linear'} onChange={v => setLog(v === 'log')} /></div>
      <p class={s.note}><strong>{project() ? name(project()) : 'All projects'}</strong> · Estimated file tokens, not observed session load.
        {' '}{log() ? 'Bar lengths use a log scale; ' : 'Bar lengths are proportional; '}each color is one file’s token share within its bar. — means not reported.</p>
      <For each={groups()} keyed={g => JSON.stringify([project(), by(), g.key])} fallback={<p class={s.empty}>No context files reported for this selection.</p>}>{g =>
        <MapGroup group={g()} by={by()} maximum={maximum()} log={log()} projectTotals={projects()} categoryTotals={categories()} open={open} />}</For>
    </div>
  </States>
}
