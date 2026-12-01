import { Show, untrack } from 'solid-js'
import type { TopicConfigurationFile } from '../data/contract.gen'
import type { PanelContext } from '../panels/types'
import SettingsWorkspace from '../settings/SettingsWorkspace'
import { PanelState } from '../ui/PanelState'
import { thisNodeSettings } from './links'
import styles from '../settings/Settings.module.css'

/** Why another scope has no settings: they are read live from the serving node's files, and no node stores its
    configuration in the store yet. */
export const NO_FLEET_SETTINGS = 'Settings are read live from the tool configuration files of the node that serves this page; '
  + 'nodes do not publish their configuration to the store yet, so another node or all nodes have none to show.'

export default function Settings(props: { ctx: PanelContext }) {
  const ctx = untrack(() => props.ctx)
  const status = () => ctx.read({ topic: 'configuration.file', entity: 'current' })
  const pending = () => {
    const state = status().state
    return state === 'ready' || state === 'empty' ? 'unavailable' : state
  }
  const config = () => ctx.scope() === 'local' ? status().value as TopicConfigurationFile | undefined : undefined
  return <>
    <h1>Settings</h1>
    <Show when={ctx.scope() === 'local'} fallback={<div class={styles.scopeNotice} data-settings-scope>
      <PanelState state="unavailable" inline message={NO_FLEET_SETTINGS} />
      <button type="button" class={styles.scopeLink} onClick={() => ctx.navigate(thisNodeSettings())}>
        Open the Settings of this node</button>
    </div>}>
      <Show when={config()} fallback={<PanelState state={pending()} message={status().message}
        onRetry={status().state === 'error' ? ctx.refresh : undefined} />}>{data => <>
        <Show when={status().state === 'stale'}>
          <PanelState inline state="stale" message={status().message} onRetry={ctx.refresh} />
        </Show>
        <SettingsWorkspace ctx={ctx} config={data()} />
      </>}</Show>
    </Show>
  </>
}
