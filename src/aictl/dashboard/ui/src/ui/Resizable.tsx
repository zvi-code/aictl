import { createSignal, Show, untrack } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { clampSize, readSize, writeSize } from './resizeState'
import styles from './Resizable.module.css'

const storage = () => { try { return localStorage } catch { return undefined } }

export interface SizeOptions {
  /** The localStorage key the size is kept under. */
  key: string
  /** Bounds in px; a function is read at each change, so a bound can follow the window. */
  min: number | (() => number)
  max: number | (() => number)
  /** How far one arrow key press moves the edge, in px. */
  step?: number
}
export type Size = ReturnType<typeof createSize>

/** One size the reader gives a box along one axis, in px, kept per browser. No size is the box's default size. */
export function createSize(options: SizeOptions) {
  const bound = (value: number | (() => number)) => typeof value === 'function' ? value() : value
  const [size, setSize] = createSignal<number | undefined>(readSize(storage(), options.key))
  const bounds = () => ({ min: bound(options.min), max: bound(options.max) })
  /** Set the size within its bounds, or back to the default with no value. Returns the size set. */
  const set = (next?: number) => {
    const value = next == null || !Number.isFinite(next) ? undefined : clampSize(next, bounds())
    setSize(value)
    writeSize(storage(), options.key, value)
    return value
  }
  return { size, set, reset: () => set(undefined), bounds, step: options.step ?? 32 }
}

/**
 * The one grip of every resizable box: drag it, or focus it and press the arrow keys; Home or a
 * double click returns the default size. With both sizes it is the corner grip, for the pointer
 * only (the two edge grips serve the keyboard). `measure` gives the size drawn now, the start of a
 * drag or a key step.
 */
export function ResizeGrip(props: {
  label: string
  block?: Size
  inline?: Size
  /** The inline edge the grip sits on: moving the edge outward grows the box. */
  edge?: 'start' | 'end'
  measure: () => { width: number; height: number }
  class?: string
}) {
  const corner = () => !!(props.block && props.inline)
  const axis = () => corner() ? 'both' : props.block ? 'block' : 'inline'
  const [dragging, setDragging] = createSignal(false)
  let drag: { x: number; y: number; width: number; height: number; sign: number } | undefined
  /** +1 when moving right grows the inline size, -1 when moving left does. */
  const inlineSign = (node: Element) => (props.edge === 'start') !== (getComputedStyle(node).direction === 'rtl') ? -1 : 1
  const reset = () => { props.block?.reset(); props.inline?.reset() }
  const end = () => { drag = undefined; setDragging(false) }
  const one = () => props.block ?? props.inline
  return <span role={corner() ? undefined : 'separator'} aria-hidden={corner() ? 'true' : undefined}
    tabindex={corner() ? undefined : 0} aria-label={corner() ? undefined : props.label}
    title={`${props.label}: drag${corner() ? '' : ', or press the arrow keys'}; double-click${corner() ? '' : ' or Home'} for the default size`}
    aria-orientation={corner() ? undefined : props.block ? 'horizontal' : 'vertical'}
    aria-valuenow={corner() ? undefined : one()?.size()} aria-valuemin={corner() ? undefined : one()?.bounds().min}
    aria-valuemax={corner() ? undefined : one()?.bounds().max}
    class={`${styles.grip} ${styles[axis()]}${props.class ? ` ${props.class}` : ''}`} data-resize-grip={axis()}
    data-dragging={dragging() ? '' : undefined}
    onPointerDown={event => {
      if (event.button !== 0) return
      const box = props.measure()
      drag = { x: event.clientX, y: event.clientY, width: box.width, height: box.height, sign: inlineSign(event.currentTarget) }
      event.currentTarget.setPointerCapture?.(event.pointerId)
      setDragging(true)
      event.preventDefault()
    }}
    onPointerMove={event => {
      if (!drag) return
      props.inline?.set(drag.width + (event.clientX - drag.x) * drag.sign)
      props.block?.set(drag.height + (event.clientY - drag.y))
    }}
    onPointerUp={end} onPointerCancel={end} onLostPointerCapture={end}
    onDblClick={reset}
    onKeyDown={event => {
      if (event.key === 'Home') { event.preventDefault(); reset(); return }
      const box = props.measure()
      const horizontal = event.key === 'ArrowLeft' ? -1 : event.key === 'ArrowRight' ? 1 : 0
      const vertical = event.key === 'ArrowUp' ? -1 : event.key === 'ArrowDown' ? 1 : 0
      const inline = props.inline && horizontal ? horizontal * inlineSign(event.currentTarget) : 0
      const block = props.block && vertical ? vertical : 0
      if (!inline && !block) return
      event.preventDefault()
      if (inline) props.inline!.set(box.width + inline * props.inline!.step)
      if (block) props.block!.set(box.height + block * props.block!.step)
    }} />
}

/**
 * A box the reader sizes: its height by the bottom edge, its width by the end edge, both by the
 * corner. Each size is kept per browser under `aictl-size:<id>:<axis>` and given to the content as
 * `--size-block` and `--size-inline` (px). Without `target` the box takes the sizes itself; with it,
 * the element `target` selects inside takes them in its own CSS (`var(--size-block, <default>)`),
 * and is the one measured. `disabled` hides the grips while another rule sizes the box (expanded,
 * full screen); the kept sizes stay for later.
 */
export function Resizable(props: {
  id: string
  label: string
  block?: Omit<SizeOptions, 'key'>
  inline?: Omit<SizeOptions, 'key'>
  target?: string
  disabled?: boolean
  class?: string
  children: JSX.Element
}) {
  const { block, inline } = untrack(() => ({
    block: props.block && createSize({ ...props.block, key: `aictl-size:${props.id}:block` }),
    inline: props.inline && createSize({ ...props.inline, key: `aictl-size:${props.id}:inline` }),
  }))
  let content!: HTMLDivElement
  const measure = () => {
    const node = (props.target && content.querySelector(props.target)) || content
    const { width, height } = node.getBoundingClientRect()
    return { width, height }
  }
  const px = (value?: number) => value == null ? undefined : `${value}px`
  return <div class={`${styles.frame}${props.class ? ` ${props.class}` : ''}`} data-resizable={props.id}
    data-self={props.target ? undefined : ''} data-grips={props.disabled ? undefined : [block && 'block', inline && 'inline'].filter(Boolean).join(' ')}
    style={{ '--size-block': px(block?.size()), '--size-inline': px(inline?.size()) }}>
    <div ref={content} class={styles.content}>{props.children}</div>
    <Show when={!props.disabled}>
      <Show when={block}>{size => <ResizeGrip label={`${props.label} height`} block={size()} measure={measure} class={styles.bottom} />}</Show>
      <Show when={inline}>{size => <ResizeGrip label={`${props.label} width`} inline={size()} measure={measure} class={styles.end} />}</Show>
      <Show when={block && inline}>
        <ResizeGrip label={`${props.label} size`} block={block} inline={inline} measure={measure} class={styles.cornerAt} />
      </Show>
    </Show>
  </div>
}
