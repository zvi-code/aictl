import { createEffect, createUniqueId, Show } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { Icon } from './Icon'
import { createSize, ResizeGrip } from './Resizable'
import styles from './Drawer.module.css'

export function Drawer(props: {
  id?: string
  title: string
  open: boolean
  onClose: () => void
  onEscape?: () => void
  actions?: JSX.Element
  metadata?: JSX.Element
  resizable?: boolean
  children: JSX.Element
}) {
  const title = createUniqueId()
  // The drawer's width, kept per browser; at least 352 px (22rem) unless the window is narrower, at most the window.
  const width = createSize({ key: 'aictl.drawer.width', min: () => Math.min(352, innerWidth), max: () => innerWidth })
  let close!: HTMLButtonElement, frame!: HTMLElement
  createEffect(() => props.open, open => {
    if (!open) return
    const previous = document.activeElement
    close.focus()
    return () => { if (previous instanceof HTMLElement && previous.isConnected) previous.focus() }
  })
  return <aside ref={frame} id={props.id} class={styles.drawer} aria-labelledby={title} hidden={!props.open}
    style={props.resizable ? { '--drawer-width': width.size() ? `${width.size()}px` : '64rem' } : undefined}
    onKeyDown={event => {
      if (event.defaultPrevented || event.key !== 'Escape') return
      event.stopPropagation()
      event.preventDefault()
      ;(props.onEscape ?? props.onClose)()
    }}>
    <Show when={props.resizable}><ResizeGrip label="Drawer width" inline={width} edge="start" class={styles.grip}
      measure={() => frame.getBoundingClientRect()} /></Show>
    <header class={styles.header}>
      <h3 id={title}>{props.title}</h3>
      <div class={styles.actions}>{props.actions}<button ref={close} type="button" class={styles.close}
        aria-label={props.resizable ? 'Close' : `Close ${props.title}`} onClick={() => props.onClose()}><Icon glyph="close" /></button></div>
      <Show when={props.metadata}><div class={styles.metadata}>{props.metadata}</div></Show>
    </header>
    <div class={styles.body} role="region" aria-label="Drawer content" tabindex={0}><Show when={props.open}>{props.children}</Show></div>
  </aside>
}
