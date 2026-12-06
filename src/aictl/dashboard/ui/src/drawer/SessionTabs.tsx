import { createEffect, createMemo, createSignal, createUniqueId, For, Show } from 'solid-js'
import type { Tab } from '../ui/Tabs'
import { moveFocus } from '../ui/keyboard'
import { fmtN } from '../design/format'
import { Icon } from '../ui/Icon'
import styles from './sessionTabs.module.css'

export type SessionTab = Tab & {
  count?: () => number | undefined; counted?: boolean; unavailable?: () => string | undefined
}

const primary = ['flow', 'process', 'thinking', 'changes', 'errors', 'context', 'instructions', 'v2']
const rank = (id: string, selected: string) => primary.includes(id) ? primary.indexOf(id) : id === selected ? primary.length : primary.length + 2
const groups = [
  ['Conversation & Turns', ['overview', 'transcript', 'timeline', 'turns']],
  ['Tools, Files & Git', ['tools', 'artifacts', 'commits']],
  ['Agents & Runtime', ['team', 'procs', 'integrations', 'native']],
  ['Diagnostics & KQL', ['convergence', 'investigation', 'events', 'evidence', 'otel', 'kql']],
] as const
export function sessionTabMenu(items: readonly SessionTab[], filter: string) {
  const query = filter.trim().toLowerCase()
  return groups.map(([label, ids]) => ({ label, items: items.filter(item =>
    (ids as readonly string[]).includes(item.id) && `${item.label} ${item.id} ${label}`.toLowerCase().includes(query)) }))
    .filter(group => group.items.length)
}

export function SessionTabs(props: {
  items: readonly SessionTab[]; value: string; onChange: (id: string) => void
}) {
  const base = createUniqueId()
  const [focus, setFocus] = createSignal<string>()
  const [open, setOpen] = createSignal(false), [filter, setFilter] = createSignal('')
  const menu = createMemo(() => sessionTabMenu(props.items, filter()))
  const secondary = () => props.items.filter(item => !primary.includes(item.id)).length
  const ordered = createMemo(() => {
    const selected = props.value
    return [...props.items].sort((a, b) => rank(a.id, selected) - rank(b.id, selected))
  })
  const tabId = (id: string) => `${base}-${id}-tab`
  let list!: HTMLDivElement, track!: HTMLDivElement, divider!: HTMLSpanElement
  let dropdown!: HTMLDivElement, trigger!: HTMLButtonElement, search!: HTMLInputElement
  // The first page ends after the promoted tab. All other tabs remain reachable by native horizontal scrolling.
  const measure = () => {
    const rtl = getComputedStyle(track).direction === 'rtl'
    const width = rtl ? track.offsetWidth - divider.offsetLeft : divider.offsetLeft
    list.style.inlineSize = `${width}px`
  }
  createEffect(() => props.items, () => {
    const resize = new ResizeObserver(measure)
    for (const tab of track.querySelectorAll('button')) resize.observe(tab)
    measure()
    return () => resize.disconnect()
  })
  createEffect(() => props.value, id => {
    measure()
    const tab = list.querySelector<HTMLButtonElement>(`[data-tab="${id}"]`)
    list.scrollLeft = 0
    if (tab && list.clientWidth) {
      const bounds = list.getBoundingClientRect(), selected = tab.getBoundingClientRect()
      if (selected.right > bounds.right) list.scrollLeft += selected.right - bounds.right
      else if (selected.left < bounds.left) list.scrollLeft += selected.left - bounds.left
    }
  })
  const close = () => { setOpen(false); setFilter('') }
  createEffect(open, shown => {
    if (!shown) return
    search.focus()
    const outside = (e: PointerEvent) => { if (!dropdown.contains(e.target as Node)) close() }
    document.addEventListener('pointerdown', outside, true)
    return () => document.removeEventListener('pointerdown', outside, true)
  })
  const badge = (item: SessionTab, id?: string) => {
    const count = () => item.count?.()
    return <Show when={count() != null} fallback={<Show when={item.counted}><span class={styles.badge} data-reserved aria-hidden="true" /></Show>}>
      <span class={styles.badge} title={count()?.toLocaleString()} id={id}>{fmtN(count())}</span>
    </Show>
  }
  return <div class={styles.tabs}>
    <div class={styles.bar}>
    <div ref={list} role="tablist" aria-label="Session views" aria-owns={ordered().map(item => tabId(item.id)).join(' ')} class={styles.list}
      onFocusOut={event => {
        if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setFocus(undefined)
      }}
      onKeyDown={event => {
        const rtl = getComputedStyle(event.currentTarget).direction === 'rtl'
        moveFocus(event, ordered().flatMap(item => {
          const button = list.querySelector<HTMLButtonElement>(`[data-tab="${item.id}"]`)
          return button && !button.disabled ? [button] : []
        }),
          rtl ? 'ArrowRight' : 'ArrowLeft', rtl ? 'ArrowLeft' : 'ArrowRight')
      }}>
      <div ref={track} class={styles.track}>
      <For each={props.items}>{item => {
        const id = `${base}-${item.id}`
        const unavailable = () => item.unavailable?.()
        return <button type="button" role="tab" class={styles.tab} id={tabId(item.id)}
            data-tab={item.id} data-promoted={!primary.includes(item.id) && item.id === props.value ? '' : undefined}
            style={{ order: rank(item.id, props.value) }}
            aria-label={item.label} aria-controls={`${id}-panel`} aria-describedby={item.count?.() == null ? undefined : `${id}-count`}
            aria-selected={props.value === item.id ? 'true' : 'false'} disabled={item.disabled}
            // A tab that cannot show anything here stays focusable and keeps its hover, which says why.
            aria-disabled={unavailable() ? 'true' : undefined} title={unavailable()}
            tabindex={(focus() ?? props.value) === item.id ? 0 : -1}
            onFocus={() => setFocus(item.id)} onClick={() => { if (!unavailable()) props.onChange(item.id) }}>
            <Show when={item.glyph}>{glyph => <Icon glyph={glyph()} small />}</Show>
            {item.id === 'v2' ? 'Forensics' : item.id === 'errors' ? 'Failures' : item.label}
            {badge(item, `${id}-count`)}
          </button>
      }}</For>
      <span ref={divider} aria-hidden="true" style={{ order: primary.length + 1 }} />
      </div>
    </div>
    <div ref={dropdown} class={styles.dropdown} onFocusOut={e => {
      if (e.relatedTarget && !e.currentTarget.contains(e.relatedTarget as Node)) close()
    }} onKeyDown={e => {
      if (!open()) return
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); trigger.focus(); return }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        const buttons = Array.from(dropdown.querySelectorAll<HTMLButtonElement>('[role=menuitem]:not(:disabled)'))
        if (e.target === search && e.key === 'ArrowUp') { e.preventDefault(); buttons.at(-1)?.focus() }
        else moveFocus(e, buttons, 'ArrowUp', 'ArrowDown')
      }
    }}>
      <button ref={trigger} class={styles.more} type="button" aria-haspopup="menu" aria-expanded={open() ? 'true' : 'false'}
        aria-controls={open() ? `${base}-menu` : undefined} onClick={() => open() ? close() : setOpen(true)}
        onKeyDown={e => { if (!open() && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) { e.preventDefault(); setOpen(true) } }}>
        More ({secondary()}) <span aria-hidden="true">▾</span>
      </button>
      <Show when={open()}><div class={styles.popup}>
        <input ref={search} class={styles.search} type="search" aria-label="Filter session views" placeholder="Find a view…"
          value={filter()} onInput={e => setFilter(e.currentTarget.value)} />
        <div id={`${base}-menu`} role="menu" aria-label="More session views" class={styles.menu}>
          <For each={menu()} fallback={<p role="status">No matching views.</p>}>{group =>
            <div role="group" aria-label={group.label}>
              <strong class={styles.group}>{group.label}</strong>
              <For each={group.items}>{item => <button type="button" role="menuitem" class={styles.option} aria-label={item.label}
                aria-describedby={item.count?.() == null ? undefined : `${base}-${item.id}-menu-count`}
                disabled={item.disabled} aria-disabled={item.unavailable?.() ? 'true' : undefined} title={item.unavailable?.()}
                onClick={() => {
                  if (item.unavailable?.()) return
                  props.onChange(item.id); close()
                  queueMicrotask(() => list.querySelector<HTMLButtonElement>(`[data-tab="${item.id}"]`)?.focus())
                }}>
                <Show when={item.glyph}>{glyph => <Icon glyph={glyph()} small />}</Show>{item.label}{badge(item, `${base}-${item.id}-menu-count`)}
              </button>}</For>
            </div>}
          </For>
        </div>
      </div></Show>
    </div>
    </div>
    <For each={props.items}>{item =>
      <div role="tabpanel" class={styles.content} id={`${base}-${item.id}-panel`}
        aria-labelledby={`${base}-${item.id}-tab`} hidden={props.value !== item.id} tabindex={0}>
        <Show when={props.value === item.id}>{item.content()}</Show>
      </div>
    }</For>
  </div>
}
