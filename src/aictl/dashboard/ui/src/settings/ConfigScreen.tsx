import { createEffect, createMemo, createSignal, For, Match, Show, Switch, untrack } from 'solid-js'
import type { TopicConfigurationFile } from '../data/contract.gen'
import { mergeSearch } from '../data/urlState'
import { fmtNum } from '../design/format'
import type { PanelContext } from '../panels/types'
import { V2StateBanner } from '../panels/v2/V2Visuals'
import { thisNodeSettings } from '../shell/links'
import { PanelState } from '../ui/PanelState'
import SettingsWorkspace from './SettingsWorkspace'
import { AgentRuntimeView } from './config/AgentRuntimeView'
import { GlobalView } from './config/GlobalView'
import { configTab, configTabs, type ConfigTab } from './config/navigation'
import { configSelection, readConfig } from './config/model'
import { ProjectStackView } from './config/ProjectStackView'
import { ToolsView } from './config/ToolsView'
import { ConfigResult } from './config/Visuals'
import s from './ConfigScreen.module.css'

const metrics = [['node_count', 'Nodes'], ['tool_count', 'Configured Tools'], ['project_count', 'Projects'],
  ['global_item_count', 'Global Directives'], ['drift_count', 'Cross-Node Divergences']] as const
export default function ConfigScreen(p: { ctx: PanelContext; search?: string }) {
  const selection = untrack(() => configSelection(p.ctx))
  const inventory = untrack(() => readConfig(p.ctx, 'atlas', selection.params))
  const summary = createMemo(() => inventory()?.data?.summary)
  const summaryPending = () => inventory()?.status === 'error' || selection.catalog()?.status === 'error'
    ? 'Unavailable' : !selection.params() && selection.projects() ? 'No selection' : 'Loading…'
  const search = () => p.search ?? location.search
  const tab = createMemo(() => configTab(search()))
  const choose = (t: ConfigTab) => p.ctx.navigate({ tab: t, config_tab: null })
  const [jump, setJump] = createSignal(false)
  createEffect(() => jump() && tab() === 'tools' && (inventory()?.data?.drift.length ?? 0) > 0, ready => {
    if (ready) queueMicrotask(() => {
      const el = document.getElementById('config-divergences')
      if (el instanceof HTMLDetailsElement) {
        el.open = true
        el.querySelector('summary')?.focus({ preventScroll: true })
        el.scrollIntoView?.({ block: 'nearest' })
      }
      setJump(false)
    })
  })
  return <div class={s.screen}>
    <header class={s.heading}><div><h1>Configuration</h1><p>Tool settings, project instructions, and files loaded by agent sessions.</p></div>
      <div class={s.metrics} role="group" aria-label="Configuration summary"><For each={metrics}>{([key, label]) => {
        const count = () => summary()?.[key]
        return <Show when={key === 'drift_count' && (count() ?? 0) > 0} fallback={<span>{label} <b>{count() == null ? summaryPending() : fmtNum(count())}</b></span>}>
          <button type="button" onClick={() => { choose('tools'); setJump(true) }}>{label} <b>{fmtNum(count())}</b> ↓</button></Show>
      }}</For></div>
    </header>
    <nav class={s.tabs} aria-label="Configuration views"><For each={configTabs}>{([id, label]) =>
      <a href={mergeSearch(search(), { tab: id, config_tab: null })} aria-current={tab() === id ? 'page' : undefined}
        onClick={e => { if (!e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey) { e.preventDefault(); choose(id) } }}>{label}</a>}</For></nav>
    <Switch>
      <Match when={tab() === 'editor'}><Editor ctx={p.ctx} /></Match>
      <Match when={!selection.params()}><V2StateBanner
        state={selection.catalog()?.status === 'error' ? 'error' : selection.projects() ? 'empty' : 'loading'}
        message="No project selection is available for this scope." onRetry={selection.catalog()?.status === 'error' ? selection.catalog.retry : undefined} /></Match>
      <Match when={tab() === 'agents'}><AgentRuntimeView ctx={p.ctx} params={selection.params()!} /></Match>
      <Match when={true}><ConfigResult view="governance.atlas" read={inventory}>{data => <Switch>
        <Match when={tab() === 'tools'}><ToolsView ctx={p.ctx} data={data()} /></Match>
        <Match when={tab() === 'global'}><GlobalView ctx={p.ctx} files={data().global_items} /></Match>
        <Match when={tab() === 'projects'}><ProjectStackView ctx={p.ctx} projects={data().projects} params={selection.params()!} /></Match>
      </Switch>}</ConfigResult></Match>
    </Switch>
  </div>
}

function Editor(p: { ctx: PanelContext }) {
  const status = () => p.ctx.read({ topic: 'configuration.file', entity: 'current' })
  const data = () => status().value as TopicConfigurationFile | undefined
  const pending = () => { const state = status().state; return state === 'ready' || state === 'empty' ? 'unavailable' : state }
  return <section class={s.stack}><h2>Settings Editor</h2>
    <Show when={p.ctx.scope() === 'local'} fallback={<div class={s.effective} data-settings-scope>
      <p>Editing and policy findings require access to this node’s configuration files. Other nodes report read-only snapshots.</p>
      <button type="button" class={s.action} onClick={() => p.ctx.navigate({ ...thisNodeSettings(), tab: 'editor' })}>Switch to This node</button>
    </div>}>
      <Show when={data()} fallback={<PanelState state={pending()}
        message={status().message} onRetry={status().state === 'error' ? p.ctx.refresh : undefined} />}>{config => <>
        <Show when={status().state === 'stale'}><PanelState inline state="stale" message={status().message} onRetry={p.ctx.refresh} /></Show>
        <SettingsWorkspace ctx={p.ctx} config={config()} />
      </>}</Show>
    </Show>
  </section>
}
