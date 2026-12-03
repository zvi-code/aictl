// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flush } from 'solid-js'
import DockScreen from '../../src/panels/DockScreen'
import { sections } from '../../src/panels/layout'
import { overviewA } from '../../src/panels/overview/a'
import { overviewB } from '../../src/panels/overview/b'
import { liveOnly, LOCAL_ONLY, RECORDED, shownInScope } from '../../src/panels/scopeRules'
import type { NodeScope, PanelContext, PanelDef } from '../../src/panels/types'
import { installDom, mount } from './dom'

const board = [...overviewA, ...overviewB]
const byId = new Map(board.map(def => [def.id, def]))

class SeeAll {
  constructor(private callback: IntersectionObserverCallback) {}
  observe(target: Element) { this.callback([{ target, isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver) }
  unobserve() {}
  disconnect() {}
}

const view = (id: string) => () => Promise.resolve({ default: () => <p data-view={id}>{id}</p> })
const def = (id: string, sources: PanelDef['sources']): PanelDef => ({
  id, title: `Title ${id}`, kind: 'custom', sources, columns: [], actions: [], defaultSize: 'medium', requiredCapabilities: [], load: view(id),
})
// One panel per section of the board, with the sources of the real panel of that id.
const panels = ['kpis', 'tokens', 'alerts', 'cpu', 'findings', 'settings', 'coverage'].map(id => def(id, byId.get(id)!.sources))

function screen(scope: NodeScope, definitions = panels) {
  const navigated: unknown[] = []
  const ctx = { client: { store: { meta: { capabilities: {} } } }, scope: () => scope, need() {},
    navigate: (patch: unknown) => navigated.push(patch) } as unknown as PanelContext
  let order: string[] = []
  const { host, dispose } = mount(() => <DockScreen screen="board" definitions={definitions} ctx={ctx}
    order={ids => { order = ids }} shown={panel => shownInScope(panel, scope)} />)
  flush()
  return { host, dispose, order: () => order, navigated: () => navigated }
}

beforeEach(() => {
  installDom()
  Object.assign(globalThis, { IntersectionObserver: SeeAll })
})

describe('BRD-SCOPE-01 · A panel with nothing to say in the scope keeps its place and says where it is shown', () => {
  it('draws a live-only panel on This node, and in fleet scope a note with a link to This node in its place', async () => {
    const local = screen('local')
    await vi.waitFor(() => { flush(); expect(local.host.querySelector('#p-alerts [data-view="alerts"]')).not.toBeNull() })
    expect(local.host.querySelector('[data-scope-note]')).toBeNull()
    expect(local.order()).toContain('effect')
    local.dispose()

    const fleet = screen('fleet')
    for (const id of ['alerts', 'findings']) {
      const note = fleet.host.querySelector(`#p-${id} [data-scope-note]`)!
      expect(note.textContent).toContain('Shown on This node only')
      expect(fleet.host.querySelector(`#p-${id} [data-view]`)).toBeNull()
    }
    // The Machine section keeps the panel that reads recorded history.
    await vi.waitFor(() => { flush(); expect(fleet.host.querySelector('#p-cpu [data-view="cpu"]')).not.toBeNull() })
    expect(fleet.host.querySelector('#p-cpu [data-scope-note]')).toBeNull()
    // The link switches to This node.
    ;(fleet.host.querySelector('#p-findings [data-scope-note] button') as HTMLButtonElement).click()
    expect(fleet.navigated()).toEqual([{ scope: 'local', node_id: null }])
    fleet.dispose()
  })

  it('keeps Settings in effect on the page and in the rail in fleet scope', () => {
    const fleet = screen('fleet')
    expect(fleet.host.querySelector('#sec-effect')).not.toBeNull()
    expect(fleet.host.textContent).not.toContain('No panels in this section')
    expect(fleet.order()).toContain('effect')
    expect(fleet.order()).toContain('resources')
    fleet.dispose()
  })
})

describe('BRD-SCOPE-02 · Every board panel has a decided scope (guard)', () => {
  it('hides exactly the panels that read only this node in fleet and node scope', () => {
    // A new panel that reads only this node's stream joins this list on purpose, not by accident.
    const hidden = (scope: NodeScope) => board.filter(panel => !shownInScope(panel, scope)).map(panel => panel.id).sort()
    // Values in force reads what each node published of its tools' settings (settings.published) outside This node.
    expect(hidden('fleet')).toEqual(['alerts', 'findings'])
    expect(hidden('node')).toEqual(hidden('fleet'))
    expect(hidden('local')).toEqual([])
  })

  it('names only real board panels in the exception lists, and only where the sources do not already tell', () => {
    const placed = new Set(sections.board.flatMap(section => section.bands.flat().map(panel => panel.id)))
    for (const id of Object.keys(LOCAL_ONLY)) {
      expect([id, placed.has(id), liveOnly(byId.get(id)!.sources)]).toEqual([id, true, false])
    }
    for (const id of Object.keys(RECORDED)) {
      expect([id, placed.has(id), liveOnly(byId.get(id)!.sources)]).toEqual([id, true, true])
    }
  })

  it('leaves no board section empty in fleet scope', () => {
    // Settings in effect was empty outside This node until every node published its settings.
    const empty = sections.board.filter(section =>
      !section.bands.flat().some(panel => byId.has(panel.id) && shownInScope(byId.get(panel.id)!, 'fleet'))).map(section => section.id)
    expect(empty).toEqual([])
  })
})

describe('BRD-SIZE-01 · A panel takes the room its content needs', () => {
  it('hides from the header, removes empty tracks and sections, then restores original slots after reload', () => {
    const definitions = ['tokens', 'cacheRate', 'projects', 'cost'].map(id => def(id, []))
    let view = screen('local', definitions)
    const button = (label: string) => [...view.host.querySelectorAll<HTMLButtonElement>('button')].find(b =>
      b.getAttribute('aria-label') === label || b.textContent === label)!
    const press = (label: string) => { button(label).click(); flush() }
    expect(button('Hidden (1)')).toBeUndefined()
    const bands = () => view.host.querySelector('#dock-usage > div')?.children
    const template = () => view.host.querySelector<HTMLElement>('#dock-usage [data-axis="HORIZONTAL"]')?.style.getPropertyValue('--dock-columns')
    const original = template()
    press('Hide Title tokens')
    expect(template()?.match(/minmax/g)).toHaveLength(1)
    expect(bands()).toHaveLength(2)
    press('Hide Title cacheRate')
    expect(bands()).toHaveLength(1)
    press('Hide Title projects')
    expect(view.host.querySelector('#sec-usage')).toBeNull()
    expect(view.order()).not.toContain('usage')
    const saved = JSON.parse(localStorage.getItem('aictl-dock-board-v1')!).tree.find((s: { id: string }) => s.id === 'usage')
    expect(saved.tree.panels).toEqual({})
    expect(saved.height).toBe(0)
    view.dispose(); view = screen('local', definitions)
    const edit = button('Edit layout')
    press('Hidden (3)')
    expect(edit.parentElement?.contains(button('+ Restore Title cacheRate'))).toBe(true)
    expect(button('+ Restore Title cost')).toBeUndefined()
    press('+ Restore Title cacheRate')
    expect(view.host.querySelector('#p-cacheRate')).not.toBeNull()
    press('Hidden (2)'); press('Restore all')
    expect(template()).toBe(original)
    expect(bands()).toHaveLength(2)
    expect([...view.host.querySelectorAll('[id^="p-"]')].map(e => e.id)).toEqual(['p-tokens', 'p-cacheRate', 'p-projects'])
    view.dispose()
  })
  it('uses the layout height as the most a panel takes, never the least', () => {
    const local = screen('local')
    const cap = sections.board.flatMap(section => section.bands.flat()).find(panel => panel.id === 'coverage')!.height
    const panel = local.host.querySelector<HTMLElement>('#p-coverage > section')!
    expect(panel.style.maxBlockSize).toBe(`${cap}px`)
    expect(panel.style.minBlockSize).toBe('')
    expect(panel.hasAttribute('data-capped')).toBe(true)
    // A mounted panel keeps no placeholder height.
    expect(local.host.querySelector<HTMLElement>('#p-coverage')!.style.minBlockSize).toBe('')
    // A summary without a layout height has neither a cap nor a floor.
    const kpis = local.host.querySelector<HTMLElement>('#p-kpis > section')!
    expect([kpis.style.maxBlockSize, kpis.style.minBlockSize]).toEqual(['', ''])
    local.dispose()
  })
})
