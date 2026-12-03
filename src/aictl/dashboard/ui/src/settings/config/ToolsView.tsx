import { createMemo, createSignal, For, Match, Show, Switch } from 'solid-js'
import type { ConfigInventory, ConfigTool } from '../../data/v2'
import { fmtNum, stampSec } from '../../design/format'
import type { PanelContext } from '../../panels/types'
import { V2StateBanner } from '../../panels/v2/V2Visuals'
import { Icon } from '../../ui/Icon'
import { InfoBadge } from '../../ui/InfoCard'
import { VendorIcon } from '../../ui/VendorIcon'
import { labelOf, scopeLabel, title } from '../model'
import { display, known, onOff } from './model'
import { Evidence, Incremental, ModelPin, PostureCell, ToolChip } from './Visuals'
import s from '../ConfigScreen.module.css'

const fieldNames: Record<string, string> = { otel_enabled: 'OTel', otel_endpoint: 'OTel endpoint', otel_protocol: 'OTel protocol',
  pinned_model: 'Model', thinking_mode: 'Thinking', autonomy_permissions: 'Permissions', mcp_count: 'MCP servers', hooks_count: 'Hooks' }

export function ToolsView(p: { ctx: PanelContext; data: ConfigInventory }) {
  return <div class={s.stack}>
    <Show when={p.data.drift.length}><details class={s.drift} id="config-divergences">
      <summary>Cross-node divergences <span class={s.counter}>{fmtNum(p.data.summary.drift_count)}</span></summary>
      <div class={s.compare}><For each={p.data.drift}>{d => {
        const field = fieldNames[d.field] ?? title(d.field)
        const values = createMemo(() => [...new Set(d.values.map(v => display(v.value)))])
        return <Evidence heading={`${labelOf(d.tool)} · ${field}`} tool={d.tool} class={s.compareCard}
          facts={d.values.map(v => ({ label: v.node_id, value: <><small>{v.project_path || 'Workspace not reported'}</small><br />{display(v.value)}</> }))}
          footer={d.same_project ? undefined : 'Different workspaces were reported.'}>
          <ToolChip id={d.tool} /><strong>{field}</strong>
          <Show when={!d.same_project}><Icon glyph="warn" small label="Different workspaces" /></Show>
          <span class={s.compareValues}><For each={values().slice(0, 2)}>{value => <span>{value}</span>}</For>
            <Show when={values().length > 2}><small>+{values().length - 2}</small></Show></span>
        </Evidence>
      }}</For></div>
    </details></Show>
    <section aria-label="Tool configurations"><div class={s.sectionHead}><h2>AI Tools</h2><span>Latest configuration per tool and node</span></div>
      <Show when={p.data.tools.length} fallback={<V2StateBanner state="empty" message="No tool configuration was reported in this selection." />}>
        <div class={s.toolGrid}><For each={p.data.tools}>{t => <ToolCard ctx={p.ctx} tool={t} />}</For></div>
      </Show>
    </section>
  </div>
}

function ToolCard(p: { ctx: PanelContext; tool: ConfigTool }) {
  const [open, setOpen] = createSignal(false)
  const posture = () => p.tool.posture
  const risk = () => p.tool.sections.some(sec => sec.rows.some(r => r.risky && /otel|telemetry|opentelemetry/i.test([sec.id, r.key, r.source].join(' '))))
  const value = (raw: string, fallback: string) => <Show when={known(raw)} fallback={<span class={s.muted}>{fallback}</span>}>{v =>
    <Evidence heading={v()} class={s.compactValue} facts={[{ label: 'Node', value: p.tool.node_id }, { label: 'Workspace', value: p.tool.project_path || 'Not reported' }]}>
      {v()}</Evidence>}</Show>
  return <article class={s.card} data-tool-config={p.tool.tool}>
    <button class={s.cardToggle} type="button" aria-expanded={open() ? 'true' : 'false'} onClick={() => setOpen(v => !v)}>
      <span class={s.logo}><VendorIcon tool={p.tool.tool} /></span><span class={s.identity}><b>{labelOf(p.tool.tool)}</b><small>{p.tool.node_id}</small></span>
      <span class={s.counter}>{fmtNum(posture().configured_knobs)} configured knobs</span><span aria-hidden="true">{open() ? '▴' : '▾'}</span>
    </button>
    <dl class={s.matrix}>
      <PostureCell label="OTel" note={[known(posture().otel_protocol), known(posture().otel_endpoint)].filter(Boolean).join(' · ')} risk={risk()}>
        <InfoBadge tone={posture().otel_enabled === true ? 'ok' : 'neutral'}>{onOff(posture().otel_enabled)}</InfoBadge></PostureCell>
      <PostureCell label="Thinking">{value(posture().thinking_mode, 'Default')}</PostureCell>
      <PostureCell label="Model"><Show when={known(posture().pinned_model)} fallback={<span class={s.muted}>Default</span>}>
        {m => <ModelPin model={m()} />}</Show></PostureCell>
      <PostureCell label="Subagents">{value(posture().subagents, 'Not reported')}</PostureCell>
      <PostureCell label="Permissions">{value(posture().autonomy_permissions, 'Not reported')}</PostureCell>
      <PostureCell label="Integrations">{p.tool.inventory_reported.hooks_count ? posture().hooks_count : '—'} hooks · {p.tool.inventory_reported.mcp_count ? posture().mcp_count : '—'} MCP · {posture().config_files_present}/{posture().config_files_total} files</PostureCell>
    </dl>
    <Show when={open()}><ToolDetails ctx={p.ctx} tool={p.tool} /></Show>
  </article>
}

const sections = ['Settings by section', 'Config files', 'MCP servers & hooks', 'Environment variables'] as const
function ToolDetails(p: { ctx: PanelContext; tool: ConfigTool }) {
  const [tab, select] = createSignal<typeof sections[number]>('Settings by section')
  const vars = createMemo(() => p.tool.env_vars.filter(v => v.set))
  const openScope = (f: ConfigTool['scopes'][number]) => !f.catalog && f.present === true && /^(?:[\\/]|[a-z]:[\\/])/i.test(f.path)
    ? () => p.ctx.openDetail({ type: 'file', path: f.path, record: JSON.stringify([p.tool.node_id, f.path]) }) : undefined
  return <div class={s.inspector}>
    <div class={s.provenance}>{p.tool.source === 'snapshot' ? 'Published snapshot' : 'Local configuration'} · {stampSec(p.tool.ts)}
      <Show when={p.tool.observed_in_window === false}> · Before this period</Show>
      <Show when={p.tool.project_path}><br />{p.tool.project_path}</Show></div>
    <div class={s.filters} role="group" aria-label="Tool configuration details"><For each={sections}>{name =>
      <button type="button" aria-pressed={tab() === name ? 'true' : 'false'} onClick={() => select(name)}>{name}</button>}</For></div>
    <Switch>
      <Match when={tab() === sections[0]}><For each={p.tool.sections} fallback={<p>No configured settings reported.</p>}>{sec =>
        <section class={s.group}><h3>{sec.title || title(sec.id)} <span>{fmtNum(sec.total_rows)}</span></h3>
          <div class={s.chips}><Incremental items={sec.rows} step={10}>{r =>
            <Evidence heading={r.label || r.key} tool={p.tool.tool} class={s.setting} facts={[
              { label: 'Key', value: r.key, mono: true }, { label: 'Value', value: display(r.value) },
              { label: 'Layer', value: scopeLabel(r.scope) }, { label: 'Source', value: r.source || 'Not reported', mono: true },
            ]}><small>{r.label || r.key}</small><b>{display(r.value)}</b><Show when={r.risky}><InfoBadge tone="warn">Risky</InfoBadge></Show></Evidence>
          }</Incremental></div>
          <Show when={sec.total_rows > sec.rows.length}><p>{sec.rows.length} of {sec.total_rows} settings returned.</p></Show>
        </section>}</For></Match>
      <Match when={tab() === sections[1]}><div class={s.list}><Incremental items={p.tool.scopes}>{f =>
        <Evidence heading={f.path || scopeLabel(f.layer)} action={openScope(f)} facts={[
          { label: 'Layer', value: scopeLabel(f.layer) }, { label: 'Format', value: f.format }, { label: 'Platform', value: f.platform || 'Not reported' },
        ]} footer={openScope(f) ? 'Open the recorded file.' : undefined}><span>{f.path || scopeLabel(f.layer)}</span>
          <InfoBadge tone={!f.catalog && f.present ? 'ok' : 'neutral'}>{f.catalog ? 'Reference path' : f.present == null ? 'Not checked' : f.present ? 'Present' : 'Missing'}</InfoBadge>
        </Evidence>}</Incremental><Show when={!p.tool.scopes.length}><p>No config files reported.</p></Show></div></Match>
      <Match when={tab() === sections[2]}><div class={s.group}><h3>MCP servers</h3>
        <Show when={!p.tool.mcp_inventory.length}><p>{p.tool.inventory_reported.mcp_count ? 'No servers configured.' : 'Server inventory not reported.'}</p></Show>
        <Incremental items={p.tool.mcp_inventory}>{v => <Evidence heading={v.name} facts={[{ label: 'Source', value: v.source || 'Not reported' }]}>
          <b>{v.name}</b> {v.transport} · {scopeLabel(v.scope)} <InfoBadge>{v.status}</InfoBadge></Evidence>}</Incremental>
        <h3>Hooks</h3><Show when={!p.tool.hook_inventory.length}><p>{p.tool.inventory_reported.hooks_count ? 'No hooks configured.' : 'Hook inventory not reported.'}</p></Show>
        <Incremental items={p.tool.hook_inventory}>{v => <Evidence heading={v.event} facts={[{ label: 'Source', value: v.source || 'Not reported' }, { label: 'Layer', value: scopeLabel(v.layer) }]}>
          <b>{v.event}</b> {v.matcher} <code>{v.command}</code><Show when={v.is_aictl}><InfoBadge tone="accent">aictl</InfoBadge></Show>
        </Evidence>}</Incremental></div></Match>
      <Match when={tab() === sections[3]}><div class={s.list}><Incremental items={vars()}>{v =>
        <Evidence heading={v.name} facts={[{ label: 'Source', value: v.source || 'Not reported', mono: true }]}>
          <b>{v.name}</b> {v.masked ? <InfoBadge>Masked</InfoBadge> : <code>{v.value}</code>}<small>{v.source}</small>
        </Evidence>}</Incremental><Show when={!vars().length}><p>No set environment variables reported.</p></Show></div></Match>
    </Switch>
  </div>
}
