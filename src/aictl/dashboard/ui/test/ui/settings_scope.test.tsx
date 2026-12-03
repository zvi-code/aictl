// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { parseFilters } from '../../src/data/filters'
import { boardNodeScope, mergeSearch } from '../../src/data/urlState'
import type { PanelContext } from '../../src/panels/types'
import Settings from '../../src/shell/Settings'
import { installDom, mount } from './dom'

function context(search: string) {
  const paths = new Set<string>(), navigate = vi.fn(), read = vi.fn(() => ({ state: 'ready', value: { tool_configs: [], configured_only: true } }))
  const ctx = { navigate, read, scope: () => boardNodeScope(search), nodeId: () => new URLSearchParams(search).get('node_id'),
    filters: () => parseFilters(search), tools: () => null, startedAt: 200000, refresh() {}, detail: (url: () => string | undefined) =>
      Object.assign(() => { const path = url(); if (path) paths.add(path); return { status: 'error', error: Error('offline') } }, { retry() {} }),
  } as unknown as PanelContext
  const view = mount(() => <Settings ctx={ctx} search={search} />)
  return { ...view, paths, read, navigate }
}

beforeEach(installDom)
describe('Configuration scope', () => {
  it('shows a service notice and keeps the editor accessible when governance is offline', () => {
    const view = context('?screen=settings&scope=node&node_id=node-a')
    try {
      expect(view.host.querySelector('[role=alert]')?.textContent).toContain('Configuration data is unavailable')
      expect(view.host.querySelector('a[href*="tab=editor"]')).not.toBeNull()
      expect([...view.paths].map(p => new URL(p, location.href).searchParams.get('node_id'))).toContain('node-a')
      expect(view.read).not.toHaveBeenCalled()
    } finally { view.dispose() }
  })

  it('never accesses remote files from the editor, and switches to local editing in one action', () => {
    const search = '?screen=settings&scope=fleet&tab=editor', view = context(search)
    try {
      const notice = view.host.querySelector('[data-settings-scope]')!
      expect(notice.textContent).toContain('read-only snapshots')
      notice.querySelector('button')!.click()
      const patch = view.navigate.mock.calls[0][0]
      expect(patch.tab).toBe('editor')
      expect(boardNodeScope(mergeSearch(search, patch))).toBe('local')
      expect(view.read).not.toHaveBeenCalled()
    } finally { view.dispose() }
  })

  it('renders the existing local workspace independently of the governance read', () => {
    const view = context('?screen=settings&scope=local&tab=editor')
    try {
      expect(view.host.querySelector('[aria-label="Settings workspace"]')).not.toBeNull()
      expect(view.read).toHaveBeenCalledWith({ topic: 'configuration.file', entity: 'current' })
    } finally { view.dispose() }
  })
})
