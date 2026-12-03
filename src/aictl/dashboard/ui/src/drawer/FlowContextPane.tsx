import { createMemo, createSignal, createUniqueId, For, Show, untrack } from 'solid-js'
import type { JSX } from '@solidjs/web'
import type { DetailAgent, FlowEvent } from '../data/contract.gen'
import { fmtN, fmtNum, fmtPct, mcpServerName, toolDetailLabel, toolDisplayName } from '../design/format'
import type { Detail } from '../panels/types'
import type { DrawerProps } from '../shell/drawerTypes'
import { clearDrawer, drawerPatch, nextAddress } from '../shell/viewState'
import { Icon } from '../ui/Icon'
import { contextFacts, FLOW_CONTEXT_PREF, type ContextFacts, type McpRead } from './flowContextModel'
import { FileRow, modelCalls, ModelRow, ServerRow, SkillRow, toolCalls, ToolUsageRow, type ToolRow } from './FlowContextRows'
import { KIND_LABEL } from './instructionFiles'
import { fileDetail, path } from './shared'
import styles from './flowContext.module.css'

export type FlowContextPaneProps = {
  shell: DrawerProps
  /** The drawer's agent id: the pane reads its own part of the session detail (session_details.DETAIL_PARTS 'loaded'). */
  agentId: string
  /** The stored session id, for the MCP usage read the Integrations tab makes. */
  session?: string
  /** The flow's loaded events: their counts show for the loaded steps, and before the session detail is read. */
  events: readonly FlowEvent[]
  /** The flow's first answer has arrived. The pane reads nothing before it, so the flow paints first. */
  ready: boolean
  /** Flow's reading layout starts with the session summary; standalone panes keep their existing default. */
  summaryFirst?: boolean
  /** The flow's own view. It is placed once and never moved or rebuilt by the pane. */
  children: JSX.Element
}

/** How many rows a list shows before "Show all". */
export const LIST_ROWS = 12

function readOpen(initial: boolean) {
  try { const saved = localStorage.getItem(FLOW_CONTEXT_PREF); return saved == null ? initial : saved === 'open' } catch { return initial }
}
function keepOpen(open: boolean) {
  try { localStorage.setItem(FLOW_CONTEXT_PREF, open ? 'open' : 'closed') } catch { /* this page still works */ }
}

/** A count with its noun, exact: for hover text and the summary line. */
const plural = (count: number, one: string, many = `${one}s`) => `${fmtNum(count)} ${count === 1 ? one : many}`

/** The address of the dashboard with a detail open in its drawer: a link opens it in a new browser tab, so the flow keeps its place. */
const detailHref = (detail: Detail) => nextAddress(drawerPatch(detail))
const modelHref = (model: string) => nextAddress({ ...clearDrawer, model })

const fileGroups = { ...KIND_LABEL, instructions: 'Instructions', prompt: 'Prompts' }

function Rows<T>(props: { rows: readonly T[]; row: (item: T) => JSX.Element }) {
  const [all, setAll] = createSignal(false)
  const shown = () => all() ? props.rows : props.rows.slice(0, LIST_ROWS)
  return <>
    <ul class={styles.list}><For each={shown()}>{item => <li>{props.row(item)}</li>}</For></ul>
    <Show when={props.rows.length > LIST_ROWS}>
      <button type="button" class={styles.more} aria-expanded={all() ? 'true' : 'false'} onClick={() => setAll(value => !value)}>
        {all() ? `Show the first ${LIST_ROWS}` : `Show all ${fmtN(props.rows.length)}`}</button>
    </Show>
  </>
}

function List<T>(props: {
  title: string; counts: string; rows: readonly T[]; empty: string; kind: string; filtering: boolean
  row: (item: T) => JSX.Element; group?: (item: T) => string
}) {
  const groups = createMemo(() => {
    const groups = new Map<string, T[]>()
    if (props.group) for (const item of props.rows) {
      const label = props.group(item), items = groups.get(label)
      if (items) items.push(item)
      else groups.set(label, [item])
    }
    return [...groups]
  })
  return <Show when={!props.filtering || props.rows.length}><section class={styles.section} data-context-list={props.kind}>
    <h4 class={styles.heading}><span>{props.title}</span><span class={styles.counts} data-counts>
      {props.filtering ? plural(props.rows.length, 'result') : props.counts}</span></h4>
    <Show when={props.rows.length} fallback={<p class={styles.note}>{props.empty}</p>}>
      <Show when={groups().length > 1 || (props.filtering && groups().length)}
        fallback={<Rows rows={props.rows} row={props.row} />}>
        <For each={groups()}>{([label, items]) => <div class={styles.group}>
          <h5>{label} ({fmtNum(items.length)})</h5><Rows rows={items} row={props.row} />
        </div>}</For>
      </Show>
    </Show>
  </section></Show>
}

function summaryOf(facts: ContextFacts) {
  return [
    plural(facts.files.length, 'file'), plural(facts.servers.length, 'MCP server'),
    plural(facts.toolsAvailable ?? facts.tools.length, 'tool'), plural(facts.skills.length || facts.skillsAvailable || 0, 'skill'),
    plural(facts.models.length, 'model'),
  ].join(' · ')
}

function WindowMetric(p: { label: string; value?: number; limit?: number }) {
  const percent = () => p.value != null && p.limit != null && p.limit > 0 ? 100 * p.value / p.limit : undefined
  return <Show when={p.value != null}><div class={styles.windowMetric}>
    <dt>{p.label}</dt><dd><span>{fmtN(p.value)} tokens</span>
      <Show when={percent() != null}><span class={styles.percent}>{fmtPct(percent())}</span>
        <meter aria-label={p.label} aria-valuetext={`${fmtNum(p.value)} of ${fmtNum(p.limit)} tokens`}
          min={0} max={p.limit} value={Math.min(p.value!, p.limit!)}
          data-tone={percent()! >= 92 ? 'danger' : percent()! >= 80 ? 'warning' : 'normal'} />
      </Show>
    </dd>
  </div></Show>
}

/**
 * What the session had loaded, beside the flow: instruction files, MCP servers, tools, skills and models, with how
 * often each was used. The flow's view is its child, placed once: opening, closing or using the pane never rebuilds
 * it, so its scroll position, selected step and loaded windows stay.
 */
export function FlowContextPane(props: FlowContextPaneProps) {
  const ctx = untrack(() => props.shell.ctx)
  const id = createUniqueId()
  const summaryFirst = untrack(() => !!props.summaryFirst)
  const [open, setOpen] = createSignal(readOpen(!summaryFirst))
  // The summary needs session and MCP totals even while collapsed. Standalone panes still defer both until opened.
  const [wanted, want] = createSignal(untrack(open) || summaryFirst)
  const toggle = () => { const next = !open(); setOpen(next); keepOpen(next); if (next) want(true) }
  const detail = ctx.detail<DetailAgent>(createMemo(() => props.ready && wanted() ? path(ctx, '/api/board/agent', { id: props.agentId, part: 'loaded' }) : undefined))
  const mcp = ctx.detail<McpRead>(createMemo(() => {
    const session_id = props.session
    if (!props.ready || !wanted() || !session_id) return undefined
    return ctx.scope() === 'local' ? path(ctx, '/api/session-mcp-usage', { session_id })
      : path(ctx, '/api/board/session/records', { session_id, part: 'mcp' })
  }))
  const facts = createMemo(() => contextFacts(detail()?.data, props.events, mcp()?.data))
  const [filter, setFilter] = createSignal('')
  const query = createMemo(() => filter().trim().toLowerCase())
  const maxToolCalls = createMemo(() => facts().tools.reduce((max, t) => Math.max(max, toolCalls(t)), 0))
  const maxModelCalls = createMemo(() => facts().models.reduce((max, m) => Math.max(max, modelCalls(m)), 0))
  const hasItems = () => [facts().files, facts().servers, facts().tools, facts().skills, facts().models].some(rows => rows.length)
  const filtered = createMemo(() => {
    const f = facts(), q = query()
    const matches = (...fields: (string | undefined)[]) => fields.some(value => value?.toLowerCase().includes(q))
    const tools: ToolRow[] = []
    for (const tool of f.tools) {
      const parent = !q || matches(tool.name, toolDisplayName(tool.name), tool.server)
      const groups = (tool.groups ?? []).filter(g => parent || matches(toolDetailLabel(tool.name, g.kind, g.detail), g.detail))
      if (parent || groups.length) tools.push({ tool }, ...groups.map(group => ({ tool, group })))
    }
    return {
      tools,
      files: q ? f.files.filter(x => matches(x.name, x.path, x.folder, x.scope, fileGroups[x.kind])) : f.files,
      servers: q ? f.servers.filter(x => matches(x.name, mcpServerName(x.name), x.state)) : f.servers,
      skills: q ? f.skills.filter(x => matches(x.name, (x.uses ?? x.loaded) > 0 ? 'used' : 'available')) : f.skills,
      models: q ? f.models.filter(x => matches(x.model)) : f.models,
    }
  })

  return <div class={styles.frame}>
    <div class={styles.layout} data-open={open() ? 'true' : 'false'}>
      <aside class={styles.pane} aria-label="Loaded in this session" data-flow-context>
        <button type="button" class={styles.toggle} aria-expanded={open() ? 'true' : 'false'} aria-controls={`${id}-body`}
          onClick={toggle}>
          <Icon glyph="context" small />
          <span class={styles.label}>Loaded:</span>
          <span class={styles.summary} data-summary>{props.summaryFirst && !facts().whole
            ? detail()?.status === 'error' ? 'Session context unavailable' : 'Reading session context…' : summaryOf(facts())}</span>
          <span>{open() ? 'Hide details' : 'Show details'}</span><Icon glyph={open() ? 'up' : 'down'} small />
        </button>
        <div id={`${id}-body`} class={styles.body} hidden={!open()}>
          <Show when={!summaryFirst || open()}>
          <Show when={!facts().whole}>
            <p class={styles.note} role="status">{detail()?.status === 'error'
              ? 'The session detail could not be read: the counts are from the loaded steps only.'
              : 'Counts from the loaded steps; the session detail is being read.'}</p>
          </Show>
          <header class={styles.toolbar}><div><strong>Session context</strong>
            <span><Icon glyph="external" small /> Opens in new tab</span></div>
            <Show when={hasItems() || filter()}><label class={styles.search}><Icon glyph="search" small />
              <input type="search" aria-label="Filter session context" placeholder="Filter files, tools, skills…"
                value={filter()} onInput={e => setFilter(e.currentTarget.value)} />
            </label></Show>
          </header>
          <Show when={query() && !Object.values(filtered()).some(rows => rows.length)}>
            <p class={styles.note} role="status">No matches for “{filter()}”.</p>
          </Show>

          <List kind="files" title="Loaded files" rows={filtered().files} filtering={!!query()} group={file => fileGroups[file.kind]}
            counts={`${fmtN(facts().files.length)} loaded${facts().filesInScope != null
              ? ` · ${fmtN(facts().filesInScopeLoaded)} of ${fmtN(facts().filesInScope)} in scope` : ''}`}
            empty="No file load is recorded for this session."
            row={file => <FileRow file={file} href={detailHref(fileDetail(ctx, file.path, props.agentId, 1))} />} />

          <List kind="mcp" title="MCP servers" rows={filtered().servers} filtering={!!query()}
            counts={`${fmtN(facts().servers.length)} · ${plural(facts().servers.reduce((sum, server) => sum + (server.calls ?? 0), 0), 'call')}`}
            empty="No MCP server is recorded for this session."
            row={server => <ServerRow server={server} href={detailHref({ type: 'mcp', name: server.name })} />} />

          <List kind="tools" title="Tools" rows={filtered().tools} filtering={!!query()}
            counts={`${fmtN(facts().tools.filter(tool => (tool.calls ?? tool.loaded) > 0).length)} called${facts().toolsAvailable != null ? ` of ${fmtN(facts().toolsAvailable)} available` : ''}`}
            empty="No tool call is recorded for this session." row={row => <ToolUsageRow row={row} max={maxToolCalls()}
              href={detailHref({ type: 'tool', name: row.tool.name, group: row.group && { kind: row.group.kind, detail: row.group.detail } })} />} />

          <List kind="skills" title="Skills" rows={filtered().skills} filtering={!!query()}
            counts={`${fmtN(facts().skills.filter(skill => (skill.uses ?? skill.loaded) > 0).length)} used of ${fmtN(Math.max(facts().skills.length, facts().skillsAvailable ?? 0))} available`}
            empty={facts().skillsAvailable ? `${plural(facts().skillsAvailable!, 'skill')} in the context, not named by the tool.` : 'No skill is recorded for this session.'}
            row={skill => <SkillRow skill={skill} href={detailHref({ type: 'skill', name: skill.name })} />} />

          <List kind="models" title="Models" rows={filtered().models} filtering={!!query()} counts={fmtN(facts().models.length)}
            empty="No model is recorded for this session." row={model => <ModelRow model={model} max={maxModelCalls()} href={modelHref(model.model)} />} />
          <Show when={!query() && (facts().window != null || facts().peak != null || facts().last != null)}>
            <dl class={`${styles.section} ${styles.window}`} data-context-window>
              <WindowMetric label="Context window" value={facts().window} />
              <WindowMetric label="Peak context" value={facts().peak} limit={facts().window} />
              <WindowMetric label="Last call" value={facts().last} limit={facts().window} />
            </dl>
          </Show>
          </Show>
        </div>
      </aside>
      <div class={styles.main}>{props.children}</div>
    </div>
  </div>
}
