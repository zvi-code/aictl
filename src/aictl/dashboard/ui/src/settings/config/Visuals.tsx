import { createSignal, For, Show } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { fmtN, fmtNum } from '../../design/format'
import type { DetailResource } from '../../panels/types'
import { V2HoverCard, V2StateBanner } from '../../panels/v2/V2Visuals'
import { InfoBadge, InfoCardHead, InfoCardShell, InfoFacts, InfoFooter, type InfoFact } from '../../ui/InfoCard'
import { VendorIcon } from '../../ui/VendorIcon'
import { labelOf } from '../model'
import s from '../ConfigScreen.module.css'

export function Evidence(p: { heading: string; tool?: string; facts: InfoFact[]; footer?: string; children: JSX.Element;
  action?: () => void; label?: string; class?: string }) {
  return <V2HoverCard class={p.class ?? s.item} label={p.label ?? p.heading} onClick={p.action} detail={
    <InfoCardShell tone="tool"><InfoCardHead title={p.heading} icon={p.tool ? <VendorIcon tool={p.tool} /> : undefined} />
      <InfoFacts rows={p.facts} /><Show when={p.footer}><InfoFooter>{p.footer}</InfoFooter></Show></InfoCardShell>
  }>{p.children}</V2HoverCard>
}

export function ToolChip(p: { id: string }) {
  return <span class={s.toolChip}><VendorIcon tool={p.id} />{labelOf(p.id) || 'Unreported tool'}</span>
}
export function ModelPin(p: { model: string }) {
  return <span class={s.model}><VendorIcon model={p.model} />{p.model}</span>
}
export function TokenWeight(p: { tokens: number | null; max: number }) {
  return <span class={s.weight}><span aria-hidden="true"><i style={{ width: `${p.tokens != null && p.max > 0 ? Math.min(100, 100 * p.tokens / p.max) : 0}%` }} /></span>
    {p.tokens == null ? '—' : fmtN(p.tokens)} tokens</span>
}
export function Incremental<T>(p: { items: readonly T[]; step?: number; children: (item: T) => JSX.Element }) {
  const [pages, setPages] = createSignal(1)
  const limit = () => pages() * (p.step ?? 18)
  return <><For each={p.items.slice(0, limit())}>{item => p.children(item)}</For>
    <Show when={p.items.length > limit()}><button class={s.more} type="button" onClick={() => setPages(n => n + 1)}>
      Show more ({fmtNum(p.items.length - limit())} remaining)</button></Show></>
}

export function ConfigResult<T extends { view: string }>(p: { read: DetailResource<T>; view: T['view']; children: (data: () => T) => JSX.Element }) {
  const data = () => p.read()?.data?.view === p.view ? p.read()?.data : undefined
  const failed = () => p.read()?.status === 'error' || (!!p.read()?.data && !data())
  return <Show when={data()} fallback={<V2StateBanner state={failed() ? navigator.onLine === false ? 'offline' : 'error' : 'loading'}
    message={failed() ? 'Configuration data is unavailable for this selection. The settings editor is still available on this node.' : 'Reading configuration data.'}
    onRetry={failed() ? p.read.retry : undefined} />}>{item => <>
    <Show when={p.read()?.status === 'stale'}><V2StateBanner state="error" message="Showing the last response. Current configuration data is unavailable." onRetry={p.read.retry} /></Show>
    {p.children(item)}
  </>}</Show>
}
export function PostureCell(p: { label: string; children: JSX.Element; note?: string; risk?: boolean }) {
  return <div class={s.cell}><dt>{p.label}</dt><dd>{p.children}<Show when={p.risk}> <InfoBadge tone="warn">Risky</InfoBadge></Show></dd>
    <Show when={p.note}><dd class={s.note}>{p.note}</dd></Show></div>
}
