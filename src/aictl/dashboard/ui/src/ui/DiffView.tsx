import { createMemo, createSignal, For, Show } from 'solid-js'
import { Icon } from './Icon'
import { Segmented } from './Segmented'
import s from './diffView.module.css'

export type DiffLine = {
  kind: string; text: string; old_line?: number | null; new_line?: number | null
  /** Older recordings number only the affected side (the new side on a context line). */
  n?: number | null
}
type Line = { kind: 'add' | 'del' | 'ctx'; text: string; old?: number; next?: number; mark?: [number, number] }
type DisplayRow = { left?: Line; right?: Line; fold?: { at: number; count: number } }

function markChange(left: Line, right: Line) {
  const a = Array.from(left.text), b = Array.from(right.text)
  let start = 0, tail = 0
  while (start < a.length && start < b.length && a[start] === b[start]) start++
  while (tail < a.length - start && tail < b.length - start && a[a.length - tail - 1] === b[b.length - tail - 1]) tail++
  const prefix = a.slice(0, start).join('').length
  const suffix = tail ? a.slice(-tail).join('').length : 0
  if (prefix + suffix < left.text.length) left.mark = [prefix, left.text.length - suffix]
  if (prefix + suffix < right.text.length) right.mark = [prefix, right.text.length - suffix]
}

function prepare(rows: readonly DiffLine[]) {
  let old = 0, next = 0
  const lines = rows.map((r): Line => {
    const kind = r.kind === 'del' || r.kind === 'add' ? r.kind : 'ctx'
    if (kind !== 'add') old = r.old_line ?? (kind === 'del' ? r.n : undefined) ?? old + 1
    if (kind !== 'del') next = r.new_line ?? r.n ?? next + 1
    return { kind, text: r.text, old: kind === 'add' ? undefined : old, next: kind === 'del' ? undefined : next }
  })
  const blocks: { at: number; context: boolean; left: Line[]; right: Line[] }[] = []
  for (let i = 0; i < lines.length;) {
    const at = i
    if (lines[i].kind === 'ctx') {
      while (lines[i]?.kind === 'ctx') i++
      const context = lines.slice(at, i)
      blocks.push({ at, context: true, left: context, right: context })
    } else {
      while (lines[i]?.kind === 'del') i++
      const middle = i
      while (lines[i]?.kind === 'add') i++
      const left = lines.slice(at, middle), right = lines.slice(middle, i)
      for (let j = 0; j < Math.min(left.length, right.length); j++) markChange(left[j], right[j])
      blocks.push({ at, context: false, left, right })
    }
  }
  return blocks
}

function Cells(p: { line?: Line; side?: 'left' | 'right' }) {
  const sign = () => p.line?.kind === 'add' ? '+' : p.line?.kind === 'del' ? '−' : ''
  return <div class={s.cells} data-kind={p.line?.kind ?? 'empty'} data-side={p.side}>
    <Show when={p.side !== 'right'}><span class={s.number} aria-label="Old line">{p.line?.old}</span></Show>
    <Show when={p.side !== 'left'}><span class={s.number} aria-label="New line">{p.line?.next}</span></Show>
    <span class={s.sign}>{sign()}</span>
    <code class={s.text}><Show when={p.line?.mark} fallback={p.line?.text}>{mark =>
      <>{p.line!.text.slice(0, mark()[0])}<mark class={p.line?.kind === 'add' ? s.wordAdd : s.wordDel}>
        {p.line!.text.slice(...mark())}</mark>{p.line!.text.slice(mark()[1])}</>
    }</Show></code>
  </div>
}

const modes = [{ id: 'unified', label: 'Unified' }, { id: 'split', label: 'Split' }]
export function DiffView(p: { rows: readonly DiffLine[]; path?: string; addedCount?: number | null; removedCount?: number | null }) {
  const [mode, setMode] = createSignal('unified'), [wrap, setWrap] = createSignal(false)
  const [opened, open] = createSignal<ReadonlySet<number>>(new Set()), [copyState, setCopyState] = createSignal('')
  const blocks = createMemo(() => prepare(p.rows))
  const added = createMemo(() => p.addedCount ?? p.rows.filter(r => r.kind === 'add').length)
  const removed = createMemo(() => p.removedCount ?? p.rows.filter(r => r.kind === 'del').length)
  const active = () => Math.min(5, added() + removed())
  const green = () => !added() ? 0 : !removed() ? active() : Math.max(1, Math.min(active() - 1, Math.round(active() * added() / (added() + removed()))))
  const gutter = createMemo(() => {
    let high = 0
    for (const b of blocks()) {
      for (const line of b.left) high = Math.max(high, line.old ?? 0)
      for (const line of b.right) high = Math.max(high, line.next ?? 0)
    }
    return `${Math.max(3, String(high).length) + 1.5}ch`
  })
  const path = () => p.path?.replaceAll('\\', '/')
  const display = createMemo(() => {
    const result: DisplayRow[] = []
    for (const { at, context, left, right } of blocks()) {
      if (context || mode() === 'split') {
        for (let i = 0; i < Math.max(left.length, right.length); i++) {
          if (context && left.length > 8 && i === 3 && !opened().has(at)) {
            result.push({ fold: { at, count: left.length - 6 } })
            i = left.length - 4
          } else result.push({ left: left[i], right: right[i] })
        }
      } else {
        for (const line of left) result.push({ left: line })
        for (const line of right) result.push({ right: line })
      }
    }
    return result
  })
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(p.rows.map(r => (r.kind === 'add' ? '+' : r.kind === 'del' ? '-' : ' ') + r.text).join('\n'))
      setCopyState('Copied')
    } catch { setCopyState('Could not copy') }
  }
  return <section class={s.viewer} aria-label="Recorded diff">
    <header class={s.header}>
      <Show when={path()}>{value => <span class={s.filename} title={p.path}><Icon glyph="file" small />
        <span>{value().slice(0, value().lastIndexOf('/') + 1)}</span><b>{value().split('/').pop()}</b></span>}</Show>
      <span class={s.added} aria-label={`${added()} additions`}>+{added()}</span>
      <span class={s.removed} aria-label={`${removed()} deletions`}>−{removed()}</span>
      <span class={s.meter} aria-hidden="true"><For each={[0, 1, 2, 3, 4]}>{i =>
        <i data-kind={i < green() ? 'add' : i < active() ? 'del' : 'ctx'} />}</For></span>
      <div class={s.tools}><Segmented label="Diff layout" options={modes} value={mode()} onChange={setMode} />
        <button type="button" class={s.button} aria-pressed={wrap() ? 'true' : 'false'} onClick={() => setWrap(v => !v)}>Wrap</button>
        <button type="button" class={s.button} onClick={copy}><Icon glyph="copy" small />Copy</button>
        <Show when={copyState()}><span role="status">{copyState()}</span></Show>
      </div>
    </header>
    <Show when={p.rows.length} fallback={<p class={s.empty}>No recorded diff lines.</p>}>
      <div class={s.scroll} tabindex={0} role="region" aria-label="Diff lines">
        <div class={s.sheet} data-split={mode() === 'split' ? 'true' : undefined} data-wrap={wrap() ? 'true' : undefined} style={{ '--gutter': gutter() }}>
          <Show when={mode() === 'split'}><div class={s.sideHead}>Old</div><div class={s.sideHead}>New</div></Show>
          <For each={display()}>{row => <Show when={row.fold} fallback={<Show when={mode() === 'split'}
            fallback={<Cells line={row.left ?? row.right} />}><Cells side="left" line={row.left} /><Cells side="right" line={row.right} /></Show>}>
            {fold => <button type="button" class={s.fold} onClick={() => open(before => new Set(before).add(fold().at))}>
              ⋯ Show {fold().count} unchanged lines</button>}
          </Show>}</For>
        </div>
      </div>
    </Show>
  </section>
}
