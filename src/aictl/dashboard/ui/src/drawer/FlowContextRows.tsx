import { Show } from 'solid-js'
import type { JSX } from '@solidjs/web'
import type { ToolDetailRow } from '../data/contract.gen'
import { detailText, fmtN, fmtNum, fmtPct, mcpServerName, stamp, toolDetailLabel, toolDisplayName } from '../design/format'
import { V2HoverCard } from '../panels/v2/V2Visuals'
import { Icon, type Glyph } from '../ui/Icon'
import { InfoBadge, InfoCardHead, InfoCode, InfoFacts, InfoFooter, type BadgeTone, type CardTone, type InfoFact } from '../ui/InfoCard'
import type { LoadedFile, ModelFact, ServerFact, SkillFact, ToolFact } from './flowContextModel'
import type { FileKind } from './instructionFiles'
import styles from './flowContext.module.css'

const fileIcons: Record<FileKind, Glyph> = { instructions: 'book', agent: 'bot', skill: 'spark', prompt: 'prompts', other: 'file' }
const kindNames: Record<FileKind, string> = { instructions: 'Instructions', agent: 'Custom agent', skill: 'Skill', prompt: 'Prompt', other: 'File' }
export const toolCalls = (tool: ToolFact) => tool.calls ?? tool.loaded
export const modelCalls = (model: ModelFact) => model.calls ?? model.loaded
export type ToolRow = { tool: ToolFact; group?: ToolDetailRow }

function RowLink(p: {
  href: string; name: string; label?: string; icon: Glyph; subtitle?: string; badge?: JSX.Element; value?: JSX.Element
  tone?: CardTone; share?: number; sub?: boolean; file?: boolean; children: JSX.Element
}) {
  return <V2HoverCard tabIndex={-1} label={p.label ?? p.name} tone={p.tone} detail={p.children}
    class={`${styles.row} ${p.file ? styles.fileRow : ''} ${p.sub ? styles.subRow : ''}`}
    style={{ '--usage': `${Math.min(100, 100 * (p.share ?? 0))}%`, '--bar-color': p.tone === 'error' ? 'var(--color-danger)' : undefined }}>
    <div class={styles.identity}><Icon glyph={p.icon} small />
      <a class={styles.name} href={p.href} aria-label={p.label} target="_blank" rel="noopener">{p.name}</a>
      <Show when={p.subtitle}><span class={styles.subtitle}>{p.subtitle}</span></Show>
    </div>
    <span class={styles.badges}>{p.badge}</span><span class={styles.value}>{p.value}</span>
  </V2HoverCard>
}

function Card(p: {
  title: string; glyph: Glyph; meta?: JSX.Element; code?: string; facts: readonly InfoFact[]; footer: string
}) {
  return <>
    <InfoCardHead title={p.title} icon={<Icon glyph={p.glyph} small />} meta={p.meta} />
    <Show when={p.code}><InfoCode lines="all">{p.code}</InfoCode></Show>
    <InfoFacts rows={p.facts} /><InfoFooter>{p.footer} ↗</InfoFooter>
  </>
}

export function FileRow(p: { file: LoadedFile; href: string }) {
  const f = () => p.file
  const scope = () => <InfoBadge tone={f().scope === 'project' ? 'accent' : 'neutral'}>{f().scope}</InfoBadge>
  return <RowLink file href={p.href} name={f().name} label={f().subtitle ? `${f().name} · ${f().subtitle}` : f().name}
    subtitle={f().subtitle} icon={fileIcons[f().kind]} badge={scope()}
    value={<Show when={f().tokens != null}><InfoBadge label={`${fmtNum(f().tokens)} tokens`}>{fmtN(f().tokens)} tok</InfoBadge></Show>}>
    <Card title={f().name} glyph={fileIcons[f().kind]} meta={<><InfoBadge>{kindNames[f().kind]}</InfoBadge>{scope()}</>}
      code={f().path} facts={[
        { label: 'Loaded by', value: f().how ?? 'Not reported', mono: true },
        { label: 'Folder', value: f().folder || './', mono: true },
        { label: 'First loaded', value: f().ts ? stamp(f().ts, true) : 'Not reported' },
        { label: 'Context tokens', value: f().tokens == null ? 'Not measured' : `${fmtNum(f().tokens)} (estimate)` },
        ...(!f().observed ? [{ label: 'Source', value: 'Counted in the context breakdown' }] : []),
      ]} footer="Opens file detail in new tab" />
  </RowLink>
}

function Errors(p: { count?: number }) {
  return <Show when={(p.count ?? 0) > 0}><InfoBadge tone="bad" label={`${fmtNum(p.count)} failed calls`}>{fmtN(p.count)} err</InfoBadge></Show>
}

export function ToolUsageRow(p: { row: ToolRow; href: string; max: number }) {
  const t = () => p.row.tool, g = () => p.row.group
  const calls = () => g()?.calls ?? toolCalls(t()), failed = () => g()?.failed ?? t().failed
  const title = () => toolDetailLabel(t().name, g()?.kind, g()?.detail)
  return <RowLink href={p.href} icon={g() ? 'chev' : 'tools'} sub={!!g()} label={title()}
    name={g() ? detailText(g()!.kind, g()!.detail) : toolDisplayName(t().name)} share={p.max ? calls() / p.max : 0}
    tone={failed() ? 'error' : 'tool'} badge={<>
      <Show when={!g() && t().listed && !calls()}><InfoBadge>listed</InfoBadge></Show>
      <Errors count={failed()} /></>} value={<span aria-label={`${fmtNum(calls())} calls`}>{fmtN(calls())}</span>}>
    <Card title={title()} glyph="tools" code={t().name} facts={[
      { label: 'Calls', value: fmtNum(g()?.calls ?? t().calls) },
      { label: 'Failed', value: fmtNum(failed()) },
      { label: 'Error rate', value: fmtPct(calls() && failed() != null ? 100 * failed()! / calls() : undefined) },
      { label: 'Loaded steps', value: g() ? `Not itemized (${fmtNum(t().loaded)} for ${toolDisplayName(t().name)})` : fmtNum(t().loaded) },
      ...(t().server ? [{ label: 'MCP server', value: t().server }] : []),
      ...(t().listed ? [{ label: 'Availability', value: 'Listed in the context' }] : []),
    ]} footer={g() ? 'Opens these tool calls in new tab' : 'Opens tool detail in new tab'} />
  </RowLink>
}

const stateTone = (state: string): BadgeTone =>
  ['used', 'called', 'running'].includes(state) ? 'ok' : ['tools listed', 'instructions loaded'].includes(state) ? 'accent' : 'neutral'

export function ServerRow(p: { server: ServerFact; href: string }) {
  const s = () => p.server
  return <RowLink name={mcpServerName(s().name)} href={p.href} icon="node" tone="tool"
    badge={<><InfoBadge tone={stateTone(s().state)}>{s().state}</InfoBadge><Errors count={s().failed} /></>}
    value={<span aria-label={`${fmtNum(s().calls ?? 0)} calls`}>{fmtN(s().calls ?? 0)}</span>}>
    <Card title={s().name} glyph="node" meta={<InfoBadge tone={stateTone(s().state)}>{s().state}</InfoBadge>}
      facts={[{ label: 'Tools', value: fmtNum(s().tools) }, { label: 'Calls', value: fmtNum(s().calls ?? 0) },
        { label: 'Failed', value: fmtNum(s().failed) }]} footer="Opens MCP server detail in new tab" />
  </RowLink>
}

export function SkillRow(p: { skill: SkillFact; href: string }) {
  const s = () => p.skill, uses = () => s().uses ?? s().loaded
  const state = () => uses() > 0 ? 'used' : 'available'
  return <RowLink name={s().name} href={p.href} icon="spark" tone="agent"
    badge={<InfoBadge tone={stateTone(state())}>{state()}</InfoBadge>}
    value={<span aria-label={`${fmtNum(uses())} uses`}>{fmtN(uses())}</span>}>
    <Card title={s().name} glyph="spark" meta={<InfoBadge tone={stateTone(state())}>{state()}</InfoBadge>}
      facts={[{ label: 'Session uses', value: fmtNum(s().uses) }, { label: 'Loaded steps', value: fmtNum(s().loaded) },
        { label: 'Context tokens', value: fmtNum(s().tokens) }]} footer="Opens skill detail in new tab" />
  </RowLink>
}

export function ModelRow(p: { model: ModelFact; href: string; max: number }) {
  const m = () => p.model
  return <RowLink name={m().model} href={p.href} icon="bot" tone="model" share={p.max ? modelCalls(m()) / p.max : 0}
    badge={<Show when={m().tokens != null}><InfoBadge>{fmtN(m().tokens)} tok</InfoBadge></Show>}
    value={<span aria-label={`${fmtNum(modelCalls(m()))} ${m().calls != null ? 'messages' : 'loaded requests'}`}>{fmtN(modelCalls(m()))}</span>}>
    <Card title={m().model} glyph="bot" facts={[
      { label: 'Session messages', value: fmtNum(m().calls) }, { label: 'Tokens', value: fmtNum(m().tokens) },
      { label: 'Requests in loaded steps', value: fmtNum(m().loaded) },
    ]} footer="Opens the board filtered to this model in new tab" />
  </RowLink>
}
