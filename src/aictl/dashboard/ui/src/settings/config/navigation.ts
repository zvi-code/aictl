import { redirectOf } from '../../data/urlState'
import type { DrawerEntry } from '../../shell/drawerTypes'
import { drawerPatch } from '../../shell/viewState'

export const configTabs = [
  ['tools', 'AI Tools'], ['global', 'Global & User'], ['projects', 'By Project'],
  ['agents', 'Running & Recent Agents'], ['editor', 'Settings Editor'],
] as const
export type ConfigTab = typeof configTabs[number][0]

export function configTab(search: string): ConfigTab {
  const q = new URLSearchParams(search)
  const id = q.get('config_tab') ?? q.get('tab')
  return configTabs.find(([key]) => key === id)?.[0] ??
    (['pivot', 'row', 'sec', 'cell', 'tool'].some(key => q.has(key)) ? 'editor' : 'tools')
}

export function shellRedirect(search: string) {
  const q = new URLSearchParams(search)
  if (q.get('screen') === 'settings' && !q.has('agent') && configTabs.some(([key]) => key === q.get('tab'))) return null
  return redirectOf(search)
}

export function configDrawerPatch(search: string, entry?: DrawerEntry) {
  const patch = { ...drawerPatch(entry) }
  if (new URLSearchParams(search).get('screen') === 'settings') {
    const tab = configTab(search)
    if (patch.tab) patch.config_tab = tab
    else { patch.tab = tab; patch.config_tab = null }
  }
  return patch
}

/** A published file or session is a record on its reporting node, even when selected from This node. */
export function configDrawerNode(search: string, stack: readonly DrawerEntry[]) {
  if (new URLSearchParams(search).get('screen') !== 'settings') return
  for (let i = stack.length - 1; i >= 0; i--) {
    const entry = stack[i], raw = entry.type === 'agent' ? entry.id : entry.record
    if (!raw?.startsWith('[')) continue
    try {
      const pair: unknown = JSON.parse(raw)
      if (Array.isArray(pair) && pair.length === 2 && pair.every(v => typeof v === 'string') && pair[0]) return pair[0] as string
    } catch { /* An unqualified ID uses the normal drawer scope. */ }
  }
}
