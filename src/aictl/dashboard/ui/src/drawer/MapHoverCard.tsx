import { createEffect, For, Show } from 'solid-js'
import { InfoBadge, InfoCardHead, InfoCardShell, InfoFacts, InfoFooter, InfoMetricGrid, type CardTone, type InfoFact, type InfoMetric } from '../ui/InfoCard'
import { cacheHit, costText, inputSeries, usageName, type MapSeries, type UsageLane } from './mapUsage'
import { fmtNum } from '../design/format'
import { tokensIn, type Busy, type UsageBin } from './mapModel'
import styles from './flow.module.css'

export interface MapDetail {
  title: string; time: string; tone?: CardTone; badge?: string; text?: string; footer?: string
  metrics?: InfoMetric[]; facts?: InfoFact[]; work?: { key: Busy; name: string; value: string }[]
}
export interface MapAnchor { clientX: number; clientY: number; lane: HTMLElement; source?: HTMLElement }

export function usageDetail(lane: UsageLane, bin: UsageBin, range: string, running: number, showRunning: boolean, series: MapSeries[]): MapDetail {
  const metric = (label: string, value: string): InfoMetric => ({ label, value })
  const missing = bin.requests - (lane === 'cost' ? bin.priced : bin.counted)
  const metrics = lane === 'cost' ? [metric('Stretch cost', costText(bin.cost))]
    : lane === 'out' ? [metric('Output', fmtNum(bin.output))]
    : [metric('Total', fmtNum(tokensIn(bin))), metric('Cache hit %', cacheHit(bin))]
  if (showRunning || lane === 'in') metrics.push(metric('Running total', lane === 'cost' ? costText(running) : fmtNum(running)))
  metrics.push(metric('Requests', fmtNum(bin.requests)))
  if (lane === 'cost') metrics.push(metric('Priced', fmtNum(bin.priced)))
  return {
    title: usageName[lane], time: range, metrics,
    facts: (lane === 'cost' ? series : lane === 'in' ? inputSeries : []).map(s => ({
      label: lane === 'cost' ? s.group ?? 'Model' : s.label,
      value: <span class={styles.splitFact}><i class={styles.mapLine} aria-hidden="true" style={{ background: s.ink }} />
        {lane === 'cost' ? `${s.label} · ${costText(s.value(bin))}` : fmtNum(s.value(bin))}</span>,
    })),
    footer: missing ? `${fmtNum(missing)} ${missing === 1 ? 'request' : 'requests'} without ${lane === 'cost' ? 'a price' : 'token counts'} excluded from this sum.`
      : bin.requests ? undefined : 'No replies in this stretch.',
  }
}

export function MapHoverCard(p: { id: string; anchor?: MapAnchor; detail?: MapDetail; dismiss: () => void }) {
  let card!: HTMLDivElement
  let anchor: MapAnchor | undefined
  const place = () => {
    if (!anchor) return
    const gap = 8, box = anchor.lane.getBoundingClientRect(), { width, height } = card.getBoundingClientRect()
    const clamp = (v: number, end: number) => Math.max(gap, Math.min(v, end - gap))
    const above = Math.min(box.top, anchor.clientY), below = Math.max(box.bottom, anchor.clientY)
    const top = above >= height + gap * 2 || above > window.innerHeight - below ? above - height - gap : below + gap
    card.style.left = `${clamp(anchor.clientX + gap, window.innerWidth - width)}px`
    card.style.top = `${clamp(top, window.innerHeight - height)}px`
  }
  createEffect(() => p.anchor, next => { anchor = next; place() })
  createEffect(() => !!p.detail, open => {
    if (!open) return
    card.showPopover()
    place()
    const resized = typeof ResizeObserver === 'function' ? new ResizeObserver(place) : undefined
    resized?.observe(card)
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') { event.stopPropagation(); p.dismiss() } }
    const dismiss = p.dismiss
    document.addEventListener('keydown', escape, true)
    document.addEventListener('scroll', dismiss, true)
    window.addEventListener('resize', dismiss)
    return () => {
      resized?.disconnect()
      document.removeEventListener('keydown', escape, true)
      document.removeEventListener('scroll', dismiss, true)
      window.removeEventListener('resize', dismiss)
      card.hidePopover()
    }
  })
  createEffect(() => p.detail && p.anchor?.source, source => {
    if (!source) return
    source.setAttribute('aria-describedby', p.id)
    return () => source.removeAttribute('aria-describedby')
  })
  return <div ref={card} id={p.id} popover="manual" role="tooltip" class={styles.mapHover} data-map-card>
    <Show when={p.detail}>{d => <InfoCardShell tone={d().tone}>
      <InfoCardHead title={d().title} time={d().time} meta={<Show when={d().badge}>{badge => <InfoBadge>{badge()}</InfoBadge>}</Show>} />
      <Show when={d().text}>{text => <p class={styles.hoverTitle}>{text()}</p>}</Show>
      <InfoMetricGrid items={d().metrics ?? []} />
      <InfoFacts rows={d().facts ?? []} />
      <Show when={d().work?.length}><ul class={styles.hoverKey}>
        <For each={d().work}>{row => <li><i class={styles.mapLine} data-work={row.key} /><span>{row.name}</span><strong>{row.value}</strong></li>}</For>
      </ul></Show>
      <Show when={d().footer}>{footer => <InfoFooter>{footer()}</InfoFooter>}</Show>
    </InfoCardShell>}</Show>
  </div>
}
