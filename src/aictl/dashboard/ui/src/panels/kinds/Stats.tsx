import { createMemo, For, Show } from 'solid-js'
import { fmtMs, fmtN, fmtUsd } from '../../design/format'
import { InfoBadge, InfoFacts } from '../../ui/InfoCard'
import { isMissing } from '../../ui/tableModel'
import { V2HoverCard } from '../v2/V2Visuals'
import { at } from '../data'
import type { FieldRef, PanelContext, PanelProps } from '../types'
import { presentation, scalar } from './model'
import { States } from './States'
import styles from './kinds.module.css'

export const exact = (value: number) => value.toLocaleString('en-US', { maximumSignificantDigits: 21 })
export const compactCount = (value: number) => Math.abs(value) >= 1000 && Math.abs(value) < 999500
  ? `${Number((value / 1000).toFixed(1))} K` : fmtN(value)

type Metric = { label: string; value?: string | number | boolean; display?: string; description?: string; tone?: string }
const absent = (item: Metric) => isMissing(item.value) || item.value === ''
const quiet = (item: Metric) => absent(item) || item.value === 0 || item.value === '0'
const raw = (item: Metric) => absent(item) ? 'Not available from this source' :
  typeof item.value === 'number' ? exact(item.value) : String(item.value)

export function MetricRail(props: { label?: string; items: readonly Metric[] }) {
  const hidden = createMemo(() => props.items.filter(quiet))
  const note = () => {
    const n = hidden().filter(absent).length, z = hidden().length - n
    if (props.items.length === 1 && n === 1) return `${hidden()[0].label} unavailable`
    return [n && `${n} field${n === 1 ? '' : 's'} unavailable`, z && `${z} at zero`].filter(Boolean).join(' · ')
  }
  return <div class={styles.stats} role="group" aria-label={props.label} data-summary>
    <For each={props.items.filter(item => !quiet(item))} keyed={item => item.label}>{item =>
      <V2HoverCard title={item().label} detail={<InfoFacts rows={[
        { label: 'Value', value: raw(item()), mono: true },
        ...(item().description ? [{ label: 'Meaning', value: item().description }] : []),
      ]} />}>
        <dl class={styles.metric} data-tone={item().tone}><dt>{item().label}</dt>
          <dd>{item().display ?? (typeof item().value === 'number' ? compactCount(Number(item().value)) : raw(item()))}</dd></dl>
      </V2HoverCard>
    }</For>
    <Show when={hidden().length}><V2HoverCard title="Other fields" label={note()}
      detail={<InfoFacts rows={hidden().map(item => ({ label: item.label, value: raw(item) }))} />}>
      <InfoBadge>{note()}</InfoBadge>
    </V2HoverCard></Show>
  </div>
}

export function FieldRail(props: { label?: string; ctx: PanelContext; columns: readonly FieldRef[]; value: unknown;
  numericOnly?: boolean; describe?: typeof presentation }) {
  const items = createMemo(() => props.columns.map(column => {
    const field = (props.describe ?? presentation)(props.ctx, column)
    const v = scalar(at(props.value, column.path))
    const value = props.numericOnly && typeof v !== 'number' ? undefined : v
    const n = typeof value === 'number' ? value * (column.scale ?? 1) : undefined
    const display = n == null ? undefined : field.unit === 'usd' || column.path === 'cost_usd' ? fmtUsd(n)
      : field.unit === 'ms' ? fmtMs(n) : field.unit === 'tokens' || field.unit === 'count' ||
        (!field.unit && column.format !== 'timestamp' && Number.isInteger(n)) ? compactCount(n) : field.format(value!)
    return { label: field.label, value, display, description: props.ctx.metadata(column.datapoint ?? column.path)?.description }
  }))
  return <MetricRail label={props.label} items={items()} />
}

export default function Stats(props: PanelProps) {
  const result = createMemo(() => props.ctx.read(props.def.sources[0]))
  return <States result={result} empty={props.def.empty} retry={props.ctx.refresh}>
    <FieldRail label={props.def.title} ctx={props.ctx} columns={props.def.columns} value={result().value} />
  </States>
}
