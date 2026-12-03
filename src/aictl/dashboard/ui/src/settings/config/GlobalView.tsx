import { createMemo, createSignal, For } from 'solid-js'
import type { ConfigFileItem } from '../../data/v2'
import { fmtNum, stampSec } from '../../design/format'
import type { PanelContext } from '../../panels/types'
import { V2StateBanner } from '../../panels/v2/V2Visuals'
import { InfoBadge } from '../../ui/InfoCard'
import { labelOf, scopeLabel, title } from '../model'
import { fileDetail, fileName, policyLabel } from './model'
import { Evidence, Incremental, TokenWeight, ToolChip } from './Visuals'
import s from '../ConfigScreen.module.css'

const categories = ['instructions', 'rules', 'skills', 'agents', 'memory', 'commands', 'hooks', 'config']
const aliases: Record<string, string> = { instruction: 'instructions', prompt: 'instructions', prompts: 'instructions', rule: 'rules',
  skill: 'skills', agent: 'agents', custom_agent: 'agents', memories: 'memory', command: 'commands', hook: 'hooks', config_files: 'config', ignore: 'config' }
const category = (f: ConfigFileItem) => aliases[f.category.toLowerCase()] ?? (f.category.toLowerCase().startsWith('hidden') ? 'config' : f.category.toLowerCase() || 'other')

export function FileCard(p: { ctx: PanelContext; file: ConfigFileItem; max: number }) {
  const action = () => fileDetail(p.file.open_url)
  const name = () => fileName(p.file.name, p.file.path)
  return <Evidence heading={name()} tool={p.file.tool} class={s.file} label={action() ? `Open ${name()} on ${p.file.node_id}` : name()}
    action={action() ? () => p.ctx.openDetail(action()!) : undefined}
    facts={[{ label: 'Path', value: p.file.path, mono: true }, { label: 'Tokens', value: fmtNum(p.file.tokens) },
      { label: 'Lines', value: fmtNum(p.file.lines) }, { label: 'Modified', value: stampSec(p.file.mtime) }]}
    footer={action() ? 'Open the file on the reporting node.' : 'No file link was reported.'}>
    <div class={s.row}><ToolChip id={p.file.tool} /><small>{p.file.node_id}</small></div>
    <strong>{name()}{action() ? ' ↗' : ''}</strong>
    <div class={s.chips}><InfoBadge>{scopeLabel(p.file.scope)}</InfoBadge><InfoBadge tone={p.file.load_policy === 'always' ? 'accent' : 'neutral'}>{policyLabel(p.file.load_policy)}</InfoBadge></div>
    <TokenWeight tokens={p.file.tokens} max={p.max} /><small>Modified {stampSec(p.file.mtime)}</small>
  </Evidence>
}

export function GlobalView(p: { ctx: PanelContext; files: ConfigFileItem[] }) {
  const [kind, setKind] = createSignal('all'), [tool, setTool] = createSignal(''), [query, search] = createSignal(''), [recent, setRecent] = createSignal(false)
  const tools = createMemo(() => [...new Set(p.files.map(f => f.tool))].sort())
  const kinds = createMemo(() => [...new Set([...categories, ...p.files.map(category)])])
  const files = createMemo(() => {
    const q = query().trim().toLowerCase()
    return p.files.filter(f => (!tool() || f.tool === tool()) && (!recent() || f.modified_in_window === true) &&
      (!q || [f.name, f.path, f.node_id, labelOf(f.tool)].some(v => v.toLowerCase().includes(q))))
  })
  const grouped = createMemo(() => {
    const m = new Map<string, ConfigFileItem[]>()
    for (const f of files()) { const key = category(f); if (!m.has(key)) m.set(key, []); m.get(key)!.push(f) }
    return m
  })
  const max = createMemo(() => files().reduce((n, f) => Math.max(n, f.tokens ?? 0), 0))
  const shown = () => kinds().filter(k => (kind() === 'all' || kind() === k) && grouped().has(k))
  return <section class={s.stack}><div class={s.sectionHead}><h2>Global &amp; User</h2><span>Files that apply across projects</span></div>
    <div class={s.controls}><input type="search" aria-label="Search global and user files" placeholder="Find a name, path or node" value={query()} onInput={e => search(e.currentTarget.value)} />
      <select aria-label="Filter global files by tool" value={tool()} onChange={e => setTool(e.currentTarget.value)}><option value="">All tools</option>
        <For each={tools()}>{t => <option value={t}>{labelOf(t)}</option>}</For></select>
      <label><input type="checkbox" checked={recent()} onChange={e => setRecent(e.currentTarget.checked)} /> Modified recently (selected period)</label></div>
    <div class={s.filters} role="group" aria-label="File categories"><For each={['all', ...kinds()]}>{k =>
      <button type="button" aria-pressed={kind() === k ? 'true' : 'false'} onClick={() => setKind(k)}>{title(k)} <b>{fmtNum(k === 'all' ? files().length : grouped().get(k)?.length ?? 0)}</b></button>}</For></div>
    <For each={shown()} fallback={<V2StateBanner state="empty" message="No files match these filters." />}>{k =>
      <section class={s.group}><h3>{title(k)}</h3><div class={s.fileGrid}><Incremental items={grouped().get(k) ?? []}>{f =>
        <FileCard ctx={p.ctx} file={f} max={max()} />}</Incremental></div></section>}</For>
  </section>
}
