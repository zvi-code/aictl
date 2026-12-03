import { For, Show } from 'solid-js'
import type { JSX } from '@solidjs/web'
import s from './infoCard.module.css'

export type CardTone = 'model' | 'tool' | 'prompt' | 'thinking' | 'error' | 'warning' | 'change' | 'agent' | 'neutral'
export type BadgeTone = 'neutral' | 'accent' | 'ok' | 'warn' | 'bad' | 'purple'
export type InfoMetric = { label: string; value: string; tone?: BadgeTone; title?: string }
export type InfoFact = { label: string; value: JSX.Element; mono?: boolean }

const acronyms: Record<string, string> = { api: 'API', id: 'ID', http: 'HTTP', ttft: 'TTFT', ws: 'WS', usd: 'USD', ts: 'Timestamp', ms: 'ms' }
export function factLabel(key: string) {
  return key.split('_').map(word => acronyms[word] ?? word.charAt(0).toUpperCase() + word.slice(1)).join(' ')
}

const stopLabels: Record<string, string> = {
  tool_calls: 'Tool calls', tool_use: 'Tool use', end_turn: 'End of turn', stop: 'Completed',
  max_tokens: 'Max tokens', content_filter: 'Content filter', length: 'Length limit',
}
export function humanizeStopReason(raw: string) {
  const key = raw.trim().toLowerCase()
  return stopLabels[key] ?? (key.charAt(0).toUpperCase() + key.slice(1)).replace(/[_-]+/g, ' ')
}

export function InfoCardShell(p: { tone?: CardTone; children: JSX.Element }) {
  return <div class={s.shell} data-tone={p.tone ?? 'neutral'}>{p.children}</div>
}
export function InfoCardHead(p: { title: JSX.Element; icon?: JSX.Element; meta?: JSX.Element; time?: string }) {
  return <header class={s.head}>
    {p.icon}<div class={s.heading}><strong>{p.title}</strong>{p.meta}</div>
    <Show when={p.time}><time>{p.time}</time></Show>
  </header>
}
export function InfoBadge(p: { tone?: BadgeTone; children: JSX.Element; label?: string }) {
  return <span class={s.badge} data-tone={p.tone ?? 'neutral'} aria-label={p.label}>{p.children}</span>
}
export function InfoCode(p: { children: JSX.Element; lines?: 2 | 3 | 'all' }) {
  return <code class={s.code} data-lines={p.lines}><span>{p.children}</span></code>
}
export function InfoMetricGrid(p: { items: readonly InfoMetric[] }) {
  return <Show when={p.items.length > 0}><dl class={s.metrics}>
    <For each={p.items}>{item => <div data-tone={item.tone} aria-description={item.title}>
      <dt>{item.label}</dt><dd><Show when={item.tone} fallback={item.value}>{tone => <InfoBadge tone={tone()}>{item.value}</InfoBadge>}</Show></dd>
    </div>}</For>
  </dl></Show>
}
export function InfoFacts(p: { rows: readonly InfoFact[] }) {
  return <Show when={p.rows.length > 0}><dl class={s.facts}><For each={p.rows}>{r =>
    <><dt>{factLabel(r.label)}</dt><dd data-mono={r.mono || undefined}>{r.value}</dd></>
  }</For></dl></Show>
}
export function InfoSection(p: { title: string; children: JSX.Element }) {
  return <section class={s.section} aria-label={p.title}><h4>{p.title}</h4>{p.children}</section>
}
export function InfoFooter(p: { children: JSX.Element }) {
  return <footer class={s.footer}>{p.children}</footer>
}
