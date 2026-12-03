import { createMemo, createSignal, For, Show, untrack } from 'solid-js'
import type { ConfigLayer, ConfigProject, LayerGroup, LayerItem, ProjectConfig, V2QueryParams } from '../../data/v2'
import { fmtN, fmtNum } from '../../design/format'
import type { PanelContext } from '../../panels/types'
import { V2SegmentedBar, V2StateBanner } from '../../panels/v2/V2Visuals'
import { InfoBadge, InfoCardHead, InfoFacts } from '../../ui/InfoCard'
import { Tooltip } from '../../ui/Tooltip'
import { FileCard } from './GlobalView'
import { configPathKey, display, fileDetail, fileName, known, layerLabel, onOff, readConfig } from './model'
import { ConfigResult, Evidence, Incremental, ModelPin, TokenWeight, ToolChip } from './Visuals'
import s from '../ConfigScreen.module.css'

const groups: [LayerGroup, string][] = [['prompts', 'Prompts & Instructions'], ['rules', 'Rules'], ['skills', 'Skills'],
  ['custom_agents', 'Custom Agents'], ['memory', 'Memory'], ['commands', 'Commands'], ['hooks', 'Hooks'], ['mcp_servers', 'MCP'],
  ['model_pins', 'Model Pins'], ['restrictions', 'Restrictions'], ['settings', 'Settings'], ['config_files', 'Config files']]
const categories = ['instructions', 'rules', 'skills', 'agents', 'memory', 'commands', 'hooks', 'config', 'hidden'] as const
export function ProjectStackView(p: { ctx: PanelContext; projects: ConfigProject[]; params: V2QueryParams }) {
  const [query, search] = createSignal(''), [picked, select] = createSignal('')
  const ordered = createMemo(() => [...p.projects].sort((a, b) => b.sessions_in_window - a.sessions_in_window ||
    b.active_sessions_30d - a.active_sessions_30d || a.project.localeCompare(b.project)))
  const matches = createMemo(() => ordered().filter(v => [v.project, v.short_name, ...v.nodes, ...v.repositories]
    .some(w => w.toLowerCase().includes(query().trim().toLowerCase()))))
  const selected = createMemo(() => matches().find(v => v.project === picked()) ??
    matches().find(v => p.ctx.filters().projects.some(path => configPathKey(path) === configPathKey(v.project))) ??
    matches().find(v => v.total_files > 0) ?? matches()[0])
  const stack = untrack(() => readConfig(p.ctx, 'project', () => selected() && { ...p.params, project: selected()!.project }))
  return <section class={s.stack}><div class={s.sectionHead}><h2>By Project</h2><span>Configuration in precedence order</span></div>
    <div class={s.projectLayout}>
      <aside class={s.picker} aria-label="Select a project"><div class={s.controls}><input type="search" aria-label="Search projects" placeholder="Find a project or node"
        value={query()} onInput={e => search(e.currentTarget.value)} /></div>
        <div class={s.projectChoices}><Incremental items={matches()}>{v => <Tooltip class={s.projectChoice}
          label={`Select ${v.project}`} pressed={v.project === selected()?.project} onClick={() => select(v.project)}
          detail={() => <><InfoCardHead title={v.short_name || v.project} /><InfoFacts rows={[{ label: 'Path', value: v.project, mono: true }]} /></>}>
          <strong>{v.short_name || v.project}</strong><small>{v.project}</small><div class={s.chips}>
            <For each={v.nodes}>{n => <InfoBadge>{n}</InfoBadge>}</For><For each={v.tools}>{t => <ToolChip id={t} />}</For></div>
          <div class={s.row}><b>{fmtN(v.total_tokens)} tokens</b> · {fmtNum(v.total_files)} files</div>
          <Show when={v.total_files > 0}><div class={s.chips}><For each={categories.filter(k => v.counts[k] > 0)}>
            {k => <span class={s.tag}>{fmtNum(v.counts[k])} {k}</span>}</For></div></Show>
          <Show when={v.recent_changes_7d > 0}><InfoBadge tone="warn">{fmtNum(v.recent_changes_7d)} recent changes</InfoBadge></Show>
        </Tooltip>}</Incremental></div>
      </aside>
      <Show when={selected()} fallback={<V2StateBanner state="empty" message="No matching projects." />}>
        <div class={s.stack}><ConfigResult view="governance.project" read={stack}>{data =>
          <Stack ctx={p.ctx} data={data()} />}</ConfigResult></div>
      </Show>
    </div>
  </section>
}

function Effective(p: { ctx: PanelContext; data: ProjectConfig }) {
  const summary = () => p.data.effective_summary
  const [showFiles, setFiles] = createSignal(false)
  const max = createMemo(() => summary().recently_modified.reduce((n, f) => Math.max(n, f.tokens ?? 0), 0))
  return <section class={s.effective}><h3>Effective configuration</h3><small>{p.data.project}</small>
    <p>File token totals across the reporting nodes, not tokens used by a session.</p>
    <V2SegmentedBar segments={[
      { id: 'always', label: 'Always loaded', value: summary().always_loaded_tokens, color: 'var(--color-chart-1)' },
      { id: 'demand', label: 'On demand', value: summary().on_demand_tokens, color: 'var(--color-chart-3)' },
    ]} />
    <Show when={summary().model_pins.length}><div class={s.chips}><b>Effective model pins</b><For each={summary().model_pins}>{pin =>
      <Evidence heading={pin.key} tool={pin.tool} class={s.tag} facts={[{ label: 'Node', value: pin.node_id },
        { label: 'Scope', value: pin.scope }, { label: 'Source', value: pin.path || 'Not reported', mono: true }]}>
        <ModelPin model={display(pin.value)} /></Evidence>}</For></div></Show>
    <div class={s.chips}><For each={summary().posture}>{v => <Evidence heading="Tool configuration" class={s.setting} tool={v.tool}
      facts={[{ label: 'Node', value: v.node_id }, { label: 'Source workspace', value: v.project_path || 'Not reported' },
        { label: 'Model', value: known(v.pinned_model) ?? 'Not reported' }, { label: 'OTel endpoint', value: known(v.otel_endpoint) ?? 'Not reported' },
        { label: 'OTel protocol', value: known(v.otel_protocol) ?? 'Not reported' }, { label: 'Thinking', value: known(v.thinking_mode) ?? 'Not reported' },
        { label: 'Permissions', value: known(v.autonomy_permissions) ?? 'Not reported' }, { label: 'Subagents', value: known(v.subagents) ?? 'Not reported' }]}>
      <ToolChip id={v.tool} /><small>{v.node_id} · OTel: {onOff(v.otel_enabled)}</small>
      <InfoBadge tone={v.coverage === 'project_snapshot' ? 'accent' : 'neutral'}>{v.coverage === 'project_snapshot' ? 'Project snapshot' : 'Inherited only'}</InfoBadge>
    </Evidence>}</For></div>
    <Show when={summary().recently_modified_count}><button type="button" class={s.warnButton} aria-expanded={showFiles() ? 'true' : 'false'}
      onClick={() => setFiles(v => !v)}>{fmtNum(summary().recently_modified_count)} recently modified files · 7 days</button>
      <Show when={showFiles()}><div class={s.fileGrid}><Incremental items={summary().recently_modified}>{f =>
        <FileCard ctx={p.ctx} file={f} max={max()} />}</Incremental></div></Show>
    </Show>
  </section>
}

type ListedItem = { group: LayerGroup; label: string; item: LayerItem }
function list(layer: ConfigLayer, kind: string): ListedItem[] {
  return groups.flatMap(([group, label]) => kind === 'all' || group === kind ? layer[group].map(item => ({ group, label, item })) : [])
}
function Stack(p: { ctx: PanelContext; data: ProjectConfig }) {
  const [kind, choose] = createSignal('all')
  const bands = (layers: ConfigLayer[]) => layers.map(l => ({ name: l.layer, items: list(l, kind()) })).filter(b => b.items.length)
  const primary = createMemo(() => bands(p.data.layers)), other = createMemo(() => bands(p.data.other_layers))
  return <><Effective ctx={p.ctx} data={p.data} />
    <section class={s.stack} aria-label="Layer precedence"><div class={s.sectionHead}><h3>Layer precedence</h3><span>Lowest to highest precedence</span></div>
      <div class={s.filters} role="group" aria-label="Layer categories"><For each={[['all', 'All'], ...groups]}>{g =>
        <button type="button" aria-pressed={kind() === g[0] ? 'true' : 'false'} onClick={() => choose(g[0])}>{g[1]}</button>}</For></div>
      <For each={primary()}>{(band, i) => <><Show when={i() > 0}><span class={s.arrow} aria-hidden="true">↓</span></Show>
        <LayerBand ctx={p.ctx} name={band.name} items={band.items} /></>}</For>
      <Show when={other().length}><h3>Environment / CLI / Other</h3><p class={s.muted}>No precedence order is assigned to these sources.</p>
        <For each={other()}>{band => <LayerBand ctx={p.ctx} name={band.name} items={band.items} />}</For>
      </Show>
      <Show when={!primary().length && !other().length}><V2StateBanner state="empty" message="No layer items in this category." /></Show>
    </section>
  </>
}

function LayerBand(p: { ctx: PanelContext; name: string; items: ListedItem[] }) {
  const weights = createMemo(() => {
    const files = new Map<string, number>()
    for (const { item } of p.items) if (item.tokens != null) files.set(JSON.stringify([item.node_id, item.path]), item.tokens)
    return { sum: files.size ? [...files.values()].reduce((a, b) => a + b, 0) : null, max: Math.max(0, ...files.values()) }
  })
  return <section class={s.band}><div class={s.bandHead}><h4>{layerLabel(p.name)}</h4><span>{fmtNum(p.items.length)} items · {fmtN(weights().sum)} file tokens</span></div>
    <div class={s.layerItems}><Incremental items={p.items} step={12}>{({ item, group, label }) => {
      const link = fileDetail(item.open_url, item.line), name = fileName(item.name || item.key, item.path)
      return <Evidence heading={name} tool={item.tool} class={s.layerItem} action={link ? () => p.ctx.openDetail(link) : undefined}
        label={link ? `Open ${name} on ${item.node_id}` : name} facts={[
          { label: 'Node', value: item.node_id }, { label: 'Key', value: item.key }, { label: 'Layer', value: layerLabel(p.name) },
          { label: 'Source', value: item.path || 'Not reported', mono: true }, ...(item.value != null ? [{ label: 'Value', value: display(item.value) }] : []),
          ...item.overrides.map(o => ({ label: 'Overrides', value: `${layerLabel(o.layer)} · ${o.key} · ${o.path}` })),
        ]} footer={link ? 'Open the recorded source file.' : undefined}>
        <div class={s.row}><ToolChip id={item.tool} /><InfoBadge>{label}</InfoBadge><small>{item.node_id}</small></div>
        <strong>{name}{link ? ' ↗' : ''}</strong><Show when={item.value != null}><span class={s.preview}>{group === 'model_pins'
          ? <ModelPin model={display(item.value)} /> : display(item.value)}</span></Show>
        <div class={s.chips}><InfoBadge>{item.inherited ? 'Inherited' : ['project', 'repo-local'].includes(p.name) ? 'Project' : layerLabel(p.name)}</InfoBadge>
          <Show when={item.overrides.length}><InfoBadge tone="accent">Overrides {item.overrides.length}</InfoBadge></Show>
          <Show when={item.effective === false}><InfoBadge>Not in force</InfoBadge></Show>
          <Show when={item.risky}><InfoBadge tone="warn">Risky</InfoBadge></Show><Show when={item.locked}><InfoBadge tone="warn">Locked</InfoBadge></Show>
        </div><Show when={item.tokens != null}><TokenWeight tokens={item.tokens} max={weights().max} /></Show>
      </Evidence>
    }}</Incremental></div></section>
}
