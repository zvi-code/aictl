import { createEffect, createMemo, createSignal, For, getOwner, lazy, onCleanup, runWithOwner, Show, untrack, type Component } from 'solid-js'
import { render, type JSX } from '@solidjs/web'
import { ArrowDown, ArrowUp, ChevronDown, ChevronRight, GripVertical } from 'lucide'
import type { DockviewApi } from 'dockview-core'
import { Icon } from '../ui/Icon'
import { Menu } from '../ui/Menu'
import { Panel } from '../ui/Panel'
import { eligible } from './registry'
import { defaultSection, fitGrid, isBranch, isLeaf, layoutKey, layoutVersion, panelOrder, panelSizes, pruneDock, reorderPanel, resizeSplit, restoreLayout, sections, selectTab, showOnly,
  type DockNode, type LayoutScreen, type Placement, type SectionState } from './layout'
import { StaticDock, type Drop } from './StaticDock'
import type { PanelContext, PanelDef, PanelProps } from './types'
import { scopeReason } from './scopeRules'
import { scopeParam } from '../data/urlState'
import styles from './DockScreen.module.css'

const Rows = lazy(() => import('./kinds/Rows'))
const Chart = lazy(() => import('./kinds/Series'))
const Stats = lazy(() => import('./kinds/Stats'))
const custom = new WeakMap<NonNullable<PanelDef['load']>, Component<PanelProps>>()
const intrinsicHeight = new Set(['kpis', 'attention', 'agentsT', 'byModel', 'byRole', 'healthHighlights'])
const optionalSections: Readonly<Record<string, string>> = { byModel: 'agents', budget: 'context', tokenSplit: 'context', dailyModels: 'context', memfiles: 'changes' }

function panelView(def: PanelDef) {
  if (!def.load) return def.kind === 'chart' ? Chart : def.kind === 'stat' ? Stats : Rows
  let view = custom.get(def.load)
  if (!view) {
    view = lazy(def.load)
    custom.set(def.load, view)
  }
  return view
}

/** A panel in view: it asks for its board fields while it is mounted, near the viewport, in an open section. */
function Mounted(props: PanelProps) {
  const ctx = untrack(() => props.ctx), def = untrack(() => props.def)
  ctx.need(def.kind === 'chart' ? [...def.sources, def.chart.x] : def.sources)
  const View = panelView(def)
  return <View def={def} ctx={ctx} params={props.params} />
}

/** A panel with nothing to show in this node scope keeps its place and says where it is shown. */
function ScopeNote(props: { def: PanelDef; ctx: PanelContext }) {
  return <p class={styles.scopeNote} data-scope-note>
    Shown on This node only: this panel {scopeReason(props.def)}.{' '}
    <button type="button" class={styles.button} onClick={() => props.ctx.navigate({ scope: scopeParam('local'), node_id: null })}>
      Show This node
    </button>
  </p>
}

type Module = typeof import('./DockEditor')
type Position = Parameters<DockviewApi['addPanel']>[0]['position']
type Tree = SectionState['tree']
type DockSection = SectionState & { shelf?: { ids: string[]; template: Tree } }
const viewsOf = (node: DockNode): string[] => isBranch(node) ? node.data.flatMap(viewsOf) : isLeaf(node) ? node.data.views : []
const groupsOf = (node: DockNode): string[] => isBranch(node) ? node.data.flatMap(groupsOf) : isLeaf(node) ? [node.data.id] : []

/** Reinsert just this panel, not the old layout: moves and widths edited since hiding it stay in place. */
function insertAtSlot(tree: Tree, template: Tree, id: string): Tree {
  const alone = pruneDock(template, new Set([id]), new Set())
  if (!alone.panels[id] || tree.panels[id]) return tree
  const taken = new Set(groupsOf(tree.grid.root))
  const freeSlot = (node: DockNode): DockNode => {
    if (isBranch(node)) return { ...node, data: node.data.map(freeSlot) }
    if (!isLeaf(node) || !taken.has(node.data.id)) return node
    // Dockview can reuse an empty group's ID while this slot is on the shelf.
    let group = `restored-${id}`
    while (taken.has(group)) group += '-1'
    return { ...node, data: { ...node.data, id: group } }
  }
  const insert = (live: DockNode, original: DockNode, single: DockNode): DockNode => {
    if (isLeaf(live) && isLeaf(original)) {
      const later = original.data.views.slice(original.data.views.indexOf(id) + 1)
      const tabs = [...live.data.views], next = tabs.findIndex(tab => later.includes(tab))
      tabs.splice(next < 0 ? tabs.length : next, 0, id)
      return { ...live, data: { ...live.data, views: tabs, activeView: id } }
    }
    if (!isBranch(live) || !isBranch(original) || !isBranch(single)) return live
    const index = original.data.findIndex(child => viewsOf(child).includes(id))
    const slot = original.data[index], only = single.data[0], children = [...live.data]
    const locate = (child: DockNode) => {
      const ids = new Set(viewsOf(child))
      return children.findIndex(current => viewsOf(current).some(view => ids.has(view)))
    }
    const same = locate(slot)
    if (same >= 0 && children[same].type === slot.type) children[same] = insert(children[same], slot, only)
    else {
      const next = original.data.slice(index + 1).map(locate).find(i => i >= 0)
      const previous = original.data.slice(0, index).reverse().map(locate).find(i => i >= 0)
      children.splice(next ?? (previous == null ? Math.min(index, children.length) : previous + 1), 0, freeSlot(only))
    }
    return { ...live, data: children }
  }
  return { ...tree, panels: { ...tree.panels, [id]: alone.panels[id] },
    grid: { ...tree.grid, root: insert(tree.grid.root, template.grid.root, alone.grid.root) } }
}

export default function DockScreen(props: {
  screen: LayoutScreen; definitions: readonly PanelDef[]; ctx: PanelContext; order: (order: string[]) => void; heading?: JSX.Element
  /** Whether a panel has anything to show now, such as in the selected node scope. A panel that has not keeps its
   * place, its section and its entry in the section list: it says it is shown on This node only, with a link there. */
  shown?: (def: PanelDef) => boolean
}) {
  const owner = getOwner()
  const defaults = untrack(() => sections[props.screen])
  // Board and Health are pages: panels take their content height and the page scrolls.
  const flow = untrack(() => props.screen === 'board' || props.screen === 'health')
  const defs = createMemo(() => new Map(props.definitions.filter(def =>
    eligible(def, props.ctx.client.store.meta.capabilities)).map(def => [def.id, def])))
  const [width, setWidth] = createSignal(1200)
  const defaultLayout = () => defaults.map(section => defaultSection(section, defs(), width()))
  const [layout, setLayout] = createSignal<DockSection[]>(untrack(defaultLayout))
  const [editing, setEditing] = createSignal(false)
  const [pending, setPending] = createSignal(false)
  const [error, setError] = createSignal(false)
  const [announcement, announce] = createSignal('')
  let editor: Module | undefined, disposed = false
  let root!: HTMLDivElement, toggle!: HTMLButtonElement
  const title = (id: string) => defs().get(id)?.title ?? id
  const now = (id: string) => untrack(layout).find(section => section.id === id)!
  const names = new Map(defaults.map(section => [section.id, section.title]))
  const store = (next: DockSection[]) => {
    setLayout(next)
    try { localStorage.setItem(layoutKey(props.screen), JSON.stringify({ version: layoutVersion[props.screen], screen: props.screen, tree: next })) }
    catch { /* The active layout still works when storage is disabled. */ }
  }
  const update = (id: string, change: (section: DockSection) => DockSection) =>
    store(untrack(layout).map(section => section.id === id ? change(section) : section))

  const signature = createMemo(() => [...defs().keys()].join('\0'))
  createEffect(signature, () => {
    let restored: DockSection[] | undefined
    try {
      const claimed = new Set<string>(), known = new Set(defs().keys())
      restored = restoreLayout(localStorage.getItem(layoutKey(props.screen)), props.screen, defaultLayout)?.map((section: DockSection) => {
        const tree = pruneDock(section.tree, known, claimed)
        const template = section.shelf && pruneDock(section.shelf.template, known, new Set())
        const ids = template && section.shelf?.ids.filter(id => template.panels[id] && !tree.panels[id])
        return { ...section, tree, shelf: ids?.length && template ? { ids, template } : undefined,
          height: Object.keys(tree.panels).length ? section.height || panelSizes.medium : 0 }
      })
      // Older editors only stored the active tree. Recover absent default cards, not the optional catalog.
      if (restored) {
        const accounted = new Set(restored.flatMap(s => [...Object.keys(s.tree.panels), ...(s.shelf?.ids ?? [])]))
        for (const base of defaultLayout()) {
          const absent = Object.keys(base.tree.panels).filter(id => !accounted.has(id))
          if (!absent.length) continue
          const section = restored.find(s => s.id === base.id)!
          const template = absent.reduce((tree, id) => insertAtSlot(tree, base.tree, id), section.shelf?.template ?? section.tree)
          section.shelf = { ids: [...(section.shelf?.ids ?? []), ...absent], template }
        }
      }
    } catch { /* Ignore an unreadable or invalid saved layout. */ }
    setLayout(restored ?? defaultLayout())
  })
  const drawn = createMemo(() => new Set(defs().keys()))
  const shownCount = (section: SectionState) => Object.keys(section.tree.panels).filter(id => drawn().has(id)).length
  // The editor keeps an empty section so a panel can be moved into it.
  const order = createMemo(() => layout().filter(section => editing() || shownCount(section)).map(section => section.id),
    { equals: (a, b) => a.join() === b.join() })
  createEffect(order, ids => props.order(ids))
  const present = createMemo(() => new Set(layout().flatMap(section => Object.keys(section.tree.panels))))
  const missing = () => [...defs().values()].filter(def => !present().has(def.id))
  const hidden = createMemo(() => layout().flatMap(section => section.shelf?.ids ?? []))
  const focusEdit = (id: string, action?: string) => queueMicrotask(() => {
    if (disposed || !untrack(editing)) return
    const box = document.getElementById(`p-${id}`)
    box?.querySelector<HTMLElement>(`[data-move="${action}"]:not(:disabled)`)?.focus()
    if (!box?.contains(document.activeElement)) (box?.querySelector<HTMLElement>('[data-move]:not(:disabled)') ??
      box?.querySelector<HTMLElement>('button') ?? box)?.focus()
  })
  async function toggleEdit() {
    if (pending()) return
    if (editing()) {
      setEditing(false)
      toggle.focus()
      return
    }
    setPending(true)
    setError(false)
    try {
      editor ??= await import('./DockEditor')
      if (!disposed) { setEditing(true); toggle.focus() }
    } catch {
      if (!disposed) setError(true)
    } finally { if (!disposed) setPending(false) }
  }
  function change(operation: () => void) {
    try { operation(); setError(false) }
    catch { setError(true) }
  }
  const editTree = (section: SectionState, edit: (api: DockviewApi) => void, height = section.height) =>
    editor!.editDock(fitGrid(section.tree, untrack(width), height), edit)
  const heightFor = (id: string) => untrack(() => panelSizes[defs().get(id)!.defaultSize])
  const add = (api: DockviewApi, id: string, position?: Position, params?: Placement['params']) =>
    api.addPanel({ id, title: untrack(() => title(id)), component: 'panel', params, position, initialHeight: heightFor(id) })

  function hidePanel(sectionId: string, id: string) {
    update(sectionId, section => {
      const ids = Object.keys(section.tree.panels).filter(panel => panel !== id)
      const shelf = section.shelf
      const template = shelf ? shelf.ids.reduce((tree, panel) => insertAtSlot(tree, shelf.template, panel), section.tree) : section.tree
      return { ...section, tree: pruneDock(section.tree, new Set(ids), new Set()), height: ids.length ? section.height : 0,
        shelf: { template, ids: [...(shelf?.ids ?? []), id] } }
    })
    announce(`Hid ${title(id)}.`)
    queueMicrotask(() => (document.getElementById(`sec-${sectionId}`) ?? toggle)?.focus({ preventScroll: true }))
  }
  function restorePanels(only?: string) {
    store(untrack(layout).map(section => {
      const shelf = section.shelf
      if (!shelf || (only && !shelf.ids.includes(only))) return section
      const ids = only ? [only] : shelf.ids
      const tree = ids.reduce((tree, panel) => insertAtSlot(tree, shelf.template, panel), section.tree)
      const remaining = shelf.ids.filter(id => !ids.includes(id))
      return { ...section, tree, open: true, height: section.height || shelf.template.grid.height || panelSizes.medium,
        shelf: remaining.length ? { ...shelf, ids: remaining } : undefined }
    }))
    announce(only ? `Restored ${title(only)}.` : 'Restored all hidden panels.')
    if (!hidden().length) queueMicrotask(() => toggle.focus({ preventScroll: true }))
  }
  function addPanel(id: string) {
    change(() => untrack(() => {
      const preferred = defaults.find(section => section.bands.some(band => band.some(panel => panel.id === id)))
        ?? defaults.find(section => section.id === optionalSections[id]) ?? defaults[0]
      const section = now(preferred.id)
      if (section.shelf?.ids.includes(id)) { restorePanels(id); focusEdit(id); return }
      const height = Math.max(section.height, heightFor(id))
      const tree = editTree(section, api => add(api, id, api.activePanel ?
        { referencePanel: api.activePanel.id, direction: 'within' } : undefined,
      preferred.bands.flat().find(panel => panel.id === id)?.params), height)
      store(layout().map(old => {
        if (old.id === section.id) return { ...old, tree, open: true, height }
        if (!old.shelf?.ids.includes(id)) return old
        const ids = old.shelf.ids.filter(panel => panel !== id)
        return { ...old, shelf: ids.length ? { ...old.shelf, ids } : undefined }
      }))
      announce(`Added ${untrack(() => title(id))} to ${preferred.title}.`)
      focusEdit(id)
    }))
  }
  function moveBetween(id: string, from: string, to: string, position?: Position) {
    const source = now(from), target = now(to)
    const tree = editTree(source, api => api.removePanel(api.getPanel(id)!))
    const height = target.height + (position?.direction === 'within' ? 0 : heightFor(id))
    const treeTo = editTree(target, api => add(api, id, position ?? (api.activePanel ?
      { referencePanel: api.activePanel.id, direction: 'below' } : undefined), source.tree.panels[id].params), height)
    const { [id]: minHeight, ...remaining } = source.minHeights ?? {}
    store(untrack(layout).map(section => section.id === from ? {
      ...section, tree, height: Object.keys(tree.panels).length ? section.height : 0, minHeights: remaining,
    } : section.id === to ? {
      ...section, tree: treeTo, height, open: true, minHeights: minHeight ? { ...section.minHeights, [id]: minHeight } : section.minHeights,
    } : section))
    announce(`Moved ${untrack(() => title(id))} to ${names.get(to)}.`)
    focusEdit(id)
  }
  function movePanel(section: string, id: string, step: -1 | 1) {
    let position = -1
    update(section, old => {
      const tree = reorderPanel(old.tree, id, step)
      position = panelOrder(tree).indexOf(id)
      return { ...old, tree }
    })
    announce(`Moved ${title(id)} to position ${position + 1} in ${names.get(section)}.`)
    focusEdit(id, step < 0 ? 'up' : 'down')
  }
  function moveSection(id: string, step: -1 | 1) {
    const next = [...untrack(layout)], index = next.findIndex(section => section.id === id), target = index + step
    if (target < 0 || target >= next.length) return
    ;[next[index], next[target]] = [next[target], next[index]]
    store(next)
    announce(`Moved ${names.get(id)} to section ${target + 1}.`)
    queueMicrotask(() => {
      const section = document.getElementById(`sec-${id}`)
      const actions = section?.querySelectorAll<HTMLButtonElement>('[data-section-move]:not(:disabled)')
      ;(actions?.[step < 0 ? 0 : actions.length - 1] ?? section)?.focus()
    })
  }
  const defaultHeights = new Map(defaults.flatMap(section => section.bands.flat().map(panel => [panel.id, panel.height] as const)))
  const estimate = (id: string) => defaultHeights.get(id) ?? heightFor(id)
  function options(def: PanelDef, section: string, stacked: boolean) {
    const id = def.id
    const modify = (operation: (panel: NonNullable<ReturnType<DockviewApi['getPanel']>>, api: DockviewApi) => void) =>
      () => change(() => untrack(() => {
        update(section, old => {
          const tree = editTree(old, api => { const p = api.getPanel(id); if (p) operation(p, api) })
          return { ...old, tree, height: Object.keys(tree.panels).length ? old.height : 0 }
        })
        focusEdit(id)
      }))
    return [
      { id: 'hide', label: 'Hide panel', onSelect: () => hidePanel(section, id) },
      { id: 'stack', label: stacked ? 'Unstack panel' : 'Stack with next panel',
        disabled: !stacked && panelOrder(layout().find(entry => entry.id === section)!.tree).length < 2,
        onSelect: modify((p, api) => {
          if (stacked) p.api.moveTo({ group: p.group, position: 'bottom' })
          else {
            const index = api.groups.indexOf(p.group)
            const group = api.groups[index + 1] ?? api.groups[index - 1]
            if (group) p.api.moveTo({ group, position: 'center' })
          }
        }) },
      { id: 'side', label: 'Place beside another panel', onSelect: modify((p, api) => {
        const index = api.groups.indexOf(p.group)
        const next = api.groups[index + 1], previous = api.groups[index - 1]
        if (next || previous) p.api.moveTo({ group: next ?? previous, position: next ? 'left' : 'right' })
      }) },
      ...([-1, 1] as const).map(step => ({ id: `width-${step}`, label: step < 0 ? 'Narrower' : 'Wider',
        onSelect: modify(p => p.group.api.setSize({ width: Math.max(100, p.api.width + step * 80) })) })),
      ...([-1, 1] as const).map(step => ({ id: `height-${step}`, label: step < 0 ? 'Shorter' : 'Taller',
        onSelect: () => update(section, old => flow ? { ...old, minHeights: { ...old.minHeights,
          [id]: Math.min(10000, Math.max(48, (old.minHeights?.[id] ?? (id === 'kpis' ? heightFor(id) : estimate(id))) + step * 64)) },
        } : { ...old, height: Math.min(10000, Math.max(144, old.height + step * 64)) }) })),
    ]
  }
  const moveButton = (label: string, step: -1 | 1, disabled: boolean, move: () => void, section = false) =>
    <button class={styles.iconButton} type="button" aria-label={label} title={label} disabled={disabled}
      data-move={section ? undefined : step < 0 ? 'up' : 'down'} data-section-move={section ? '' : undefined} onClick={move}>
      <Icon data={step < 0 ? ArrowUp : ArrowDown} />
    </button>

  function panel(id: string) {
    const element = document.createElement('div')
    element.className = styles.dockContent
    element.id = `p-${id}`
    element.tabIndex = -1
    const [where, setWhere] = createSignal<{ section: string; stacked: boolean }>()
    const section = () => layout().find(section => section.id === where()?.section)!
    const params = () => section()?.tree.panels[id]?.params ?? {}
    const [cachedHeight, rememberHeight] = createSignal<number>()
    // A flowing panel takes the room its content needs: its layout height (or the one set with
    // Taller and Shorter) is the most it takes, so an empty, waiting or failed panel is a line or two.
    const height = () => section()?.minHeights?.[id] ?? (intrinsicHeight.has(id) ? undefined : flow ? defaultHeights.get(id) : estimate(id))
    let dispose: (() => void) | undefined
    const hide = () => {
      if (!dispose) return
      const measured = element.getBoundingClientRect().height
      if (flow && measured) rememberHeight(measured)
      dispose()
      dispose = undefined
      placeholder()
    }
    function placeholder() {
      if (flow && !dispose) element.style.minBlockSize = `${untrack(size)}px`
    }
    // An unmounted panel keeps its measured height, else its estimate, so a section jump lands on its target.
    const size = () => Math.min(height() ?? Infinity, cachedHeight() ?? (id === 'kpis' ? 192 : estimate(id)))
    createEffect(size, () => placeholder())
    placeholder()
    return {
      element, hide, setWhere, lease: 0,
      show() {
        const def = untrack(() => defs().get(id))
        if (!def || dispose) return
        element.style.removeProperty('min-block-size')
        const ctx = untrack(() => props.ctx)
        dispose = runWithOwner(owner, () => render(() => {
          const inScope = () => !props.shown || props.shown(def)
          const hideTitle = () => !editing() && (where()?.stacked || flow && def.id === 'kpis')
          return <Panel title={def.title} size={def.defaultSize} fill={!flow} flow={flow}
            height={flow ? undefined : height()} maxHeight={flow ? height() : undefined}
            heading={hideTitle() ? 'sr-only' : 'visible'} observeViewport={false}
            onHide={def.id === 'kpis' && hideTitle() ? undefined : () => hidePanel(where()!.section, id)}
            actions={<Show when={editing() && section()?.tree.panels[id]}><div class={styles.panelActions}>
              <span class={styles.grip} title="Drag to arrange panels" draggable="true" aria-hidden="true"
                onDragStart={event => startDrag(id, section().id, event)} onDragEnd={() => { drag = undefined }}>
                <Icon data={GripVertical} />
              </span>
              {moveButton(`Move ${def.title} up`, -1, panelOrder(section().tree)[0] === id,
                () => movePanel(section().id, id, -1))}
              {moveButton(`Move ${def.title} down`, 1, panelOrder(section().tree).at(-1) === id,
                () => movePanel(section().id, id, 1))}
              <Menu label={`Options for ${def.title}`} items={options(def, section().id, where()!.stacked)} />
              <Show when={defaults.length > 1}>
                <select class={styles.select} aria-label={`Move ${def.title} to section`} value="" onChange={event => {
                  const target = event.currentTarget.value
                  event.currentTarget.value = ''
                  if (target) change(() => moveBetween(id, section().id, target))
                }}>
                  <option value="">Move to section…</option>
                  <For each={defaults.filter(next => next.id !== section().id)}>{next => <option value={next.id}>{next.title}</option>}</For>
                </select>
              </Show>
            </div></Show>}>
            <Show when={inScope()} fallback={<ScopeNote def={def} ctx={ctx} />}>
              <Mounted def={def} ctx={props.ctx} params={params()} />
            </Show>
          </Panel>
        }, element))
      },
    }
  }
  const panels = new Map<string, ReturnType<typeof panel>>()
  const visibility = new Map<Element, ReturnType<typeof panel>>()
  // Mount near the viewport, but unmount only far away. One shared margin let
  // live height changes move edge panels in and out, which remounted their charts.
  const viewport = new IntersectionObserver(entries => {
    for (const entry of entries) if (entry.isIntersecting) visibility.get(entry.target)?.show()
  }, { rootMargin: '96px 0px' })
  const retained = new IntersectionObserver(entries => {
    for (const entry of entries) {
      if (!entry.isIntersecting && !entry.target.contains(document.activeElement)) visibility.get(entry.target)?.hide()
    }
  }, { rootMargin: '150% 0px' })
  const boxResize = new ResizeObserver(() => setWidth(root.clientWidth || 1200))
  onCleanup(() => {
    disposed = true
    viewport.disconnect()
    retained.disconnect()
    boxResize.disconnect()
    for (const box of panels.values()) box.hide()
  })

  function connect(id: string, section: string, host: HTMLElement, stacked: boolean) {
    let box = panels.get(id)
    if (!box) {
      box = runWithOwner(owner, () => panel(id))!
      panels.set(id, box)
    }
    const selection = box, element = selection.element
    const lease = ++selection.lease
    selection.setWhere({ section, stacked })
    if (element.parentNode !== host) {
      if (host.isConnected && element.isConnected && host.moveBefore) host.moveBefore(element, null)
      else host.append(element)
    }
    if (!visibility.has(element)) {
      visibility.set(element, selection)
      viewport.observe(element)
      retained.observe(element)
    }
    return () => queueMicrotask(() => {
      if (selection.lease !== lease || element.parentNode !== host || disposed) return
      viewport.unobserve(element)
      retained.unobserve(element)
      visibility.delete(element)
      selection.hide()
      element.remove()
      panels.delete(id)
    })
  }

  let drag: { section: string; id: string } | undefined
  function startDrag(panel: string, section: string, event: DragEvent) {
    if (!event.dataTransfer || !editing()) return
    drag = { id: panel, section }
    event.dataTransfer.setData('application/x-aictl-panel', panel)
    event.dataTransfer.effectAllowed = 'move'
  }
  function drop(to: string, event: DragEvent, { group, position, index }: Drop) {
    if (!drag || !editing()) return
    event.preventDefault()
    const { section, id } = drag
    drag = undefined
    change(() => untrack(() => {
      if (section !== to) {
        const direction = ({ left: 'left', right: 'right', top: 'above', bottom: 'below', center: 'within' } as const)[position]
        moveBetween(id, section, to, { referenceGroup: group, direction, index })
      } else {
        update(section, old => ({ ...old, tree: editTree(old, api => {
          const target = api.groups.find(entry => entry.id === group)
          if (target) api.getPanel(id)?.api.moveTo({ group: target, position, index })
        }) }))
        focusEdit(id)
      }
    }))
  }

  return <div ref={element => { root = element; boxResize.observe(root) }} class={styles.root}
    data-dock-mode={editing() ? 'editor' : 'static'} data-flow={flow ? '' : undefined}
    onKeyDown={event => {
      if (event.key === 'Escape' && editing() && !event.defaultPrevented && !document.querySelector(':popover-open')) {
        event.preventDefault()
        event.stopPropagation()
        void toggleEdit()
      }
    }}>
    <div class={styles.toolbar}>
      {props.heading}
      <button ref={toggle} class={editing() ? styles.button : styles.quiet} data-edit-layout type="button" aria-pressed={editing() ? 'true' : 'false'}
        aria-busy={pending() ? 'true' : 'false'} onClick={() => void toggleEdit()}>{editing() ? 'Done editing' : 'Edit layout'}</button>
      <Show when={hidden().length}><span class={styles.hiddenMenu}><Menu label={`Hidden (${hidden().length})`} items={[
        ...hidden().map(id => ({ id, label: `+ Restore ${title(id)}`, onSelect: () => restorePanels(id) })),
        { id: 'restore-all', label: 'Restore all', onSelect: () => restorePanels() },
      ]} /></span></Show>
      <Show when={editing()}>
        <Menu label="Add panel" disabled={!missing().length}
          items={missing().map(def => ({ id: def.id, label: def.title, onSelect: () => addPanel(def.id) }))} />
        <button class={styles.button} type="button" onClick={() => { store(untrack(defaultLayout)); announce('Default layout restored.') }}>
          Reset layout
        </button>
      </Show>
      <Show when={error()}><span role="alert">Could not change the layout. Try again.</span></Show>
    </div>
    <span class={styles.srOnly} role="status">{announcement()}</span>
    <For each={order()}>{id => {
      const state = () => layout().find(section => section.id === id)!
      const tree = () => state().tree
      const root = createMemo(() => showOnly(tree().grid.root, panel => drawn().has(panel)))
      const count = () => shownCount(state())
      return <section id={`sec-${id}`} class={styles.section} aria-labelledby={`title-${id}`} tabindex={-1}>
        <div class={styles.heading}>
          <h2 id={`title-${id}`}>
            <button type="button" class={flow && id === 'top' && !editing() && state().open ? styles.summaryFold : styles.disclosure}
              aria-expanded={state().open ? 'true' : 'false'} aria-label={flow && id === 'top' ? 'Overview summary' : undefined}
              aria-controls={`dock-${id}`} onClick={() => update(id, old => ({ ...old, open: !old.open }))}>
              <Icon data={state().open ? ChevronDown : ChevronRight} />
              <span class={flow && id === 'top' && !editing() && state().open ? styles.srOnly : undefined}>{names.get(id)}</span>
            </button>
          </h2>
          <Show when={!state().open}><span>{count()} panels</span></Show>
          <Show when={editing()}>
            {moveButton(`Move ${names.get(id)} section up`, -1, order()[0] === id, () => moveSection(id, -1), true)}
            {moveButton(`Move ${names.get(id)} section down`, 1, order().at(-1) === id, () => moveSection(id, 1), true)}
          </Show>
        </div>
        <div id={`dock-${id}`} hidden={!state().open} class={styles.dock} data-height={state().height}
          style={{ height: flow ? undefined : `${state().height}px` }}>
          <StaticDock node={root()} axis={tree().grid.orientation} width={width()} height={state().height} path={[]} flow={flow}
            editing={editing()} actions={{
              title,
              mount: (panel, host, stacked) => connect(panel, id, host, stacked),
              select: (group, panel) => update(id, section => ({ ...section, tree: selectTab(section.tree, group, panel) })),
              drag: (panel, event) => startDrag(panel, id, event),
              dragEnd: () => { drag = undefined },
              drop: (event, target) => drop(id, event, target),
              resize: (path, at, delta) => update(id, section => {
                const fitted = fitGrid(section.tree, untrack(width), section.height)
                return { ...section, tree: { ...fitted, grid: {
                  ...fitted.grid, root: resizeSplit(fitted.grid.root, path, fitted.grid.orientation, at, delta),
                } } }
              }),
            }} />
        </div>
        <Show when={!count() && state().open}><p class={styles.empty}>No panels in this section.</p></Show>
      </section>
    }}</For>
  </div>
}
