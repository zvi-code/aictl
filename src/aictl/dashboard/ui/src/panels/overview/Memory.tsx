import { createMemo, Show, untrack } from 'solid-js'
import type { ContextLocal } from '../../data/contract.gen'
import { nodeNoun } from '../../data/nodeNames'
import { PanelState } from '../../ui/PanelState'
import { pathLabels } from '../../ui/Table'
import { keyedRows } from '../kinds/model'
import { RowTable } from '../kinds/Rows'
import { SeriesView } from '../kinds/Series'
import { States } from '../kinds/States'
import type { KeyedRow, PanelProps } from '../types'
import { field, missing } from './aFields'
import { groupFigures, openFile, useContext } from './contextData'
import { memoryGroups } from './overviewMath'
import css from './overviewA.module.css'

type Entry = ContextLocal['memory']['entries'][number]
type Sample = ContextLocal['memory']['growth'][number]
export function instructionLabels(paths: readonly string[]) {
  return pathLabels(paths.filter(path => /(?:^|[\\/])(?:skill\.md|copilot-instructions\.md)$/i.test(path)),
    path => /(?:^|[\\/])skill\.md$/i.test(path) ? 2 : 1)
}

export default function Memory(props: PanelProps) {
  const context = untrack(() => useContext(props.ctx))
  const listing = createMemo(() => context.rows<Entry>('memory.entries'))
  const growth = createMemo(() => context.rows<Sample>('memory.growth'))
  const grouped = createMemo(() => {
    const entries = listing().value ?? []
    const labels = instructionLabels(entries.map(entry => entry.file))
    return memoryGroups(entries.map(entry => ({ ...entry, name: labels.get(entry.file) ?? entry.name })))
  })
  // A group row carries its files' figures, so no column reads "not available" on it.
  const rows = createMemo(() => grouped().flatMap(group => {
    const id = JSON.stringify(['source', group.source])
    const items = group.profiles.flatMap(profile => profile.items)
    const first: KeyedRow = { id, folded: grouped().length > 1,
      row: { name: group.label ?? missing, tokens: group.tokens, ...groupFigures(items) } }
    return [first, ...group.profiles.flatMap(profile => {
      const profileId = JSON.stringify(['profile', group.source, profile.profile])
      const header: KeyedRow = { id: profileId, parent: id, folded: profile.items.length > 5,
        row: { name: profile.profile || 'No profile', tokens: profile.tokens, ...groupFigures(profile.items) } }
      return [header, ...keyedRows({ state: 'ready', value: profile.items }, ['source', 'profile', 'file'])
        .map(row => ({ ...row, parent: profileId }))]
    })]
  }))
  const axis = createMemo(() => [...new Set(growth().value?.map(row => row.ts))].sort((a, b) => a - b))
  const series = createMemo(() => {
    const samples = new Map<string, Map<number, number>>()
    for (const point of growth().value ?? []) {
      const label = point.node_id ? nodeNoun(point.node_id) : 'Memory tokens'
      if (!samples.has(label)) samples.set(label, new Map())
      samples.get(label)!.set(point.ts, point.mem_tokens)
    }
    return [...samples].map(([label, points]) => ({ label, values: axis().map(ts => points.get(ts) ?? null) }))
  })
  return <>
    {/* Three figures count three things: they differ by design, so each says what it counts. */}
    <p class={css.note}>{props.ctx.scope() === 'local' ? 'Estimated file tokens. Growth uses its own time range.' :
      'Recorded file metadata. One line per reporting node; missing samples are gaps.'}{' '}
      The list holds the memory and instruction files of every tool; the growth line is the memory files each
      node counted at each sample; the context window map's memory category is one tool's memory files.</p>
    <Show when={listing().state !== 'loading' || growth().state !== 'loading'} fallback={<PanelState state="loading" inline />}>
    <SeriesView panel={props} label="Agent memory growth" description="Estimated tokens in memory files over time." time namedControls
      columns={() => series().map(({ label }, i) => field(String(i), label, 'memory.growth_chart'))}
      source={() => growth().value?.length ? { ...growth(), value: Object.fromEntries(series().map(({ values }, i) => [i, values])) } : growth()}
      axis={() => ({ ...growth(), value: growth().value == null ? undefined : axis() })}
      retry={context.retry} empty="No memory growth samples." />
    <States result={listing} empty={props.def.empty} retry={context.retry}>
      <RowTable panel={props} rows={rows()} action={entry => openFile(props.ctx, entry.row, 'file')} />
    </States>
    </Show>
  </>
}
