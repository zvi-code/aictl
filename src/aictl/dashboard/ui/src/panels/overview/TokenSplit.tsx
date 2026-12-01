import { createMemo, createSignal, For, Show, untrack } from 'solid-js'
import type { ContextLocal } from '../../data/contract.gen'
import { fmtNum } from '../../design/format'
import { nodeName, nodeTitle } from '../../data/nodeNames'
import { keyedRows, presentation } from '../kinds/model'
import { RowTable } from '../kinds/Rows'
import { States } from '../kinds/States'
import type { PanelProps } from '../types'
import { missing, tokens } from './aFields'
import { loadLabel, loadSplit, openFile, useContext } from './contextData'
import { colorFor, legendTotals } from './categoryColours'
import css from './overviewA.module.css'

type Category = ContextLocal['categories'][number] & { node_id?: string }
type FileSet = ContextLocal['files'][number]
const idOf = (row: Category) => JSON.stringify([row.node_id, row.tool])
export default function TokenSplit(props: PanelProps) {
  const { ctx, def } = untrack(() => props)
  const context = useContext(ctx)
  const read = createMemo(() => context.rows<Category>('categories'))
  const inventory = createMemo(() => context.rows<FileSet>('files'))
  const [picked, setPicked] = createSignal<{ group: string; category: string }>()
  const group = () => read().value?.find(row => idOf(row) === picked()?.group)
  const files = createMemo(() => {
    const current = group()
    if (!current) return
    const set = inventory().value?.find(row => row.tool === current.tool && row.node_id === current.node_id)
    if (!Array.isArray(set?.files)) return
    const matches = set.files.filter(row => row.kind === picked()?.category)
    return { matches, set }
  })
  const format = (value: unknown) => typeof value === 'number' ? presentation(ctx, tokens('', 'Tokens')).format(value) : missing
  const choose = (row: Category, category: string) =>
    setPicked(old => old?.group === idOf(row) && old.category === category ? undefined : { group: idOf(row), category })
  // A row names its node only when the rows come from two nodes or more.
  const severalNodes = createMemo(() => new Set((read().value ?? []).flatMap(row => row.node_id ? [row.node_id] : [])).size > 1)
  const legend = createMemo(() => legendTotals('category', (read().value ?? []).flatMap(row =>
    Array.isArray(row.kinds) ? row.kinds.map(entry => ({ key: entry.kind, tokens: entry.tokens, files: entry.files })) : [])))
  return <States result={read} empty={def.empty} retry={context.retry} reserveStaleSpace>
    <p class={css.note}>Estimated tokens in the files each tool can load into the model. Select a category to see its files.</p>
    <ul class={css.legend} aria-label="Categories, all tools">
      <For each={legend()} keyed={item => item.key}>{item => <li data-legend={item().key}>
        <span class={css.swatch} style={{ background: item().colour }} aria-hidden="true" />
        {item().key} · {format(item().tokens)} tokens · {item().files == null ? missing : fmtNum(item().files)} files
      </li>}</For>
    </ul>
    <For each={read().value} keyed={idOf}>{value => {
      const categories = () => Array.isArray(value().kinds) ? value().kinds : []
      const selected = (category: string) => picked()?.group === idOf(value()) && picked()?.category === category
      return <div class={css.group}>
        <strong title={value().node_id ? `Node ${nodeTitle(value().node_id)}` : undefined}>{value().label || value().tool}{value().node_id && severalNodes() ? ` · ${nodeName(value().node_id)}` : ''}</strong>
        <p class={css.note}>{format(value().tokens)} tokens in {fmtNum(value().files)} files · {loadSplit(value(), format)}</p>
        <div class={css.bar}>
          <For each={categories().filter(category => category.tokens > 0)} keyed={entry => entry.kind}>
            {entry => <button type="button" class={css.button} data-kind={entry().kind}
              style={{ 'flex-grow': entry().tokens, background: colorFor('category', entry().kind) }}
              title={`${entry().kind}: ${format(entry().tokens)} tokens in ${fmtNum(entry().files)} files · ${loadSplit(entry(), format)}`}
              aria-pressed={selected(entry().kind) ? 'true' : 'false'} aria-label={`${value().tool}: ${entry().kind}, ${format(entry().tokens)} tokens`}
              onClick={() => choose(value(), entry().kind)} />}
          </For>
        </div>
        <div class={css.controls}><For each={categories()} keyed={entry => entry.kind}>{entry =>
          <button type="button" class={css.button} aria-pressed={selected(entry().kind) ? 'true' : 'false'}
            title={loadSplit(entry(), format)}
            onClick={() => choose(value(), entry().kind)}><span class={css.swatch} style={{ background: colorFor('category', entry().kind) }}
              aria-hidden="true" />{entry().kind} · {format(entry().tokens)}</button>}</For>
        </div>
      </div>
    }}</For>
    <Show when={group()}>
      <h4>Files: {picked()?.category}</h4>
      <States result={() => {
        const state = inventory(), matches = files()?.matches
        if (state.state !== 'ready') return state
        return { state: matches == null ? 'unavailable' : matches.length ? 'ready' : 'empty' }
      }} empty="No files of this category are listed." retry={context.retry}>
        <RowTable panel={props} label={`Files: ${picked()?.category}`}
          rows={keyedRows({ state: 'ready', value: files()?.matches.map(row => ({ ...row, load: loadLabel(row.load), node_id: group()?.node_id })) }, ['path'])}
          action={entry => openFile(ctx, entry.row)} />
      </States>
      <Show when={files()?.set.truncated}><p class={css.note}>The inventory lists only the largest files.</p></Show>
    </Show>
  </States>
}
