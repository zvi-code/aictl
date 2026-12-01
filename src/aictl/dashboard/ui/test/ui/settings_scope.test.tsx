// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest'
import type { PanelContext } from '../../src/panels/types'
import { boardNodeScope, mergeSearch, type UrlPatch } from '../../src/data/urlState'
import Settings, { NO_FLEET_SETTINGS } from '../../src/shell/Settings'
import { installDom, mount } from './dom'

beforeEach(() => { installDom() })

// In All nodes scope the Settings screen was a bare notice with no way on.
describe('Settings in another scope', () => {
  it('says in one sentence why it has none and leads to the Settings of this node', () => {
    const navigations: unknown[] = []
    const ctx = {
      scope: () => 'fleet', nodeId: () => null, read: () => ({ state: 'ready' }), refresh() {},
      navigate: (patch: unknown) => navigations.push(patch),
    } as unknown as PanelContext
    const { host, dispose } = mount(() => <Settings ctx={ctx} />)
    expect(host.querySelector('[data-settings-scope]')!.textContent).toContain(NO_FLEET_SETTINGS)
    expect(NO_FLEET_SETTINGS.split('. ').length).toBe(1)
    const link = [...host.querySelectorAll('button')].find(b => b.textContent === 'Open the Settings of this node')!
    link.click()
    expect(navigations).toEqual([expect.objectContaining({ screen: 'settings', node_id: null, agent: null })])
    expect(boardNodeScope(mergeSearch('?scope=fleet', navigations[0] as UrlPatch))).toBe('local')
    dispose()
  })
})
