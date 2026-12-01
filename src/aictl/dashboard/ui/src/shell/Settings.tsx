import { Show, untrack } from 'solid-js'
import type { TopicConfigurationFile } from '../data/contract.gen'
import type { PanelContext } from '../panels/types'
import FleetSettings from '../settings/FleetSettings'
import SettingsWorkspace from '../settings/SettingsWorkspace'
import { PanelState } from '../ui/PanelState'
import { thisNodeSettings } from './links'
import styles from '../settings/Settings.module.css'

/** Where another scope's settings come from: what each node last published to the store, not its files now. */
export const FLEET_SETTINGS = 'Each node publishes the settings its tool files set when its aictl daemon starts and when '
  + 'a settings file changes; these are the settings each node last published.'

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
    <Show when={ctx.scope() === 'local'} fallback={<>
      <div class={styles.scopeNotice} data-settings-scope>
        <p>{FLEET_SETTINGS}</p>
        <button type="button" class={styles.scopeLink} onClick={() => ctx.navigate(thisNodeSettings())}>
          Open the Settings of this node</button>
      </div>
      <FleetSettings ctx={ctx} />
    </>}>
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
