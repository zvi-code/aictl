import { createMemo, createSignal, createUniqueId, For, Show, untrack } from 'solid-js'
import type { ContextLocal } from '../../data/contract.gen'
import { nodeName } from '../../data/nodeNames'
import { fmtN, fmtNum, stamp, stampSec } from '../../design/format'
import { InfoBadge, InfoCardHead, InfoCardShell, InfoFacts, InfoFooter, type BadgeTone } from '../../ui/InfoCard'
import { PanelState } from '../../ui/PanelState'
import { SeriesView } from '../kinds/Series'
import { States } from '../kinds/States'
import type { PanelProps, Row } from '../types'
import { V2HoverCard } from '../v2/V2Visuals'
import { field } from './aFields'
import { amount, instructionLabels as fileLabels, inventoryFiles, openFile, pathKey, records, sameProject,
  scopeLabel, shortName, text, useContext, type ContextNode } from './contextData'
import s from './Memory.module.css'

/** The other inventory panels keep tool-provided names except for these ambiguous filenames. */
export const instructionLabels = (paths: readonly string[]) =>
  fileLabels(paths.filter(path => /(?:^|[\\/])(?:skill\.md|copilot-instructions\.md)$/i.test(path)))

const kinds = {
  memory: ['Memory', 'purple'], instruction: ['Instruction', 'ok'], rule: ['Rule', 'ok'],
  model_pin: ['Model pin', 'warn'], restriction: ['Restriction', 'bad'], config: ['Config', 'neutral'],
} as const satisfies Record<string, readonly [string, BadgeTone]>
type Kind = keyof typeof kinds
const filters = [
  ['All', []], ['Memory', ['memory']], ['Instructions & Rules', ['instruction', 'rule']],
  ['Config & Model Pins', ['config', 'model_pin']], ['Restrictions', ['restriction']],
] as const satisfies readonly (readonly [string, readonly Kind[]])[]
const accepts = (index: number, kind: Kind) => !index || (filters[index][1] as readonly Kind[]).includes(kind)
const valueText = (value: unknown) => value == null ? '' : typeof value === 'string' ? value : JSON.stringify(value)

function legacyKind(row: Row, entry: boolean): Kind | undefined {
  const path = text(row.path ?? row.file).replace(/\\/g, '/').toLowerCase()
  const kind = text(row.kind).toLowerCase(), source = text(row.source_label ?? row.source).toLowerCase()
  const setting = text(row.setting)
  if (setting && /permission|restrict|deny|allowlist|sandbox|approval/i.test(setting)) return 'restriction'
  if (setting && /(?:^|[._-])model(?:$|[._-])/i.test(setting)) return 'model_pin'
  if (Object.hasOwn(kinds, kind)) return kind as Kind
  if (kind === 'rules' || /(?:^|\/)rules\/|\.rules\.md$/.test(path) || source.includes('rules')) return 'rule'
  if (kind === 'instructions' || /(?:^|\/)(?:agents|claude|copilot-instructions|skill)\.md$|\.instructions\.md$/.test(path) ||
      source.includes('instructions')) return 'instruction'
  if (/(?:^|\/)memor(?:y|ies)(?:\/|\.|$)/.test(path) || source.includes('memory')) return 'memory'
  if ((entry || !kind || /config|setting|policy|directive|other/.test(kind)) && /\.(?:json|txt)$/.test(path)) return 'config'
  if (entry) return 'memory'
}

function directives(node: ContextNode) {
  const rich = records((node.memory as Row | undefined)?.directives)
  const entries = records(node.memory?.entries), files = inventoryFiles(node)
  if (rich) {
    // Display paths can be privacy-masked. Link a masked path only when the inventory of this
    // node and tool already supplies exactly one corresponding file address.
    const masked = /<(?:user|host|url|email)>/i
    if (!rich.some(row => masked.test(text(row.path)))) return rich
    const addresses = new Map<string, Set<string>>()
    for (const row of [...(files ?? []), ...(entries ?? [])]) {
      const path = text(row.path ?? row.file), tool = text(row.tool)
      if (!path || !tool || masked.test(path)) continue
      const display = path.replace(/([/\\](?:users|home)[/\\])[^/\\\s]+/gi, '$1<user>')
        .replace(/^(\\\\|\/\/)[^/\\\s]+[/\\]/, '$1<host>/')
      const key = JSON.stringify([tool, pathKey(display)])
      if (!addresses.has(key)) addresses.set(key, new Set())
      addresses.get(key)!.add(path)
    }
    return rich.map(row => {
      if (!masked.test(text(row.path))) return row
      const matches = addresses.get(JSON.stringify([text(row.tool), pathKey(text(row.path))]))
      return { ...row, drawerPath: matches?.size === 1 ? [...matches][0] : '' }
    })
  }
  if (!entries && !files) return
  const byPath = new Map((entries ?? []).map(row => [pathKey(text(row.file)), row]))
  const seen = new Set<string>(), result: Row[] = []
  for (const file of files ?? []) {
    const key = pathKey(text(file.path)), entry = byPath.get(key)
    const row = { ...entry, ...file }, kind = legacyKind(row, !!entry)
    if (kind) { seen.add(key); result.push({ ...row, kind }) }
  }
  for (const [key, row] of byPath) if (!seen.has(key)) result.push({ ...row, path: row.file, kind: legacyKind(row, true) })
  return result
}

function describe(row: Row, choices: readonly string[]) {
  const kind = text(row.kind) as Kind
  if (!Object.hasOwn(kinds, kind)) return
  const path = text(row.path), key = pathKey(path), project = text(row.project)
  const tool = text(row.tool), setting = text(row.setting), value = valueText(row.value)
  const scope = scopeLabel(text(row.scope) || (text(row.source).includes('-user-memory') ? 'user' : '')), scoped = choices.length > 0
  const matches = choices.some(choice => key.startsWith(`${pathKey(choice)}/`) || sameProject(project, choice) ||
    (!project && !pathKey(choice).includes('/') && key.split('/').slice(0, -1).includes(pathKey(choice))))
  const inherited = ['Global', 'User', 'Parent dir', 'Env', 'Policy', 'Managed'].includes(scope)
  // A user-wide file can physically reside under the selected root without becoming project-local.
  const inside = typeof row.in_project === 'boolean' ? row.in_project : matches
  if (scoped && !inside && !matches && !inherited) return
  const local = scope === 'Project' || scope === 'Repo local'
  const origin = !scoped ? '' : inherited ? 'Inherited' : local && inside ? 'In project' : ''
  const file = scope !== 'Env' && !!path && !path.startsWith('registry:')
  const address = file ? text(row.drawerPath ?? path) : ''
  const name = text(row.name) || (file ? shortName(path) : setting) || kinds[kind][0]
  const summary = text(row.summary) || (setting ? `${setting}${value ? ` = ${value}` : ''}` : text(row.source_label))
  const node = nodeName(text(row.node_id)), mtime = amount(row.mtime)
  return { kind, path, project, scope, origin, tool, setting, value, file, address, name, summary, node, mtime,
    why: text(row.why), tokens: amount(row.tokens), lines: amount(row.lines),
    id: JSON.stringify([node, tool, path, kind, setting, name, summary, project, scope, value]) }
}
type Directive = NonNullable<ReturnType<typeof describe>> & { label: string }

function DirectiveCard(props: { row: Directive; open?: () => void }) {
  const r = () => props.row
  return <InfoCardShell tone={r().kind === 'restriction' ? 'error' : r().kind === 'model_pin' ? 'warning' : 'thinking'}>
    <InfoCardHead title={r().label} meta={<InfoBadge tone={kinds[r().kind][1]}>{kinds[r().kind][0]}</InfoBadge>} />
    <Show when={r().summary}><div>{r().summary}</div></Show>
    <InfoFacts rows={[
      { label: r().file ? 'path' : 'source', value: r().file ? r().path : r().scope === 'Env' ? 'Environment variable' : r().path || 'No file reported', mono: r().file },
      { label: 'scope', value: [r().origin, r().scope].filter(Boolean).join(' · ') },
      ...(r().project ? [{ label: 'project', value: r().project }] : []),
      { label: 'why', value: r().why || 'Listed in the tool inventory; activation was not reported.' },
      { label: 'tool', value: r().tool || 'Unreported' }, { label: 'node', value: r().node || 'Unreported' },
      { label: 'estimated_tokens', value: r().tokens == null ? '—' : fmtNum(r().tokens) },
      { label: 'lines', value: r().lines == null ? '—' : fmtNum(r().lines) },
      ...(r().mtime == null ? [] : [{ label: 'last_changed', value: stampSec(r().mtime) }]),
      ...(r().setting ? [{ label: 'setting', value: r().setting, mono: true }] : []),
      ...(r().value ? [{ label: 'value', value: r().value, mono: true }] : []),
    ]} />
    <InfoFooter><Show when={props.open} fallback={r().file ? 'The report does not identify a unique file address.' : 'No file backs this directive.'}>{open =>
      <button type="button" class={s.open} onClick={() => open()()}>Open file →</button>}</Show></InfoFooter>
  </InfoCardShell>
}

type Sample = ContextLocal['memory']['growth'][number]
const week = 7 * 86400
export default function Memory(props: PanelProps) {
  const context = untrack(() => useContext(props.ctx))
  const read = createMemo(() => context.projectRows(directives))
  const growth = createMemo(() => context.rows<Sample>('memory.growth'))
  const [filter, setFilter] = createSignal(0), [query, setQuery] = createSignal(''), [recent, setRecent] = createSignal(false)
  const [trend, setTrend] = createSignal(false), [expanded, setExpanded] = createSignal(''), [limit, setLimit] = createSignal(50)
  const trendId = createUniqueId()
  const list = createMemo(() => {
    const choices = [...props.ctx.filters().projects, ...props.ctx.filters().repos]
    const all = (read().value ?? []).flatMap(row => describe(row, choices) ?? [])
    const labels = fileLabels(all.filter(r => r.file).map(r => r.path))
    return [...new Map(all.map(r => [r.id, { ...r, label: r.file ? [labels.get(r.path) ?? r.name, r.setting].filter(Boolean).join(' · ') : r.name }])).values()]
      .sort((a, b) => Number(b.origin === 'In project') - Number(a.origin === 'In project') ||
        (b.mtime ?? -1) - (a.mtime ?? -1) || a.label.localeCompare(b.label))
  })
  const now = createMemo(() => { read(); return Date.now() / 1000 })
  const isRecent = (r: Directive) => r.mtime != null && r.mtime <= now() && r.mtime >= now() - week
  const found = createMemo(() => {
    const term = query().trim().toLowerCase()
    return list().filter(r => (!recent() || isRecent(r)) && (!term || [r.name, r.path, r.setting, r.value, r.summary, r.project,
      r.node, r.tool, r.scope, r.origin, kinds[r.kind][0]].some(v => v.toLowerCase().includes(term))))
  })
  const counts = createMemo(() => filters.map((_, i) => found().filter(r => accepts(i, r.kind)).length))
  const visible = createMemo(() => found().filter(r => accepts(filter(), r.kind)))
  const maxTokens = createMemo(() => visible().reduce((max, r) => Math.max(max, r.tokens ?? 0), 0))
  const axis = createMemo(() => [...new Set(growth().value?.map(row => row.ts))].sort((a, b) => a - b))
  const series = createMemo(() => {
    const samples = new Map<string, Map<number, number>>()
    for (const point of growth().value ?? []) {
      const label = nodeName(point.node_id) || 'Memory tokens'
      if (!samples.has(label)) samples.set(label, new Map())
      samples.get(label)!.set(point.ts, point.mem_tokens)
    }
    return [...samples].map(([label, points]) => ({ label, values: axis().map(ts => points.get(ts) ?? null) }))
  })
  return <Show when={read().state !== 'loading' || growth().state !== 'loading'} fallback={<PanelState state="loading" inline />}>
    <div class={s.explorer}>
      <div class={s.trend}>
        <button type="button" aria-expanded={trend() ? 'true' : 'false'} aria-controls={trendId} onClick={() => setTrend(!trend())}>
          <span>{trend() ? '▾' : '▸'} Growth trend</span>
          <small>{axis().length ? `${fmtNum(axis().length)} sample times · ${series().map(line => line.label).join(', ')}` : 'Memory file tokens over time'}</small>
        </button>
        <div id={trendId}><Show when={trend()}>
          <SeriesView panel={props} label="Agent memory growth" description="Estimated tokens in memory files at each sample. Missing observations are gaps." time namedControls
            columns={() => series().map(({ label }, i) => field(String(i), label, 'memory.growth_chart'))}
            source={() => growth().value?.length ? { ...growth(), value: Object.fromEntries(series().map(({ values }, i) => [i, values])) } : growth()}
            axis={() => ({ ...growth(), value: growth().value == null ? undefined : axis() })}
            retry={context.retry} empty="No memory growth samples." />
        </Show></div>
      </div>
      <States result={read} empty="No memory, rules or configuration directives were reported." retry={context.retry}>
        <p class={s.note}>Inspect what tools can read or apply. A file change does not identify who wrote it.</p>
        <div class={s.filters} role="group" aria-label="Directive kinds"><For each={filters}>{(f, i) =>
          <button type="button" class={s.pill} aria-pressed={filter() === i() ? 'true' : 'false'} onClick={() => { setFilter(i()); setLimit(50) }}>
            {f[0]} <b>{fmtN(counts()[i()])}</b></button>}</For></div>
        <div class={s.tools}><input type="search" aria-label="Search directives" placeholder="Search files, settings or rule text…"
          value={query()} onInput={e => { setQuery(e.currentTarget.value); setLimit(50) }} />
          <button type="button" class={s.pill} aria-pressed={recent() ? 'true' : 'false'} onClick={() => { setRecent(!recent()); setLimit(50) }}>
            <i class={s.dot} aria-hidden="true" />Recently changed (7d)</button>
        </div>
        <Show when={visible().length} fallback={<p class={s.empty}>No directives match this selection.</p>}>
          <div class={s.grid} role="list" aria-label="Effective directives">
            <div class={s.header} aria-hidden="true"><span>Kind</span><span>Directive / preview</span><span>Scope</span><span>Tokens</span><span>Node</span><span>Changed</span></div>
            <For each={visible().slice(0, limit())} keyed={r => r.id}>{r => {
              const open = () => openFile(props.ctx, r(), 'address')?.run()
              return <div role="listitem" class={s.item}>
                <V2HoverCard class={s.row} label={`${r().address ? 'Open' : 'Inspect'} ${r().label}`}
                  detail={<DirectiveCard row={r()} open={r().address ? open : undefined} />}
                  onClick={() => r().address ? open() : setExpanded(old => old === r().id ? '' : r().id)}>
                  <InfoBadge tone={kinds[r().kind][1]}>{kinds[r().kind][0]}</InfoBadge>
                  <div class={s.identity}><strong>{r().label}</strong>
                    <small>{r().summary || (r().address ? 'Open the file to inspect its contents.' : 'Inspect the reported directive.')}</small></div>
                  <div class={s.scope}><InfoBadge tone={r().origin === 'In project' ? 'accent' : 'neutral'}>{r().origin || r().scope}</InfoBadge>
                    <Show when={r().origin}><small>{r().scope}</small></Show></div>
                  <div class={s.weight}><span>{r().tokens == null ? '—' : fmtN(r().tokens)}</span>
                    <Show when={r().tokens != null && maxTokens() > 0}><i><i style={{ width: `${100 * r().tokens! / maxTokens()}%` }} /></i></Show></div>
                  <small class={s.node}>{r().node || '—'}</small>
                  <div class={s.changed}>{r().mtime == null ? '—' : stamp(r().mtime, true)}
                    <Show when={isRecent(r())}><small><i class={s.dot} />Recent</small></Show></div>
                </V2HoverCard>
                <Show when={!r().address && expanded() === r().id}><div class={s.inline}><DirectiveCard row={r()} /></div></Show>
              </div>
            }}</For>
          </div>
          <Show when={visible().length > limit()}><button type="button" class={s.more} onClick={() => setLimit(n => n + 50)}>
            Show more · {fmtNum(visible().length - limit())} remaining</button></Show>
        </Show>
      </States>
    </div>
  </Show>
}
