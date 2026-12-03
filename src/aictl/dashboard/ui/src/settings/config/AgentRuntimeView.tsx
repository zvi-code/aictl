import { createMemo, For, Show, untrack } from 'solid-js'
import type { ConfigAgent, ConfigLoad, V2QueryParams } from '../../data/v2'
import { fmtNum, stampSec } from '../../design/format'
import type { PanelContext } from '../../panels/types'
import { V2StateBanner } from '../../panels/v2/V2Visuals'
import { InfoBadge } from '../../ui/InfoCard'
import { VendorIcon } from '../../ui/VendorIcon'
import { basename, labelOf, title } from '../model'
import { display, fileDetail, known, readConfig, sessionLoads, sessionSwitches, switchValue } from './model'
import { ConfigResult, Evidence, Incremental, ModelPin } from './Visuals'
import s from '../ConfigScreen.module.css'

export function AgentRuntimeView(p: { ctx: PanelContext; params: V2QueryParams }) {
  const read = untrack(() => readConfig(p.ctx, 'agents', () => p.params))
  const ordered = createMemo(() => [...(read()?.data?.rows ?? [])].sort((a, b) => Number(b.is_live) - Number(a.is_live) ||
    (b.last_activity_at ?? 0) - (a.last_activity_at ?? 0)))
  return <section class={s.stack}><div class={s.sectionHead}><h2>Running &amp; Recent Agents</h2><span>Recorded session activity</span></div>
    <ConfigResult read={read} view="governance.agent_runtime">{result => <>
      <Show when={result().count} fallback={<V2StateBanner state="empty" message="No agent sessions in the selected period." />}>
        <p class={s.muted}>{fmtNum(result().count)} sessions. Loads and configuration changes include earlier activity in each session.</p>
        <Incremental items={ordered()} step={12}>{a => <AgentCard agent={a} ctx={p.ctx} />}</Incremental>
      </Show>
    </>}</ConfigResult>
  </section>
}

function LoadChip(p: { ctx: PanelContext; item: ConfigLoad; name: string; kind?: string }) {
  const target = () => fileDetail(p.item.open_url)
  return <Evidence heading={p.name} class={s.load} action={target() ? () => p.ctx.openDetail(target()!) : undefined}
    label={target() ? `Open ${p.name}` : p.name} facts={[{ label: 'Path', value: p.item.path || 'Not reported', mono: true },
      { label: 'Load type', value: p.item.how }, { label: 'Recorded', value: stampSec(p.item.ts) }]}>
    <Show when={p.kind}><InfoBadge tone={p.kind === 'Skill' ? 'accent' : 'purple'}>{p.kind}</InfoBadge></Show>{p.name}{target() ? ' ↗' : ''}
  </Evidence>
}
function AgentCard(p: { ctx: PanelContext; agent: ConfigAgent }) {
  const a = () => p.agent
  const loads = createMemo(() => sessionLoads(a()))
  const events = createMemo(() => sessionSwitches(a().config_events))
  return <article class={s.agent} data-live={a().is_live || undefined}>
    <header class={s.agentHead}><span class={s.logo}><VendorIcon tool={a().tool} /></span>
      <div class={s.identity}><strong>{a().title || a().session_id}</strong><small>{labelOf(a().tool)} · {basename(a().repository) || basename(a().project_path) || 'No repository reported'}</small></div>
      <div class={s.chips}><Show when={a().is_live}><span class={s.live}>Live</span></Show><InfoBadge>{a().node_id}</InfoBadge>
        <Show when={known(a().model)}>{m => <ModelPin model={m()} />}</Show></div>
    </header>
    <div class={s.runtime}>
      <section><h3>Loaded prompts &amp; rules</h3><div class={s.chips}><Incremental items={loads().prompts} step={5}>{v =>
        <LoadChip ctx={p.ctx} item={v} name={loads().label(v)} />}</Incremental><Show when={!loads().prompts.length}><small>None recorded.</small></Show></div></section>
      <section><h3>Loaded skills &amp; custom agents</h3><div class={s.chips}><Incremental items={loads().skills} step={5}>{v =>
        <LoadChip ctx={p.ctx} item={v} name={loads().label(v)} kind="Skill" />}</Incremental><Incremental items={loads().agents} step={5}>{v =>
        <LoadChip ctx={p.ctx} item={v} name={loads().label(v)} kind="Agent" />}</Incremental>
        <Show when={!loads().agents.length && !loads().skills.length}><small>None recorded.</small></Show></div></section>
      <section><h3>Runtime config switches</h3><div class={s.chips}><Incremental items={events()} step={5}>{e => {
        const label = title(e.kind.replace(/^config[._]/, ''))
        const next = switchValue(e)
        return <Evidence heading={label} class={s.event} facts={[{ label: 'Recorded', value: stampSec(e.ts) },
          { label: 'Trigger', value: e.trigger || 'Not reported' }, ...Object.entries(e.detail).map(([k, v]) => ({ label: k, value: display(v) }))]}>
          <small>{stampSec(e.ts)}</small><b>{label}</b><Show when={next != null}>{display(next)}</Show>
        </Evidence>
      }}</Incremental><Show when={!events().length}><small>None recorded.</small></Show></div></section>
    </div>
    <Show when={loads().other.length}><details><summary>Other loaded files ({loads().other.length})</summary>
      <div class={s.chips}><Incremental items={loads().other}>{v => <LoadChip ctx={p.ctx} item={v} name={loads().label(v)} />}</Incremental></div></details></Show>
    <footer class={s.agentFoot}><small>Last activity {stampSec(a().last_activity_at)}</small><div class={s.filters}>
      <For each={['flow', 'thinking', 'loaded'] as const}>{tab =>
        <button type="button" onClick={() => p.ctx.openAgent(a().drawer.id, a().drawer.tabs[tab])}>{title(tab)} →</button>}</For>
    </div></footer>
  </article>
}
