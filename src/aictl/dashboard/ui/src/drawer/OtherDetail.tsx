import { createEffect, createMemo, createSignal, For, lazy, Loading, Match, onCleanup, Show, Switch, untrack } from 'solid-js'
import type { DetailError, DetailExcerpt, DetailFile, DetailPrompt, DetailSkill, DetailTool } from '../data/contract.gen'
import { boardQuery, windowOf } from '../data/filters'
import { nodeTag } from '../data/nodeNames'
import { detailNoun, detailText, fmtNum, projectName, stampSec, toolDetailLabel, toolDisplayName } from '../design/format'
import type { Detail, PanelContext, ToolGroup } from '../panels/types'
import type { DrawerProps } from '../shell/drawerTypes'
import { createBoxes, HiddenBoxes } from '../ui/Box'
import { CodeView } from '../ui/CodeView'
import { DiffView } from '../ui/DiffView'
import { Drawer } from '../ui/Drawer'
import { InfoBadge } from '../ui/InfoCard'
import { Markdown } from '../ui/Markdown'
import { PanelState } from '../ui/PanelState'
import { Segmented } from '../ui/Segmented'
import { Table } from '../ui/Table'
import { NOT_IN_COPY, SESSION_NOTE } from '../offline/derive'
import { offlineCopy } from '../offline/mode'
import offlineStyles from '../offline/offline.module.css'
import { MemoryVersions } from './MemoryViews'
import { path, recordNode, Resource, Rows, Section, Stats, type AgentEntry } from './shared'
import { editTimeline } from './changesModel'
import styles from './drawer.module.css'

const FileEditor = lazy(() => import('./FileEditor'))
const Hidden = lazy(() => import('./Hidden'))
const McpDetail = lazy(() => import('./McpDetail'))
type Props = { shell: DrawerProps; entry: Detail }
/** The drawers an offline copy makes from the session's rows (derive.ts). */
const SESSION_DRAWERS = new Set(['tool', 'skill', 'file', 'error', 'prompt', 'mcp'])
/** NOT_IN_COPY when the offline copy's drawer could not make *field* from the session's rows (derive.ts). */
const notInCopy = (data: object, field: string) =>
  ((data as { offline_missing?: string[] }).offline_missing ?? []).includes(field) ? NOT_IN_COPY : undefined

function rangeQuery(ctx: PanelContext) {
  const picked = ctx.filters().sel
  const range = ctx.board('range')
  return Object.fromEntries(new URLSearchParams(boardQuery(ctx.filters(), ctx.tools(), picked
    ? { ...picked, buckets: 48 } : range ? { ...range, buckets: range.bucket_starts.length } : windowOf(ctx.filters().range, ctx.startedAt))))
}

export function File(props: Props) {
  const ctx = untrack(() => props.shell.ctx)
  const local = () => ctx.scope() === 'local'
  const [editing, edit] = createSignal(false)
  // Opened from a session, the file shows every recorded edit: the board's range would hide the session's own.
  const read = ctx.detail<DetailFile>(createMemo(() => filePath(ctx, props.entry.path, props.entry.record)))
  const excerpt = ctx.detail<DetailExcerpt>(createMemo(() => local() && props.entry.line ? path(ctx, '/api/board/excerpt', { path: props.entry.path, line: props.entry.line }) : undefined))
  const boxes = createBoxes('aictl-pref-file-boxes')
  return <>
    <HiddenBoxes boxes={boxes} />
    <Show when={local()}>
      <Show when={editing()} fallback={<div class={styles.bar}>
        <button type="button" class={styles.button} onClick={() => edit(true)}>Edit file</button>
        <Show when={/(^|[\\/])\.context\.toml$/.test(props.entry.path ?? '')}>
          <button type="button" class={styles.button} onClick={() => ctx.runCommand({
            title: 'Deploy context files', lead: 'Write tools’ native context files from the project configuration.',
            command: 'aictl ctx deploy', action: 'ctx-deploy', done: 'Deployed context files', applyLabel: 'Deploy',
          })}>Deploy the context</button>
        </Show>
      </div>}>
        <Loading fallback={<PanelState state="loading" />}><FileEditor path={props.entry.path ?? ''} ctx={ctx} close={() => edit(false)}
          saved={() => { excerpt.retry(); read.retry() }} /></Loading>
      </Show>
    </Show>
    <Show when={local() && props.entry.line}><Section title={`Line ${props.entry.line}`}>
      <Resource read={excerpt} what="the file excerpt" part>{value =>
        <CodeView label="File excerpt" text={value().lines.map(line => line.text).join('\n')}
          firstLine={value().lines[0]?.n} highlight={[value().line]} wrap />
      }</Resource>
    </Section></Show>
    <Resource read={read} what="the recorded edits of this file">{data => <>
      <Show when={data().diff || !props.entry.line}>
        <Section title="Diff"><Show when={data().diff} fallback={<PanelState state="unavailable" message={notInCopy(data(), 'diff') ?? 'No diff is stored for this file.'} />}>{diff =>
          <DiffView path={props.entry.path} rows={diff()} />
        }</Show></Section>
      </Show>
      <Section title={props.entry.record ? 'Recorded edits' : 'Edits in this time'}>
        <Show when={notInCopy(data(), 'lines_added')}>{text => <p class={styles.muted} data-not-in-copy>Lines added and removed: {text()}</p>}</Show>
        <EditHistory shell={props.shell} edits={data().edits} record={props.entry.record} />
      </Section>
    </>}</Resource>
    <Show when={props.entry.path}>{file => <MemoryVersions shell={props.shell} boxes={boxes} path={file()} record={props.entry.record} />}</Show>
  </>
}

export function EditHistory(p: { shell: DrawerProps; edits: DetailFile['edits']; record?: string }) {
  const groups = createMemo(() => editTimeline(p.edits ?? []))
  const [picked, pick] = createSignal<string>()
  const selected = () => groups().find(g => g.id === picked())
  type Group = ReturnType<typeof editTimeline>[number]
  const jump = (edit: Group['times'][number]) => {
    const node = recordNode(p.record)
    const id = node && !recordNode(edit.agent_id) ? JSON.stringify([node, edit.agent_id]) : edit.agent_id
    const entry: AgentEntry = { type: 'agent', id, tab: 'flow', ...(edit.tool_call_id
      ? { flowRef: { field: 'tool_call_id' as const, id: edit.tool_call_id } }
      : { window: { since: Math.max(0, edit.ts - 1), until: edit.ts + 1 } }) }
    p.shell.open(entry)
  }
  return <Show when={groups().length} fallback={<p class={styles.muted}>No recorded edits.</p>}>
    <Table label="Edit timeline" rows={groups()} rowId={g => g.id} pageSize={8}
      fields={[
        { id: 'activity', label: 'Activity', read: g => g.action, hint: g => g.title || g.agent,
          render: g => <span class={styles.bar}><InfoBadge tone="accent">{g.action}</InfoBadge>
            <Show when={g.tool}><InfoBadge>{g.tool}</InfoBadge></Show>{g.title || g.agent}</span> },
        { id: 'last', label: 'Latest edit', read: g => g.times[0].ts, format: v => stampSec(Number(v)) },
        { id: 'edits', label: 'History', read: g => `${g.times.length} ${g.times.length === 1 ? 'edit' : 'edits'}`,
          action: { label: () => 'Show edit timestamps', run: g => pick(previous => previous === g.id ? undefined : g.id) } },
      ]} action={{ label: () => 'Jump to Flow', run: g => jump(g.times[0]) }} />
    <Show when={selected()}>{group => <ul><For each={group().times}>{edit =>
      <li><time>{stampSec(edit.ts)}</time>{edit.lines_added != null && ` · +${edit.lines_added}`}
        {edit.lines_removed != null && ` −${edit.lines_removed}`} · <button class={styles.nameLink} type="button" onClick={() => jump(edit)}>Jump to Flow</button></li>
    }</For></ul>}</Show>
  </Show>
}

function Prompt(props: Props) {
  const ctx = untrack(() => props.shell.ctx)
  const read = ctx.detail<DetailPrompt>(createMemo(() => promptPath(ctx, props.entry.ts, props.entry.session_id)))
  const [source, setSource] = createSignal(false)
  return <Resource read={read}>{data => <>
    <Section title="Prompt totals">
      <Stats items={[{ label: 'Model calls', value: data().calls }, { label: 'Tool calls', value: data().tool_calls },
        { label: 'Input', value: data().input, unit: 'tokens' }, { label: 'Output', value: data().output, unit: 'tokens' },
        { label: 'Cache read', value: data().cache_read, unit: 'tokens' }, { label: 'Cache write', value: data().cache_write, unit: 'tokens' },
        { label: 'Cost', value: data().cost_usd, unit: 'USD' }, { label: 'Model time', value: data().reply_ms, unit: 'ms' }]} />
    </Section>
    <Section title="Full text">
      <Show when={data().text} fallback={<PanelState state="unavailable" message="Prompt text was not retained." />}>{value => <>
        <button type="button" class={styles.button} aria-pressed={source() ? 'true' : 'false'} onClick={() => setSource(v => !v)}>Source</button>
        <Show when={source()} fallback={<Markdown text={value()} />}><CodeView text={value()} label="Prompt source" wrap /></Show>
      </>}</Show>
      <div class={styles.bar}>
        <Show when={props.entry.session_id}>{id => <button type="button" class={styles.button}
          onClick={() => props.shell.open({ type: 'agent', id: id(), tab: 'flow' })}>Open session</button>}</Show>
        <Show when={data().prompt_file}>{file => <button type="button" class={styles.button}
          onClick={() => props.shell.open({ type: 'file', path: file(), line: 1 })}>Open prompt file</button>}</Show>
      </div>
    </Section>
  </>}</Resource>
}

/** The routes of the detail drawers (an offline copy reads the ones a session window can open). */
export const errorPath = (ctx: PanelContext, key: string | undefined) => path(ctx, '/api/board/error', { ...rangeQuery(ctx), key })
export const promptPath = (ctx: PanelContext, ts: number | undefined, session: string | undefined) =>
  path(ctx, '/api/board/prompt', { ts, session_id: session })
export const skillPath = (ctx: PanelContext, name: string | undefined) => path(ctx, '/api/board/skill', { ...rangeQuery(ctx), name })
// Opened from a session, the file shows every recorded edit: the board's range would hide the session's own.
export const filePath = (ctx: PanelContext, file: string | undefined, record: string | undefined) =>
  path(ctx, '/api/board/file', { ...(record ? {} : rangeQuery(ctx)), path: file, record })

/** The route of a tool's detail, kept to one group of its calls: `detail=` may be empty (no command recorded), which
 * `path` would leave out. */
export function toolPath(ctx: PanelContext, name: string | undefined, group?: ToolGroup) {
  const base = path(ctx, '/api/board/tool', { ...rangeQuery(ctx), name })
  if (!group) return base
  const extra = new URLSearchParams(group.kind === '*' ? { detail: group.detail } : { kind: group.kind, detail: group.detail })
  return `${base}${base.includes('?') ? '&' : '?'}${extra}`
}

function Tool(props: Props) {
  const ctx = untrack(() => props.shell.ctx)
  const read = ctx.detail<DetailTool>(createMemo(() => toolPath(ctx, props.entry.name, props.entry.group)))
  const name = () => props.entry.name ?? ''
  const chosen = (row: { kind: string; detail: string }) => !!props.entry.group
    && (props.entry.group.kind === '*' || props.entry.group.kind === row.kind) && props.entry.group.detail === row.detail
  return <Resource read={read}>{data => <>
    <Show when={(data().details ?? []).some(row => row.kind)}>
      <Section title={`Calls of ${toolDisplayName(name())} by ${detailNoun((data().details ?? []))}`}>
        <p class={styles.muted} data-tool-details>{fmtNum((data().details ?? []).length)} {(data().details ?? []).length === 1 ? 'group' : 'groups'} adding up to{' '}
          {fmtNum((data().details ?? []).reduce((sum, row) => sum + row.calls, 0))} calls. Open one for its calls only.</p>
        <Rows label="Calls by detail" identity={['kind', 'detail']} actionColumn="label"
          rows={(data().details ?? []).map(row => ({ ...row, label: `${detailText(row.kind, row.detail)}${chosen(row) ? ' (shown)' : ''}` }))}
          columns={[['label', 'Detail'], 'calls', 'failed', ['total_ms', 'Total time', 'ms'], ['p50_ms', 'P50', 'ms'], ['p95_ms', 'P95', 'ms'], ['max_ms', 'Slowest', 'ms']]}
          hints={{ label: row => `${toolDetailLabel(name(), row.kind, row.detail)}: ${fmtNum(row.calls)} calls, ${fmtNum(row.failed)} failed` }}
          action={{ label: row => `Open ${toolDetailLabel(name(), row.kind, row.detail)}: its calls only`,
            run: row => props.shell.open({ type: 'tool', name: name(), group: { kind: row.kind, detail: row.detail } }) }} />
        <Show when={props.entry.group}><button type="button" class={styles.button}
          onClick={() => props.shell.open({ type: 'tool', name: name() })}>Show every call of {toolDisplayName(name())}</button></Show>
      </Section>
    </Show>
    <Section title="Recorded tool calls">
      <Stats items={[{ label: 'Calls', value: data().total }, { label: 'Failed calls shown', value: data().calls.filter(call => call.failed).length }]} />
      <Rows label="Recorded tool calls" rows={data().calls.map(call => ({ ...call, detail_label: call.detail_kind ? detailText(call.detail_kind, call.detail) : '' }))}
        identity={['ts', 'agent_id', 'target']}
        columns={[[ 'ts', 'Time', 'time' ], ...(props.entry.group ? [] : [['detail_label', 'Detail'] as const]), 'target', 'title', 'duration_ms', 'failed', 'confirm']}
        action={{ label: row => `Open ${row.title}`, run: row => props.shell.open({ type: 'agent', id: row.agent_id, tab: 'tools' }) }} />
    </Section>
  </>}</Resource>
}

function Failure(props: Props) {
  const ctx = untrack(() => props.shell.ctx)
  const read = ctx.detail<DetailError>(createMemo(() => errorPath(ctx, props.entry.key)))
  return <Resource read={read}>{data => <Section title="Recorded failures">
    <Stats items={[{ label: 'Failures shown', value: data().items.length }]} />
    <Rows label="Recorded failures" rows={data().items} identity={['ts', 'agent_id']} columns={[[ 'ts', 'Time', 'time' ], 'title', 'detail']}
      action={{ label: row => `Open ${row.title}`, run: row => props.shell.open({ type: 'agent', id: row.agent_id, tab: 'errors' }) }} />
  </Section>}</Resource>
}

/** What the list of a skill's files covers in the scope shown; undefined on this node's own scope, where it is whole. */
export const skillFilesNote = (scope: string, serving: boolean) => scope === 'fleet'
  ? 'Skill files are read from the disk of the node that serves this page ([0]). Copies on other nodes are not read.'
  : scope === 'node' && !serving ? 'The skill files of another node are not read: only the node that serves this page reads its own disk.'
    : undefined

/** What a skill's detail searched, said when it found no use there, so an empty answer is told from a narrow one. */
export interface SkillSearch { scope: string; node?: string; projects: readonly string[]; repos: readonly string[]; tools: readonly string[] | null }
export function skillSearchNote(counts: { uses: number; total_uses: number }, search: SkillSearch) {
  if (counts.uses > 0) return undefined
  const where = search.scope === 'fleet' ? 'all nodes' : search.scope === 'node' ? `node ${search.node ?? ''}` : 'this node'
  const chosen = [...search.repos.map(repo => `repository ${projectName(repo)}`), ...search.projects.map(project => `project ${projectName(project)}`)]
  const projects = chosen.length ? `, the chosen ${chosen.length === 1 ? chosen[0] : `${chosen.length} repositories and projects (${chosen.join(', ')})`}` : ''
  const tools = search.tools ? `, ${search.tools.length ? `the coding tools ${search.tools.join(', ')}` : 'no coding tool chosen'}` : ''
  return counts.total_uses > 0
    ? `${fmtNum(counts.total_uses)} ${counts.total_uses === 1 ? 'use' : 'uses'} in all stored history of ${where}${projects}; none in the period shown${tools}.`
    : `No use of this skill is recorded in ${where}, in all stored history${projects}.`
}

export function Skill(props: Props & { onName?: (requested: string, name: string) => void }) {
  const ctx = untrack(() => props.shell.ctx)
  type Location = DetailSkill['locations'][number] & { record?: string }
  const read = ctx.detail<Omit<DetailSkill, 'locations'> & { locations: Location[] }>(createMemo(() => skillPath(ctx, props.entry.name)))
  const [picked, inspect] = createSignal<string>()
  const locations = () => read()?.data?.locations ?? []
  const key = (loc: Location | undefined) => loc && `${loc.scope}:${loc.path}`
  const location = createMemo(() => locations().find(loc => key(loc) === picked()) ?? locations().find(loc => loc.content) ?? locations()[0])
  const snapshotUrl = createMemo(() => {
    const loc = location()
    if (loc?.scope !== 'recorded' || !loc.content || typeof URL.createObjectURL !== 'function') return undefined
    const url = URL.createObjectURL(new Blob([loc.content], { type: 'text/plain;charset=utf-8' }))
    onCleanup(() => URL.revokeObjectURL(url))
    return url
  })
  const [sourcePath, showSource] = createSignal<string>()
  createEffect(() => [props.entry.name, read()?.data?.name] as const, ([requested, name]) => {
    if (requested && name) props.onName?.(requested, name)
  })
  const note = () => skillFilesNote(ctx.scope(), nodeTag(ctx.nodeId()) === '[0]')
  const searched = (counts: { uses: number; total_uses: number }) => skillSearchNote(counts, { scope: ctx.scope(), node: nodeTag(ctx.nodeId()),
    projects: ctx.filters().projects, repos: ctx.filters().repos, tools: ctx.tools() })
  return <Resource read={read}>{data => <>
    <Section title="Skill preview & info">
      <Show when={data().locations?.length} fallback={<p class={styles.muted}>
        {notInCopy(data(), 'locations') ?? 'No local skill file or retained snapshot is available.'}</p>}>
        <Show when={data().locations.length > 1}>
          <div class={styles.bar} role="group" aria-label="Skill locations">
            <For each={data().locations}>{(loc, i) =>
              <button type="button" class={styles.locationPill} title={loc.path} aria-label={`Preview ${loc.path}`}
                aria-pressed={key(location()) === key(loc) ? 'true' : 'false'}
                onClick={() => { inspect(key(loc)); showSource(undefined) }}>{i() + 1} · {loc.scope || 'File'}</button>
            }</For>
          </div>
        </Show>
        <Show when={location()}>{row => {
          const text = () => row().content || data().locations.find(loc => loc.path === row().same_as)?.content
          const openFile = () => props.shell.open({ type: 'file', path: row().path, line: 1, record: row().record })
          return <>
            <div class={styles.meta}>
              <For each={[['Scope', row().scope], ['Owner', row().owner], ['Git', row().git_state],
                ['Can start', row().starter], ['Reach', row().reach]].filter(([, value]) => value)}>{pair =>
                <InfoBadge>{pair[0]}: {pair[1]}</InfoBadge>
              }</For>
            </div>
            <div class={styles.bar}>
              <Show when={row().scope !== 'recorded' && !offlineCopy()} fallback={
                <Show when={snapshotUrl()} fallback={<code class={styles.meta}>{row().path}</code>}>{url => <>
                  <a class={styles.nameLink} href={url()} target="_blank" rel="noopener">{row().path}</a>
                  <a class={styles.button} href={url()} target="_blank" rel="noopener">Open stored snapshot</a>
                </>}</Show>}>
                <button type="button" class={styles.nameLink} onClick={openFile}>{row().path}</button>
                <button type="button" class={styles.button} onClick={openFile}>Open skill file</button>
              </Show>
            </div>
            <Show when={row().description}><p class={styles.muted}>{row().description}</p></Show>
            <Show when={text()} fallback={<p class={styles.muted}>No retained Markdown is available for this location.</p>}>{content => <>
              <Segmented label="Skill text" value={sourcePath() === row().path ? 'source' : 'preview'}
                options={[{ id: 'preview', label: 'Preview' }, { id: 'source', label: 'Source' }]}
                onChange={mode => showSource(mode === 'source' ? row().path : undefined)} />
              <Show when={sourcePath() === row().path} fallback={<Markdown text={content()} />}>
                <CodeView label="Skill source" text={content()} wrap />
              </Show>
              <Show when={row().truncated}><p class={styles.muted}>Only the beginning of this file is shown.</p></Show>
            </>}</Show>
          </>
        }}</Show>
      </Show>
      <Show when={note()}>{text => <p class={styles.muted} data-skill-files-note>{text()}</p>}</Show>
    </Section>
    <Section title="Skill usage">
      <Stats items={[{ label: 'Uses in range', value: data().uses }, { label: 'Total uses', value: data().total_uses },
        { label: 'Agents', value: data().agents }, { label: 'File reads', value: data().file_reads, detail: notInCopy(data(), 'file_reads') }]} />
      <Show when={searched(data())}>{text => <p class={styles.muted} data-skill-search>{text()}</p>}</Show>
      <Rows label="Skill calls" rows={data().calls} identity={['agent_id', 'ts']} columns={[[ 'ts', 'Time', 'time' ], 'title', 'project', 'tool', 'trigger']}
        action={{ label: row => `Open ${row.title}`, run: row => props.shell.open({ type: 'agent', id: row.agent_id, tab: 'flow', initialSkills: true }) }} />
    </Section>
  </>}</Resource>
}

export default function OtherDetail(props: Props) {
  const [skillName, setSkillName] = createSignal<{ requested: string; name: string }>()
  const title = () => props.entry.type === 'hidden' ? 'Hidden context' : props.entry.type === 'prompt' ? 'Prompt' :
    props.entry.type === 'skill' && props.entry.name?.startsWith('sha256:')
      ? (skillName()?.requested === props.entry.name ? skillName()!.name : 'Skill') :
    props.entry.type === 'mcp' ? (props.entry.name === 'builtin' ? 'Built-in tools' : props.entry.name === 'unknown'
      ? 'Unknown MCP server' : `MCP server ${props.entry.name?.replace(/^mcp:/, '')}`) :
    props.entry.type === 'tool' ? (props.entry.group ? toolDetailLabel(props.entry.name, props.entry.group.kind, props.entry.group.detail)
      : toolDisplayName(props.entry.name)) :
    props.entry.path ?? props.entry.name ?? props.entry.key ?? 'Detail'
  return <Drawer open id="drawer" title={title()} onClose={props.shell.close} onEscape={props.shell.back} resizable
    actions={<Show when={props.shell.stack.length > 1}><button type="button" class={styles.button} onClick={props.shell.back}>Back</button></Show>}>
    <div class={styles.body}>
      {/* A copy makes these drawers from the session's rows: they cover this session, not the board's window. */}
      <Show when={offlineCopy() && SESSION_DRAWERS.has(props.entry.type)}><p class={offlineStyles.note} data-offline-note>{SESSION_NOTE}</p></Show>
      <Switch>
        <Match when={props.entry.type === 'file'}><File {...props} /></Match>
        <Match when={props.entry.type === 'prompt'}><Prompt {...props} /></Match>
        <Match when={props.entry.type === 'error'}><Failure {...props} /></Match>
        <Match when={props.entry.type === 'tool'}><Tool {...props} /></Match>
        <Match when={props.entry.type === 'skill'}><Skill {...props} onName={(requested, name) => setSkillName({ requested, name })} /></Match>
        <Match when={props.entry.type === 'mcp'}><Loading fallback={<PanelState state="loading" />}><McpDetail {...props} /></Loading></Match>
        <Match when={props.entry.type === 'hidden'}><Loading fallback={<PanelState state="loading" />}><Hidden shell={props.shell} /></Loading></Match>
      </Switch>
    </div>
  </Drawer>
}
