// @vitest-environment jsdom
import { readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { flush } from 'solid-js'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Drawer } from '../../src/ui/Drawer'
import { Resizable } from '../../src/ui/Resizable'
import { clampSize, readSize, writeSize } from '../../src/ui/resizeState'
import { installDom, key, MemoryStorage, mount, pointer } from './dom'

const rect = HTMLElement.prototype.getBoundingClientRect
/** Every element is drawn 300 px wide and 200 px tall, so a drag starts from those sizes. */
beforeEach(() => {
  installDom()
  HTMLElement.prototype.getBoundingClientRect = () =>
    ({ x: 0, y: 0, left: 0, top: 0, right: 300, bottom: 200, width: 300, height: 200, toJSON() {} }) as DOMRect
})
afterEach(() => { HTMLElement.prototype.getBoundingClientRect = rect })

const pointerAt = (target: Element, type: string, clientX: number, clientY: number) => pointer(target, type, clientX, { clientY })
const box = (extra: { inline?: boolean; target?: string; disabled?: boolean } = {}) => mount(() =>
  <Resizable id="test" label="Steps" block={{ min: 100, max: 500, step: 20 }} target={extra.target} disabled={extra.disabled}
    inline={extra.inline ? { min: 150, max: 600 } : undefined}>
    <div data-list>rows</div>
  </Resizable>)
const frame = (host: Element) => host.querySelector<HTMLElement>('[data-resizable="test"]')!
const grip = (host: Element, axis: string) => host.querySelector<HTMLElement>(`[data-resize-grip="${axis}"]`)!

describe('The resize primitive: a box the reader sizes', () => {
  it('a drag of the bottom edge sets the height, kept within its bounds and remembered', () => {
    const { host, dispose } = box()
    const edge = grip(host, 'block')
    expect(edge.getAttribute('role')).toBe('separator')
    expect(edge.getAttribute('aria-label')).toBe('Steps height')
    expect(edge.getAttribute('aria-orientation')).toBe('horizontal')
    expect(frame(host).style.getPropertyValue('--size-block')).toBe('')
    pointerAt(edge, 'pointerdown', 10, 50)
    pointerAt(edge, 'pointermove', 10, 130)
    expect(frame(host).style.getPropertyValue('--size-block')).toBe('280px')
    expect(edge.getAttribute('aria-valuenow')).toBe('280')
    expect(localStorage.getItem('aictl-size:test:block')).toBe('280')
    pointerAt(edge, 'pointermove', 10, 2000)
    expect(frame(host).style.getPropertyValue('--size-block')).toBe('500px')
    pointerAt(edge, 'pointermove', 10, -2000)
    expect(frame(host).style.getPropertyValue('--size-block')).toBe('100px')
    pointerAt(edge, 'pointerup', 10, -2000)
    // A move after the drag ended changes nothing.
    pointerAt(edge, 'pointermove', 10, 300)
    expect(frame(host).style.getPropertyValue('--size-block')).toBe('100px')
    dispose()
  })

  it('the arrow keys step the size from the drawn size; Home and a double click return the default', () => {
    const { host, dispose } = box()
    const edge = grip(host, 'block')
    expect(edge.tabIndex).toBe(0)
    key(edge, 'ArrowDown')
    expect(frame(host).style.getPropertyValue('--size-block')).toBe('220px')
    key(edge, 'ArrowUp')
    expect(frame(host).style.getPropertyValue('--size-block')).toBe('180px')
    key(edge, 'ArrowLeft')
    expect(frame(host).style.getPropertyValue('--size-block')).toBe('180px')
    key(edge, 'Home')
    expect(frame(host).style.getPropertyValue('--size-block')).toBe('')
    expect(localStorage.getItem('aictl-size:test:block')).toBeNull()
    key(edge, 'ArrowDown')
    edge.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
    flush()
    expect(frame(host).style.getPropertyValue('--size-block')).toBe('')
    expect(localStorage.getItem('aictl-size:test:block')).toBeNull()
    dispose()
  })

  it('reads the remembered size back when the box is drawn again', () => {
    localStorage.setItem('aictl-size:test:block', '333')
    const { host, dispose } = box()
    expect(frame(host).style.getPropertyValue('--size-block')).toBe('333px')
    dispose()
  })

  it('ignores a stored size that is not a positive number', () => {
    localStorage.setItem('aictl-size:test:block', 'tall')
    const { host, dispose } = box()
    expect(frame(host).style.getPropertyValue('--size-block')).toBe('')
    dispose()
  })

  it('still resizes when the browser storage throws', () => {
    const broken = new MemoryStorage()
    broken.getItem = () => { throw new Error('denied') }
    broken.setItem = () => { throw new Error('denied') }
    broken.removeItem = () => { throw new Error('denied') }
    Object.defineProperty(globalThis, 'localStorage', { value: broken, configurable: true, writable: true })
    const { host, dispose } = box()
    const edge = grip(host, 'block')
    key(edge, 'ArrowDown')
    expect(frame(host).style.getPropertyValue('--size-block')).toBe('220px')
    key(edge, 'Home')
    expect(frame(host).style.getPropertyValue('--size-block')).toBe('')
    dispose()
  })

  it('with a width too, the end edge sets the width and the corner sets both', () => {
    const { host, dispose } = box({ inline: true })
    const end = grip(host, 'inline')
    expect(end.getAttribute('aria-orientation')).toBe('vertical')
    key(end, 'ArrowRight')
    expect(frame(host).style.getPropertyValue('--size-inline')).toBe('332px')
    key(end, 'ArrowLeft')
    expect(frame(host).style.getPropertyValue('--size-inline')).toBe('268px')
    const corner = grip(host, 'both')
    // The corner is for the pointer; the two edges carry the keyboard.
    expect(corner.getAttribute('aria-hidden')).toBe('true')
    expect(corner.hasAttribute('tabindex')).toBe(false)
    pointerAt(corner, 'pointerdown', 100, 100)
    pointerAt(corner, 'pointermove', 150, 120)
    expect(frame(host).style.getPropertyValue('--size-inline')).toBe('350px')
    expect(frame(host).style.getPropertyValue('--size-block')).toBe('220px')
    pointerAt(corner, 'pointerup', 150, 120)
    corner.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
    flush()
    expect(frame(host).style.getPropertyValue('--size-inline')).toBe('')
    expect(frame(host).style.getPropertyValue('--size-block')).toBe('')
    dispose()
  })

  it('has no grips while another rule sizes the box, and keeps the size for later', () => {
    localStorage.setItem('aictl-size:test:block', '333')
    const { host, dispose } = box({ disabled: true })
    expect(host.querySelector('[data-resize-grip]')).toBeNull()
    expect(frame(host).style.getPropertyValue('--size-block')).toBe('333px')
    dispose()
  })
})

describe('The session drawer keeps its width on the shared grip', () => {
  const drawer = () => mount(() => <Drawer title="Session" open resizable onClose={() => {}}><p>body</p></Drawer>)

  it('the left edge widens the drawer, remembered under the same key as before; a double click restores it', () => {
    localStorage.setItem('aictl.drawer.width', '700')
    const { host, dispose } = drawer()
    const aside = host.querySelector('aside')!
    expect(aside.style.getPropertyValue('--drawer-width')).toBe('700px')
    const edge = host.querySelector<HTMLElement>('[role="separator"][aria-label="Drawer width"]')!
    key(edge, 'ArrowLeft')
    // From the drawn width (300 px here), the start edge moves out by one step.
    expect(aside.style.getPropertyValue('--drawer-width')).toBe('352px')
    key(edge, 'ArrowLeft')
    expect(localStorage.getItem('aictl.drawer.width')).toBe('352')
    pointer(edge, 'pointerdown', 500)
    pointer(edge, 'pointermove', 300)
    expect(aside.style.getPropertyValue('--drawer-width')).toBe('500px')
    pointer(edge, 'pointermove', -5000)
    expect(aside.style.getPropertyValue('--drawer-width')).toBe(`${innerWidth}px`)
    pointer(edge, 'pointerup', -5000)
    edge.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
    flush()
    expect(aside.style.getPropertyValue('--drawer-width')).toBe('64rem')
    expect(localStorage.getItem('aictl.drawer.width')).toBeNull()
    dispose()
  })
})

describe('resizeState', () => {
  it('clamps to the bounds, the room winning over the minimum', () => {
    expect(clampSize(50, { min: 100, max: 400 })).toBe(100)
    expect(clampSize(450.6, { min: 100, max: 400 })).toBe(400)
    expect(clampSize(250.4, { min: 100, max: 400 })).toBe(250)
    expect(clampSize(500, { min: 352, max: 300 })).toBe(300)
  })

  it('reads only positive numbers and removes the key for no size', () => {
    const store = new MemoryStorage()
    expect(readSize(store, 'k')).toBeUndefined()
    writeSize(store, 'k', 240)
    expect(readSize(store, 'k')).toBe(240)
    for (const raw of ['', '0', '-4', 'NaN', 'wide']) {
      store.setItem('k', raw)
      expect(readSize(store, 'k')).toBeUndefined()
    }
    writeSize(store, 'k', undefined)
    expect(store.getItem('k')).toBeNull()
    expect(readSize(undefined, 'k')).toBeUndefined()
  })
})

describe('One grip look, and the Flow steps take the size', () => {
  const source = (path: string) => readFileSync(resolve(__dirname, '../../src', path), 'utf8')
  const files = (dir: string): string[] => readdirSync(resolve(__dirname, '../../src', dir), { withFileTypes: true })
    .flatMap(entry => entry.isDirectory() ? files(`${dir}/${entry.name}`) : entry.name.endsWith('.css') ? [`${dir}/${entry.name}`] : [])

  it('only the shared grip look sets a resize cursor, so a new grip composes it instead of drawing its own', () => {
    const all = files('.')
    expect(all).toContain('./ui/Resizable.module.css')
    const own = all.filter(path => !path.endsWith('ui/Resizable.module.css') && /cursor:\s*[a-z]*-resize/.test(source(path)))
    expect(own).toEqual([])
  })

  it('the Flow list and chart read the height the reader set, under the expanded and full-screen fill', () => {
    const css = source('drawer/flow.module.css')
    for (const rule of ['\n.list {', '\n.chartList {']) {
      const start = css.indexOf(rule)
      expect(start).toBeGreaterThan(-1)
      expect(css.slice(start, css.indexOf('}', start))).toContain('block-size: var(--box-fill, var(--size-block, ')
    }
    expect(source('drawer/tabs/Flow.tsx')).toMatch(/<Resizable id="flow-steps"[^>]*target=\{`\.\$\{styles\.list\}, \.\$\{styles\.chartList\}`\}/)
  })
})
