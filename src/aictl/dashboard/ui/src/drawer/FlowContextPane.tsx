import { createMemo, createSignal, createUniqueId, For, Show, untrack } from 'solid-js'
import type { JSX } from '@solidjs/web'
import type { DetailAgent, FlowEvent, ToolDetailRow } from '../data/contract.gen'
import { detailText, fmtN, fmtNum, mcpServerName, stamp, toolDetailLabel, toolDisplayName } from '../design/format'
import type { Detail } from '../panels/types'
import type { DrawerProps } from '../shell/drawerTypes'
import { clearDrawer, drawerPatch, nextAddress } from '../shell/viewState'
import { Icon } from '../ui/Icon'
import { contextFacts, FLOW_CONTEXT_PREF, type ContextFacts, type McpRead } from './flowContextModel'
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

function Name(props: { href: string; title: string; children: JSX.Element; class?: string }) {
  return <a class={props.class ?? styles.name} href={props.href} target="_blank" rel="noopener" title={props.title}>{props.children}</a>
}

/** A list of one kind of loaded thing: its header carries the counts, the rows past LIST_ROWS fold behind "Show all". */
function List<T>(props: {
  title: string; counts: string; rows: readonly T[]; empty: string; kind: string
  row: (item: T) => JSX.Element
}) {
  const [all, setAll] = createSignal(false)
  const shown = () => all() ? props.rows : props.rows.slice(0, LIST_ROWS)
  return <section class={styles.section} data-context-list={props.kind}>
    <h4 class={styles.heading}><span>{props.title}</span><span class={styles.counts} data-counts>{props.counts}</span></h4>
    <Show when={props.rows.length} fallback={<p class={styles.note}>{props.empty}</p>}>
      <ul class={styles.list}><For each={shown()}>{item => <li class={styles.row}>{props.row(item)}</li>}</For></ul>
      <Show when={props.rows.length > LIST_ROWS}>
        <button type="button" class={styles.more} aria-expanded={all() ? 'true' : 'false'} onClick={() => setAll(value => !value)}>
          {all() ? `Show the first ${LIST_ROWS}` : `Show all ${fmtN(props.rows.length)}`}</button>
      </Show>
    </Show>
  </section>
}

function summaryOf(facts: ContextFacts) {
  return [
    plural(facts.files.length, 'instruction file'), plural(facts.servers.length, 'MCP server'),
    plural(facts.toolsAvailable ?? facts.tools.length, 'tool'), plural(facts.skills.length || facts.skillsAvailable || 0, 'skill'),
    plural(facts.models.length, 'model'),
  ].join(' · ')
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
  const loadedNote = (loaded: number) => loaded ? ` · ${fmtN(loaded)} in the loaded steps` : ''

  return <div class={styles.frame}>
    <div class={styles.layout} data-open={open() ? 'true' : 'false'}>
      <aside class={styles.pane} aria-label="Loaded in this session" data-flow-context>
        <button type="button" class={styles.toggle} aria-expanded={open() ? 'true' : 'false'} aria-controls={`${id}-body`}
          title={open() ? 'Hide what the session loaded' : `Show what the session loaded: ${summaryOf(facts())}`} onClick={toggle}>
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
          <p class={styles.note}>A name opens in a new browser tab, so this walk keeps its place.</p>

          <List kind="files" title="Instruction files" rows={facts().files}
            counts={`${fmtN(facts().files.length)} loaded${facts().filesInScope != null
              ? ` · ${fmtN(facts().filesInScopeLoaded)} of the ${fmtN(facts().filesInScope)} found in the project's folders` : ''}`}
            empty="No instruction file load is recorded for this session." row={file => <>
              <Name href={detailHref(fileDetail(ctx, file.path, props.agentId, 1))}
                title={`${file.path}${file.how ? `\nLoaded by ${file.how}` : ''}${file.ts ? ` at ${stamp(file.ts, true)}` : ''}${file.observed ? '' : '\nCounted in the context breakdown'}`}>
                {file.name}</Name>
              <span class={styles.meta}>{file.scope}</span>
              <span class={styles.value} title={file.tokens != null ? `${fmtNum(file.tokens)} tokens of this file in the context (estimate)` : 'Tokens not measured'}>
                {file.tokens != null ? `${fmtN(file.tokens)} tokens` : ''}</span>
            </>} />

          <List kind="mcp" title="MCP servers" rows={facts().servers}
            counts={`${fmtN(facts().servers.length)} · ${plural(facts().servers.reduce((sum, server) => sum + (server.calls ?? 0), 0), 'call')}`}
            empty="No MCP server is recorded for this session." row={server => <>
              <Name href={detailHref({ type: 'mcp', name: server.name })} title={`MCP server ${server.name}: ${server.state}`
                + `${server.tools != null ? `, ${plural(server.tools, 'tool')}` : ''}${server.failed ? `, ${plural(server.failed, 'failed call')}` : ''}`}>
                {mcpServerName(server.name)}</Name>
              <span class={styles.meta}>{server.state}{server.tools != null ? ` · ${plural(server.tools, 'tool')}` : ''}</span>
              <span class={styles.value} data-tone={server.failed ? 'danger' : undefined}
                title={`${plural(server.calls ?? 0, 'call')} in this session${server.failed ? `, ${fmtN(server.failed)} failed` : ''}`}>
                {fmtN(server.calls ?? 0)}</span>
            </>} />

          {/* Each tool, then its calls by program, subagent type, skill or host ("git 812"), which add up to its calls. */}
          <List kind="tools" title="Tools" rows={facts().tools.flatMap(tool => [{ tool, group: undefined as ToolDetailRow | undefined }, ...(tool.groups ?? []).map(group => ({ tool, group }))])}
            counts={`${fmtN(facts().tools.filter(tool => (tool.calls ?? tool.loaded) > 0).length)} called${facts().toolsAvailable != null ? ` of ${fmtN(facts().toolsAvailable)} available` : ''}`}
            empty="No tool call is recorded for this session." row={({ tool, group }) => group ? <>
              <Name class={styles.subName} href={detailHref({ type: 'tool', name: tool.name, group: { kind: group.kind, detail: group.detail } })}
                title={`${toolDetailLabel(tool.name, group.kind, group.detail)}: ${plural(group.calls, 'call')} of the ${fmtN(tool.calls)} calls of `
                  + `${toolDisplayName(tool.name)}${group.failed ? `, ${fmtN(group.failed)} failed` : ''}\nOpens the tool kept to these calls`}>
                {detailText(group.kind, group.detail)}</Name>
              <span class={styles.meta} />
              <span class={styles.value} data-tone={group.failed ? 'danger' : undefined}
                title={`${plural(group.calls, 'call')}${group.failed ? `, ${fmtN(group.failed)} failed` : ''}`}>{fmtN(group.calls)}</span>
            </> : <>
              <Name href={detailHref({ type: 'tool', name: tool.name })}
                title={`${tool.name}${tool.server ? ` (MCP server ${tool.server})` : ''}: ${tool.calls != null ? plural(tool.calls, 'call') : 'calls not read yet'}`
                  + `${tool.failed ? `, ${fmtN(tool.failed)} failed` : ''}${loadedNote(tool.loaded)}${tool.listed ? '\nListed in the context' : ''}`}>
                {toolDisplayName(tool.name)}</Name>
              <span class={styles.meta}>{tool.listed && !(tool.calls ?? tool.loaded) ? 'listed' : ''}</span>
              <span class={styles.value} data-tone={tool.failed ? 'danger' : undefined}
                title={tool.calls != null ? `${plural(tool.calls, 'call')} in this session${loadedNote(tool.loaded)}` : `${plural(tool.loaded, 'call')} in the loaded steps`}>
                {fmtN(tool.calls ?? tool.loaded)}</span>
            </>} />

          <List kind="skills" title="Skills" rows={facts().skills}
            counts={`${fmtN(facts().skills.filter(skill => (skill.uses ?? skill.loaded) > 0).length)} used of ${fmtN(Math.max(facts().skills.length, facts().skillsAvailable ?? 0))} available`}
            empty={facts().skillsAvailable ? `${plural(facts().skillsAvailable!, 'skill')} in the context, not named by the tool.` : 'No skill is recorded for this session.'}
            row={skill => <>
              <Name href={detailHref({ type: 'skill', name: skill.name })}
                title={`Skill ${skill.name}: ${skill.uses != null ? plural(skill.uses, 'use') : 'uses not read yet'}${loadedNote(skill.loaded)}`
                  + `${skill.tokens != null ? `\n${fmtNum(skill.tokens)} tokens in the context (estimate)` : ''}`}>{skill.name}</Name>
              <span class={styles.meta}>{(skill.uses ?? skill.loaded) > 0 ? 'used' : 'available'}</span>
              <span class={styles.value} title={`${plural(skill.uses ?? skill.loaded, 'use')}${skill.uses == null ? ' in the loaded steps' : ' in this session'}`}>
                {fmtN(skill.uses ?? skill.loaded)}</span>
            </>} />

          <List kind="models" title="Models" rows={facts().models} counts={fmtN(facts().models.length)}
            empty="No model is recorded for this session." row={model => <>
              <Name href={modelHref(model.model)} title={`Opens the board filtered to ${model.model} in a new browser tab`}>{model.model}</Name>
              <span class={styles.meta}>{model.tokens != null ? `${fmtN(model.tokens)} tokens` : ''}</span>
              <span class={styles.value} title={`${model.calls != null ? `${plural(model.calls, 'message')} in this session` : `${plural(model.loaded, 'request')} in the loaded steps`}${model.tokens != null ? `, ${fmtNum(model.tokens)} tokens` : ''}`}>
                {fmtN(model.calls ?? model.loaded)}</span>
            </>} />
          <Show when={facts().window != null || facts().peak != null}>
            <dl class={styles.window} data-context-window>
              <Show when={facts().window != null}><div title={`The model's context window, as the session reported it: ${fmtNum(facts().window)} tokens`}><dt>Context window</dt><dd>{fmtN(facts().window)} tokens</dd></div></Show>
              <Show when={facts().peak != null}><div title={`The largest context a model call of this session sent: ${fmtNum(facts().peak)} tokens`}><dt>Peak context</dt><dd>{fmtN(facts().peak)} tokens</dd></div></Show>
              <Show when={facts().last != null}><div title={`The context the last model call sent: ${fmtNum(facts().last)} tokens`}><dt>Last call</dt><dd>{fmtN(facts().last)} tokens</dd></div></Show>
            </dl>
          </Show>
          </Show>
        </div>
      </aside>
      <div class={styles.main}>{props.children}</div>
    </div>
  </div>
}
