import { fleetRows, type FleetRow } from '../../../settings/FleetSettings'
import { isFileSource, labelOf, matches, plainValue, scopeLabel } from '../../../settings/model'
import { createMemo, createSignal, For, onCleanup, Show, untrack, type ParentProps } from 'solid-js'
import type { BoardCoverage, DetailBoardSettings, DetailContextAudit, DetailEffectiveModels, DetailHooksStatus, DetailOtelStatus, SettingsToolConfig, TopicConfigurationFile } from '../../../data/contract.gen'
import { nodeNameCell } from '../../../data/nodeNames'
import { fmtNum, stamp } from '../../../design/format'
import { nodePatch, toolPatch } from '../../../shell/links'
import { InfoBadge, InfoCardHead, InfoCardShell, InfoFacts } from '../../../ui/InfoCard'
import { VendorIcon } from '../../../ui/VendorIcon'
import { Evidence, ModelPin } from '../../../settings/config/Visuals'
import configStyle from '../../../settings/ConfigScreen.module.css'
import { Table } from '../../../ui/Table'
import type { Field } from '../../../ui/tableModel'
import { createResourceCache } from '../../../data/resource'
import { PanelState } from '../../../ui/PanelState'
import { isConfigSelected, isToolSelected } from '../../../data/toolScope'
import { detailPath, json } from '../../data'
import type { PanelProps, Read, Row } from '../../types'
import { Bars, bins, severityLabel, severityTone, StatStrip, usable } from '../Summary'
import { buildFindings, buildSettings } from './findings'
import { DataTable, detailRead, identity, rowsFrom, styles, text, toolName, useCached, View, type Entry } from './View'
import system from './system.module.css'

const auditCache = createResourceCache<string, DetailContextAudit>({
  load: (path, signal) => json(path, { signal }),
})

function useSources(ctx: PanelProps['ctx']) {
  const [poll, setPoll] = createSignal(0)
  const local = () => ctx.scope() === 'local'
  const project = () => ctx.filters().projects.length === 1 && !ctx.filters().repos.length ? ctx.filters().projects[0] : 'all'
  const path = createMemo(() => {
    if (!local()) return
    const query = new URLSearchParams({ nowait: '1' })
    if (project() !== 'all') query.set('project', project())
    return `/api/context-audit?${query}`
  })
  const audit = useCached(auditCache, path, () => poll() + ctx.revision())
  const hooks = ctx.detail<DetailHooksStatus>(() => local() ? '/api/hooks-status' : undefined)
  const otel = ctx.detail<DetailOtelStatus>(() => local() ? '/api/otel-status' : undefined)
  const effective = ctx.detail<DetailEffectiveModels>(() => local() ? '/api/effective-models' : undefined)
  const progress = () => {
    const value = audit()?.data
    return value && 'status' in value && value.status === 'scanning' ? value : undefined
  }
  // Shared audit reads keep one poll active, even if both panels are visible.
  const advance = () => { if (!ctx.paused()) setPoll(n => n + 1) }
  const results = () => {
    const value = audit()?.data
    return {
      audit: value && 'findings' in value ? value : undefined,
      hooks: hooks()?.data, otel: otel()?.data, effective: effective()?.data,
    }
  }
  const state = (hasValues: boolean): Read => {
    if (!local()) return { state: 'unavailable', message: 'Local settings are not available from this source.' }
    const r = results()
    const reads = [detailRead(audit(), r.audit, ctx.paused()), detailRead(hooks(), r.hooks, ctx.paused()),
      detailRead(otel(), r.otel, ctx.paused()), detailRead(effective(), r.effective, ctx.paused())]
    const problem = reads.find(read => read.state === 'error' || read.state === 'unavailable')
    const pending = progress() || reads.some(read => read.state === 'loading')
    const partial = r.audit?.incomplete?.length || r.audit?.failed_steps?.length
    if (hasValues || r.audit || r.effective || r.hooks || r.otel) {
      if (problem || pending || partial || reads.some(read => read.state === 'stale')) {
        return { state: 'stale', message: 'Not all settings sources are current or available.' }
      }
      return { state: hasValues ? 'ready' : 'empty' }
    }
    if (pending) return { state: 'loading', message: progress() ? `Reading the settings: ${progress()?.step}` : undefined }
    return problem ?? { state: 'unavailable' }
  }
  return { results, state, progress, advance }
}

function ScanProgress(props: { scan: ReturnType<typeof useSources> }) {
  return <Show when={props.scan.progress()}>{progress => <Poll step={progress().step} advance={props.scan.advance} />}</Show>
}

function Poll(props: { step: string; advance: () => void }) {
  // The detail resource cancels in-flight reads when the panel hides.
  const [enabled, setEnabled] = createSignal(true)
  let attempts = 0
  const timer = setInterval(() => {
    if (++attempts < 120) props.advance()
    else { clearInterval(timer); setEnabled(false) }
  }, 1000)
  onCleanup(() => clearInterval(timer))
  return <PanelState state={enabled() ? 'loading' : 'error'} inline
    message={enabled() ? `Reading the settings: ${props.step}` : `The scan has not finished: ${props.step}`} />
}

export function Findings(props: PanelProps) {
  const { ctx, def } = untrack(() => props)
  const scan = useSources(ctx)
  const data = createMemo(() => buildFindings({ ...scan.results(), tools: ctx.tools() }))
  const result = () => scan.state(Boolean(data().length))
  const reported = () => usable(result()) && (data().length || result().state === 'empty') ? data() : undefined
  const severity = createMemo(() => reported() && bins(reported()!.map(row => row.severity), severityLabel, severityTone))
  const groups = createMemo(() => {
    const grouped = new Map<string, ReturnType<typeof data>>()
    for (const item of data()) {
      const list = grouped.get(item.what)
      if (list) list.push(item)
      else grouped.set(item.what, [item])
    }
    return [...grouped.entries()]
  })
  const [open, setOpen] = createSignal(new Set<string>())
  const rows = createMemo(() => rowsFrom(groups().flatMap(([what, items]) => items.length < 3 || open().has(what)
    ? items.length < 3 ? items : [{ id: identity('group', what), what, effect: `${items.length} places`, fix: 'Fold places', group: true }, ...items]
    : [{ id: identity('group', what), what, effect: `${items.length} places`, fix: `Show ${items.length} places`, group: true }]) as Row[],
  row => String(row.id)))
  const toggle = (what: string) => setOpen(current => {
    const next = new Set(current)
    if (next.has(what)) next.delete(what)
    else next.add(what)
    return next
  })
  const apply = ({ row }: Entry) => {
    if (row.group && typeof row.what === 'string') { toggle(row.what); return }
    const command = text(row.command), action = text(row.action), path = text(row.path)
    if (command && action) {
      ctx.runCommand({ title: String(row.fix), lead: String(row.lead), command, action, done: String(row.done) })
    } else if (path) ctx.openDetail({ type: 'file', path, line: typeof row.line === 'number' && row.line > 0 ? row.line : undefined })
  }
  return <div class={styles.stack}>
    <StatStrip label="Findings summary" items={[{ label: 'Open findings', value: reported()?.length }]} />
    <Bars label="Findings by severity" items={severity()} max={reported()?.length} />
    <ScanProgress scan={scan} />
    <Show when={ctx.scope() === 'local'}>
      <div class={styles.actions}><button type="button" onClick={() => ctx.openDetail({ type: 'hidden' })}>See every source</button></div>
    </Show>
    <View result={result} retry={ctx.refresh} empty={def.empty} reserveStaleSpace>
      <Show when={rows().length}><DataTable ctx={ctx} label={def.title} columns={def.columns} rows={rows()} action={{
        label: ({ row }) => row.group || row.command || row.path ? String(row.fix) : '',
        run: apply,
      }} /></Show>
      <Show when={scan.results().audit?.incomplete?.length}><p class={styles.note}>
        The scan did not finish these steps: {scan.results().audit?.incomplete.join(', ')}.</p></Show>
      <Show when={scan.results().audit?.failed_steps?.length}><p class={styles.note}>
        The scan could not read some sources.</p></Show>
    </View>
  </div>
}

/**
 * Values in force. This node reads its own settings audit and effective models; another scope shows what each node
 * last published of its tools' settings (settings_publication.py), every row naming its node.
 */
export function Settings(props: PanelProps) {
  return <Show when={props.ctx.scope() === 'local'} fallback={<PublishedSettings {...props} />}><LocalSettings {...props} /></Show>
}

function settingState(row: FleetRow) {
  const setting = row.setting
  if (setting?.risky) return { label: 'Risky', tone: 'warning' }
  if (setting?.state === 'default' || setting?.scope === 'default') return { label: 'Default', tone: 'quiet' }
  if (setting?.unset || setting?.state === 'not-set') return { label: 'Not set', tone: 'faint' }
  if (setting?.state === 'detected') return { label: 'Detected', tone: 'quiet' }
  if (setting?.state === 'app-state') return { label: 'App state', tone: 'quiet' }
  if (row.env?.set || setting?.set || setting?.state?.startsWith('set-')) return { label: 'Set', tone: 'accent' }
  return { label: row.state, tone: 'quiet' }
}

function SummaryCounts(props: { label: string; counts: readonly [string, number][] }) {
  return <dl class={system.counts} aria-label={props.label}><For each={props.counts} keyed={item => item[0]}>{item =>
    <div><dt>{item()[0]}</dt><dd>{fmtNum(item()[1])}</dd></div>}</For></dl>
}

function posture(cfg: SettingsToolConfig, node: string, extra?: { model?: string; reported: number }) {
  const rows = cfg.sections?.flatMap(section => section.rows.filter(r => r.set !== false && r.scope !== 'default' &&
    !['default', 'not-set', 'app-state', 'detected'].includes(r.state ?? ''))) ?? []
  const key = (s: string) => s.replace(/[^a-z0-9]/gi, '').toLowerCase()
  const enabled = cfg.otel?.enabled ?? rows.find(r => ['otelenabled', 'telemetryenabled', 'enabletelemetry'].includes(key(r.key)))?.value
  const thinking = rows.filter(r => /effort|thinkingmode|thinkingbudget|alwaysthinkingenabled/.test(key(r.key)))
    .map(r => `${r.label || r.key}: ${plainValue(r.value)}`).join(' · ')
  const pin = cfg.model || extra?.model || rows.find(r => ['model', 'pinnedmodel', 'defaultmodel'].includes(key(r.key)))?.value
  return { tool: cfg.tool, node, count: cfg.sections ? rows.length : extra?.reported,
    countLabel: cfg.sections ? 'configured settings' : 'reported setting groups',
    otel: enabled == null ? '—' : plainValue(enabled), thinking: thinking || '—', model: typeof pin === 'string' ? pin : undefined,
    risk: cfg.sections ? rows.filter(r => r.danger === true).length : undefined }
}

function PostureGrid(p: { items: ReturnType<typeof posture>[] }) {
  return <div class={configStyle.summaryGrid} aria-label="Effective tool settings"><For each={p.items}>{v =>
    <Evidence heading={labelOf(v.tool)} tool={v.tool} class={configStyle.summaryCard} facts={[
      { label: 'Node', value: v.node }, { label: 'OTel', value: v.otel }, { label: 'Thinking', value: v.thinking },
      { label: 'Model', value: v.model || 'Not reported' }, { label: 'Risky settings', value: v.risk ?? 'Not reported' },
    ]}><strong><VendorIcon tool={v.tool} />{labelOf(v.tool)}</strong><small>{v.node} · {fmtNum(v.count)} {v.countLabel}</small>
      <div class={configStyle.chips}><InfoBadge tone={v.otel === 'On' ? 'ok' : 'neutral'}>OTel: {v.otel}</InfoBadge>
        <InfoBadge><span class={configStyle.preview}>Thinking: {v.thinking}</span></InfoBadge>
        <InfoBadge>Model: {v.model ? <ModelPin model={v.model} /> : '—'}</InfoBadge>
        <InfoBadge tone={v.risk ? 'warn' : 'neutral'}>Risky: {v.risk ?? '—'}</InfoBadge></div>
    </Evidence>}</For></div>
}

function RawSettings(p: ParentProps<{ count: number }>) {
  const [open, setOpen] = createSignal(false)
  return <details class={system.publications} onToggle={e => setOpen(e.currentTarget.open)}>
    <summary>Inspect all {fmtNum(p.count)} raw settings</summary><Show when={open()}>{p.children}</Show>
  </details>
}

function OpenConfiguration(p: { ctx: PanelProps['ctx'] }) {
  return <div class={styles.actions}><button type="button" onClick={() => p.ctx.navigate({ screen: 'settings' })}>Open full Configuration view →</button></div>
}

function PublishedSettings(props: PanelProps) {
  const ctx = untrack(() => props.ctx)
  const detail = ctx.detail<DetailBoardSettings>(() => detailPath(ctx, '/api/board/settings'))
  const nodes = () => detail()?.data?.nodes
  const rows = createMemo(() => fleetRows(nodes(), props.ctx.tools()))
  const cards = createMemo(() => (nodes() ?? []).flatMap(n => n.tool_configs.filter(cfg => isConfigSelected(cfg, props.ctx.tools()))
    .map(cfg => posture(cfg, n.node_id))))
  const [query, setQuery] = createSignal('')
  const [selected, setSelected] = createSignal<string>()
  const shown = createMemo(() => rows().filter(row => matches(query(), row.node, row.toolLabel, row.tool, row.label,
    row.key, row.value, row.where, row.source, row.state)))
  const choice = createMemo(() => shown().find(row => row.id === selected()))
  const source = (row: FleetRow) => row.env?.name ?? row.source
  const facts = (row: FleetRow) => <InfoFacts rows={[
    { label: 'Key', value: row.key, mono: true }, { label: 'Value', value: row.setting ? plainValue(row.setting.value) : row.value },
    { label: 'State', value: row.state },
    { label: 'Set in', value: row.where }, ...(source(row) ? [{ label: 'Source', value: source(row), mono: true }] : []),
    ...(row.line ? [{ label: 'Line', value: String(row.line) }] : []),
    ...(row.setting?.note || row.env?.description ? [{ label: 'Note', value: row.setting?.note || row.env?.description }] : []),
    ...(row.env?.persisted ?? []).map(origin => ({ label: 'Set by', value: origin.origin, mono: true })),
  ]} />
  const openFile = (row: FleetRow) => {
    if (isFileSource(row.source)) props.ctx.openDetail({ type: 'file', path: row.source, line: row.line,
      record: JSON.stringify([row.node, row.source]) })
  }
  const fields: Field<FleetRow>[] = [
    { id: 'node', label: 'Node', ...nodeNameCell<FleetRow>(row => row.node),
      action: { label: row => props.ctx.scope() === 'fleet' && row.node !== 'legacy' ? `Show node ${row.node}` : undefined,
        run: row => props.ctx.navigate(nodePatch(row.node)) } },
    { id: 'tool', label: 'Tool', read: row => row.toolLabel, action: { label: row => `Show ${row.toolLabel} on the board`,
      run: row => props.ctx.navigate(toolPatch(row.tool)) } },
    { id: 'setting', label: 'Setting', read: row => row.label, hint: row => row.key,
      action: { label: row => `Inspect ${row.label} of node ${row.node}`, run: row => setSelected(id => id === row.id ? undefined : row.id) } },
    { id: 'value', label: 'Value', read: row => row.value },
    { id: 'state', label: 'State', read: row => settingState(row).label, hint: row => row.state,
      render: row => <span class={system.pill} data-tone={settingState(row).tone}>{settingState(row).label}</span> },
    { id: 'where', label: 'Set in', read: row => row.where, hint: source,
      action: { label: row => isFileSource(row.source) ? `Open ${row.source}` : undefined, run: openFile } },
  ]
  return <div class={`${styles.stack} ${system.settingsPanel}`} data-fleet-settings>
    <OpenConfiguration ctx={ctx} />
    <View result={() => detailRead(detail(), nodes(), props.ctx.paused())} retry={detail.retry} empty="No node has published settings yet.">
      <PostureGrid items={cards()} />
      <RawSettings count={rows().length}>
        <For each={nodes()}>{node => <p>
          <strong>{node.node_id}</strong> · Published {stamp(node.published_at, true)}
          <span>{node.project_path}</span>
        </p>}</For>
      <input class={system.search} type="search" aria-label="Find a node, tool, setting, value or file"
        placeholder="Find a setting, tool or source" value={query()} onInput={event => setQuery(event.currentTarget.value)} />
      <Table label="Settings of every node" tableId="overview-published-settings" rows={shown()} rowId={row => row.id} fields={fields} pageSize={6} />
      <Show when={choice()}>{row => <section aria-label={`Setting ${row().label}`} data-fleet-setting={row().key}>
        <InfoCardShell><InfoCardHead title={row().label} meta={`${row().toolLabel} · ${row().node}`} />
          {facts(row())}
          <Show when={row().setting?.chain.length}><Table label={`Where ${row().label} is set`}
            rows={row().setting!.chain.map((layer, index) => ({ ...layer, index }))} rowId={layer => String(layer.index)} pageSize={4}
            fields={[
              { id: 'scope', label: 'Scope', read: layer => scopeLabel(layer.scope, row().scopes) },
              { id: 'value', label: 'Value', read: layer => plainValue(layer.value) },
              { id: 'source', label: 'Source', read: layer => layer.source },
              { id: 'wins', label: 'In force', read: layer => row().setting?.wins === layer.index ? 'Yes' : 'No' },
            ]} /></Show>
        </InfoCardShell>
      </section>}</Show>
      </RawSettings>
    </View>
  </div>
}

function LocalSettings(props: PanelProps) {
  const ctx = untrack(() => props.ctx)
  const scan = useSources(ctx)
  const tools = createMemo(() => [...new Set([...(ctx.board('options')?.tools ?? []).map(tool => tool.id),
    ...(ctx.board('sources') ?? []).map(source => source.tool),
    ...Object.keys(scan.results().effective ?? {}),
    ...Object.keys(scan.results().hooks?.tools ?? {}),
  ])].filter(id => id !== 'error' && isToolSelected(id, ctx.tools())))
  const settings = createMemo(() => buildSettings({ ...scan.results(), toolIds: tools() }))
  const rows = createMemo(() => rowsFrom(settings().rows.filter(row => tools().some(id => row.values[id])),
    row => identity(row.label)))
  const result = () => scan.state(Boolean(rows().length))
  const reported = () => usable(result()) && (rows().length || result().state === 'empty') ? rows() : undefined
  const byTool = createMemo(() => reported() && tools().map(id => ({
    id, label: toolName(ctx, id), value: reported()!.filter(({ row }) => row.values?.[id] != null).length,
  })).filter(item => item.value > 0).sort((a, b) => b.value - a.value || a.id.localeCompare(b.id)))
  const cards = createMemo(() => {
    const configs = (ctx.read({ topic: 'configuration.file', entity: 'current' }).value as TopicConfigurationFile | undefined)?.tool_configs ?? []
    const ids = new Set([...(byTool() ?? []).map(t => t.id), ...configs.filter(cfg => isConfigSelected(cfg, ctx.tools())).map(cfg => cfg.tool)])
    return [...ids].map(id => posture(configs.find(c => c.tool === id) ?? { tool: id }, 'This node', {
      model: scan.results().effective?.[id]?.value ?? undefined, reported: byTool()?.find(t => t.id === id)?.value ?? 0 }))
  })
  const [query, search] = createSignal('')
  const shown = createMemo(() => rows().filter(({ row }) => matches(query(), String(row.label),
    ...tools().flatMap(id => [id, toolName(ctx, id), row.values[id]?.v, row.values[id]?.path]))))
  const [selected, setSelected] = createSignal<string>()
  const active = createMemo(() => settings().rows.find(row => identity(row.label) === selected()))
  const fields = createMemo(() => tools().map(id => {
    const value = (entry: Entry) => settings().rows.find(item => item.label === entry.row.label)?.values[id]
    return { id, label: toolName(ctx, id), read: (entry: Entry) => value(entry)?.v,
      hint: (entry: Entry) => [value(entry)?.v, value(entry)?.sub, value(entry)?.path, value(entry)?.line, value(entry)?.title].filter(Boolean).join(' · ') }
  }))
  return <div class={styles.stack}>
    <OpenConfiguration ctx={ctx} /><PostureGrid items={cards()} />
    <ScanProgress scan={scan} />
    <View result={result} retry={ctx.refresh} empty={props.def.empty} reserveStaleSpace>
      <Show when={settings().note}><p class={styles.note}>{settings().note}</p></Show>
      <RawSettings count={rows().length}>
      <input class={system.search} type="search" aria-label="Search raw settings" placeholder="Find a setting, tool or source" value={query()}
        onInput={e => search(e.currentTarget.value)} />
      <Show when={active()}>{row => <div class={styles.actions} role="group" aria-label="Setting sources">
        <For each={tools().filter(id => row().values[id]?.path)}>{id =>
          <button type="button" onClick={() => {
            const value = row().values[id]
            if (value?.path) ctx.openDetail({ type: 'file', path: value.path, line: value.line ?? undefined })
          }}>Open {toolName(ctx, id)} setting source</button>}
        </For>
      </div>}</Show>
      <Show when={rows().length}>
        <DataTable ctx={ctx} label={props.def.title} columns={props.def.columns} fields={fields()} rows={shown()} action={{
          label: ({ row }) => tools().some(id => settings().rows.find(item => item.label === row.label)?.values[id]?.path)
            ? `Sources for ${row.label}` : '',
          run: ({ id }) => setSelected(value => value === id ? undefined : id),
        }} />
      </Show>
      </RawSettings>
    </View>
  </div>
}

type CoverageRow = BoardCoverage['rows'][number]
const stateMarks: Record<string, string> = {
  exact: '✓', estimate: '≈', estimated: '≈', partial: '◐', 'totals only': 'Σ', 'no data': '○', 'not reported': '–', 'not checked': '?',
}
/** A coverage state as one short marked word, the same in every cell and in the legend. */
export const coverageWord = (state: string) => {
  const mark = stateMarks[state.toLowerCase()]
  return mark ? `${mark} ${state}` : state
}
const isExact = (state: string | undefined) => state?.toLowerCase() === 'exact'
const coverageTone = (state: string) => ({
  exact: 'ok', estimate: 'accent', estimated: 'accent', partial: 'warning', 'totals only': 'accent', 'not reported': 'faint',
})[state.toLowerCase()] ?? 'quiet'

/**
 * Coverage rows for the selected tools: the rows where some tool is not exact stay rows; the rows exact for
 * every tool fold into one count. The legend gives each state's reason once, in the order states first appear.
 */
export function coverageView(rows: readonly CoverageRow[], tools: readonly string[]) {
  const exact = rows.filter(row => tools.length > 0 && tools.every(tool => isExact(row.cells[tool]?.state)))
  const differing = rows.filter(row => !exact.includes(row))
  const legend = new Map<string, string>()
  for (const row of [...differing, ...exact]) {
    for (const tool of tools) {
      const cell = row.cells[tool]
      if (cell?.state && !legend.has(cell.state)) legend.set(cell.state, cell.why)
    }
  }
  return { exact, differing, legend: [...legend].map(([state, why]) => ({ state, word: coverageWord(state), why })) }
}

export function Coverage(props: PanelProps) {
  const result = () => props.ctx.read(props.def.sources[0])
  const options = () => props.ctx.board('options')?.tools
  const tools = createMemo(() => (options() ?? []).filter(tool => isToolSelected(tool.id, props.ctx.tools())))
  const coverage = () => props.ctx.board('coverage')
  const view = createMemo(() => coverageView(coverage()?.rows ?? [], tools().map(tool => tool.id)))
  const [unfolded, setUnfolded] = createSignal(false)
  const rows = createMemo(() => rowsFrom(unfolded() ? [...view().differing, ...view().exact] : view().differing, row => identity(row.key)))
  const byKey = createMemo(() => new Map((coverage()?.rows ?? []).map(row => [row.key, row.cells])))
  const fields = createMemo(() => tools().map(tool => {
    const cell = ({ row }: Entry) => byKey().get(String(row.key))?.[tool.id]
    return {
      id: tool.id, label: tool.label ?? toolName(props.ctx, tool.id),
      read: (entry: Entry) => { const value = cell(entry); return value?.state ? coverageWord(value.state) : undefined },
      hint: (entry: Entry) => { const value = cell(entry); return value ? `${value.state}: ${value.why}` : undefined },
      render: (entry: Entry) => <span class={system.pill} data-tone={coverageTone(cell(entry)!.state)}
        aria-hidden="true">{coverageWord(cell(entry)!.state)}</span>,
    }
  }))
  const state = (): Read => {
    const read = result()
    if (read.state !== 'ready') return read
    if (!options()) return { state: 'unavailable' }
    return tools().length ? read : { state: 'empty' }
  }
  const reported = () => usable(state()) && Array.isArray(coverage()?.rows) && Array.isArray(options())
  const exactCount = () => view().exact.length
  return <div class={`${styles.stack} ${system.coveragePanel}`}>
    <Show when={reported()}><SummaryCounts label="Coverage summary" counts={[
      ['Data types', coverage()!.rows.length], ['Exact for every selected tool', exactCount()],
      ['Differ between tools or not exact', view().differing.length],
    ]} /></Show>
    <View result={state} retry={props.ctx.refresh} empty={props.def.empty}>
    <p class={styles.note}>{props.ctx.scope() === 'local'
      ? 'What aictl can collect for each tool, and how exact it is.'
      : 'Collection capabilities are global. Records apply to the selected node scope.'} Cost is a list-price estimate.</p>
    <Show when={exactCount()}>
      <div class={styles.actions}>
        <button type="button" aria-expanded={unfolded() ? 'true' : 'false'} onClick={() => setUnfolded(value => !value)}>
          {unfolded() ? `Fold the ${exactCount()} data types exact for every tool`
            : `${exactCount()} data ${exactCount() === 1 ? 'type' : 'types'} exact for every tool: show`}
        </button>
        <span class={`${styles.note} ${styles.foldList}`} title={view().exact.map(row => row.label).join(', ')}>{view().exact.map(row => row.label).join(', ')}</span>
      </div>
    </Show>
    <Show when={rows().length}>
      <DataTable ctx={props.ctx} label={props.def.title} columns={props.def.columns} fields={fields()} rows={rows()} pageSize={8} />
    </Show>
    <Show when={view().legend.length}>
      <dl class={system.coverageLegend} aria-label="What each state means">
        <For each={view().legend}>{item => <div><dt><span class={system.pill} data-tone={coverageTone(item.state)}>{item.word}</span></dt><dd>{item.why}</dd></div>}</For>
      </dl>
    </Show>
    <For each={coverage()?.notes?.filter(note => tools().some(tool => tool.id === note.tool))}>
      {note => <p class={styles.note}>{note.text}</p>}
    </For>
    </View>
  </div>
}
