import { createMemo, For, Show, untrack } from 'solid-js'
import type { DetailAgent, DetailApiCalls, DetailSessionMcpUsage, DetailSessionRecords } from '../../data/contract.gen'
import { fmtMs, fmtN, fmtNum, fmtShare, fmtUsd, mcpServerName, NO_MODEL } from '../../design/format'
import { modelPatch } from '../../shell/links'
import { clearDrawer, nextAddress } from '../../shell/viewState'
import { MoreRows, pagesAfter } from '../listPages'
import { json } from '../../panels/data'
import { Meter } from '../../ui/Meter'
import { PanelState } from '../../ui/PanelState'
import { number, records, Resource, Rows, Section, sessionPath, Stats, text, type TabProps } from '../shared'
import styles from '../drawer.module.css'
import own from './Integrations.module.css'

/** Which tool a panel can show data of: the others have no source for it, so the panel is not shown for them. */
export const rateLimitTools = (tool: string) => tool.startsWith('claude')
export const languageModelTools = (tool: string) => tool.startsWith('copilot-vscode')

/** The model calls a page lists (the server's CALLS_PAGE). */
const CALLS_PAGE = 200
type ModelCall = DetailApiCalls['calls'][number]

const plural = (n: number, noun: string) => `${fmtNum(n)} ${n === 1 ? noun : `${noun}s`}`

export type ModelShare = {
  model: string; msgs: number; input: number | null; output: number | null; cache_read: number | null; cost_usd: number | null
  share: number
}

/**
 * The session's messages by model, from the drawer detail (msgs, tokens, cost), each with its share of all messages.
 * A session whose detail has no model rows falls back to the stored request counts by model, without tokens.
 */
export function modelShares(byModel: DetailAgent['by_model'] | undefined, calls: Record<string, number> | undefined): ModelShare[] {
  const rows = byModel?.length
    ? byModel.map(row => ({ model: row.model, msgs: row.msgs, input: row.input, output: row.output, cache_read: row.cache_read, cost_usd: row.cost_usd }))
    : Object.entries(calls ?? {}).map(([model, msgs]) => ({ model, msgs, input: null, output: null, cache_read: null, cost_usd: null }))
  const total = rows.reduce((sum, row) => sum + row.msgs, 0)
  return rows.map(row => ({ ...row, share: total ? row.msgs / total : 0 })).sort((a, b) => b.msgs - a.msgs || a.model.localeCompare(b.model))
}

/** What the call list holds of all the session's calls. */
export const listedCalls = (listed: number, total: number | null | undefined) =>
  total != null && total > listed ? `${fmtNum(listed)} newest of ${fmtNum(total)} calls` : `All ${plural(listed, 'call')}`

/** Why no MCP server is listed: the tools the session used, and how many of them came from MCP servers. */
export function toolsUsed(totals: DetailAgent['tool_totals'] | undefined) {
  if (!totals?.length) return undefined
  const mcp = totals.filter(row => row.mcp_server)
  const calls = totals.reduce((sum, row) => sum + row.calls, 0)
  return { text: `${plural(totals.length, 'tool')} used, ${fmtNum(mcp.length)} from MCP servers`,
    hint: `${plural(calls, 'tool call')} in this session; ${plural(mcp.reduce((sum, row) => sum + row.calls, 0), 'call')} to MCP server tools` }
}

function ModelList(props: { rows: readonly ModelShare[]; total: number }) {
  const figures = (row: ModelShare) => [
    row.input != null ? `in ${fmtN(row.input)}` : '', row.output != null ? `out ${fmtN(row.output)}` : '',
    row.cache_read != null ? `cache read ${fmtN(row.cache_read)}` : '', row.cost_usd != null ? fmtUsd(row.cost_usd) : '',
  ].filter(Boolean).join(' · ')
  const exact = (row: ModelShare) => [
    `${plural(row.msgs, 'message')} of ${fmtNum(props.total)} (${fmtShare(row.share)})`,
    row.input != null ? `Input: ${fmtNum(row.input)} tokens` : 'Input: not recorded',
    row.output != null ? `Output: ${fmtNum(row.output)} tokens` : 'Output: not recorded',
    row.cache_read != null ? `Cache read: ${fmtNum(row.cache_read)} tokens` : 'Cache read: not recorded',
    row.cost_usd != null ? `Cost: ${fmtUsd(row.cost_usd)}` : 'Cost: not recorded',
  ].join('\n')
  return <>
    <p class={styles.muted}>Bar: the model's share of the session's {plural(props.total, 'message')}.</p>
    <ul class={own.models} aria-label="Messages by model">
      <For each={props.rows} keyed={row => row.model}>{row => <li>
        <Meter compact label={row().model || NO_MODEL} value={row().msgs} max={props.total || 1}
          labelContent={<Show when={row().model} fallback={<span class={own.name}
            title={`${plural(row().msgs, 'message')} of this session carry no model id in their record`}>{NO_MODEL}</span>}>
            <a class={own.name} href={nextAddress({ ...clearDrawer, model: row().model })} target="_blank" rel="noopener"
              title={`Opens the board filtered to ${row().model} in a new browser tab`}>{row().model}</a></Show>}
          display={`${fmtN(row().msgs)} · ${fmtShare(row().share)}`} exactDisplay={`${fmtNum(row().msgs)} messages · ${fmtShare(row().share)}`} />
        <Show when={figures(row())}>{line => <small class={own.figures} title={exact(row())}>{line()}</small>}</Show>
      </li>}</For>
    </ul>
  </>
}

export default function Integrations(props: TabProps) {
  const ctx = untrack(() => props.shell.ctx)
  const local = () => ctx.scope() === 'local'
  const tool = () => props.agent()?.tool ?? ''
  const mcp = ctx.detail<DetailSessionMcpUsage | Extract<DetailSessionRecords, { servers: unknown }>>(createMemo(() =>
    local() ? sessionPath(props, '/api/session-mcp-usage') : sessionPath(props, '/api/board/session/records', { part: 'mcp' })))
  const callsPath = (after?: string, limit = CALLS_PAGE) => local() ? sessionPath(props, '/api/api-calls', { since: 0, limit, after })
    : sessionPath(props, '/api/board/session/records', { part: 'calls', limit, after })
  const calls = ctx.detail<DetailApiCalls | Extract<DetailSessionRecords, { calls: unknown }>>(createMemo(() => callsPath()))
  // The stored calls of a long session, past the first page: each page continues after the one before.
  const callPages = pagesAfter<ModelCall>(createMemo(() => calls()?.data?.calls), createMemo(() => calls()?.data?.next), async (after, limit) => {
    const page = await json<{ calls: ModelCall[]; next?: string | null }>(callsPath(after, limit)!)
    return { rows: page.calls, next: page.next ?? null }
  })
  const resources = () => props.detail()?.data?.resources
  const windows = () => records(resources()?.rate_limit?.windows)
  const extensions = () => resources()?.lm_by_extension
  const files = () => props.detail()?.data?.artifacts_total
  const used = () => toolsUsed(props.detail()?.data?.tool_totals)
  return <>
    <Section title="MCP servers used">
      {/* `part`: a section that may hold one sentence keeps no empty line for the mark of a read again. */}
      <Resource read={mcp} part>{data => {
        const configured = () => 'configured_servers' in data() ? (data() as DetailSessionMcpUsage).configured_servers : undefined
        return <>
          <Show when={data().servers.length} fallback={<Show when={used()} fallback={<PanelState state="empty" message="No MCP tool calls recorded for this session." />}>
            {facts => <p class={styles.muted} title={facts().hint}>{facts().text}</p>}</Show>}>
            <Stats items={[{ label: 'MCP calls', value: data().total_calls }, { label: 'Servers used', value: data().servers.length }]} />
            <Rows label="MCP servers" rows={data().servers.map(row => ({ ...row, name: mcpServerName(row.server_name) }))}
              identity={['server_name']} actionColumn="name" hints={{ name: row => row.server_name }}
              action={{ label: row => `Open MCP server ${row.name}`, run: row => props.shell.open({ type: 'mcp', name: row.server_name }) }}
              columns={[['name', 'Server'], 'call_count', 'err_count', ['total_duration_ms', 'Total duration', 'ms'], ['last_ts', 'Last activity', 'time']]} />
          </Show>
          <Show when={configured()}>{names =>
            <Stats items={[{ label: 'Configured in project files', value: names().length ? names().join(', ') : 'none found' }]} />}
          </Show>
        </>
      }}</Resource>
    </Section>
    <Section title="Model calls">
      <Resource read={calls}>{data => {
        const models = () => modelShares(props.detail()?.data?.by_model, data().summary?.by_model)
        return <Show when={data().calls.length || data().summary?.total_calls}
          fallback={<PanelState state="empty" message="No model calls recorded for this session." />}>
          <Stats items={[
            { label: 'Calls', value: data().summary?.total_calls, detail: (data().summary as { source?: string | null } | undefined)?.source ?? undefined },
            { label: 'Errors', value: data().summary?.total_errors },
            { label: 'Mean latency', value: data().summary?.avg_latency_ms == null ? null : fmtMs(data().summary!.avg_latency_ms!) },
            { label: 'P95 latency', value: data().summary?.p95_latency_ms == null ? null : fmtMs(data().summary!.p95_latency_ms!) }]} />
          <h4 class={own.subhead}>Messages by model</h4>
          <Show when={models().length} fallback={<PanelState state="empty" message="No model is recorded for this session." />}>
            <ModelList rows={models()} total={models().reduce((sum, row) => sum + row.msgs, 0)} />
          </Show>
          <h4 class={own.subhead}>Model calls · {listedCalls(callPages.rows().length, data().summary?.total_calls)}</h4>
          <Rows label="Model calls" rows={callPages.rows()} identity={['session_id', 'ts', 'model']}
            columnActions={{ model: { label: row => row.model ? `Model ${row.model}: open the board filtered to it in a new browser tab` : '',
              run: row => { if (row.model) window.open(nextAddress(modelPatch(row.model)), '_blank', 'noopener') } } }} columns={[
            // A call's input_tokens is its input past the cache (about 2 a call with a warm cache), not its whole input.
            ['ts', 'Time', 'time'], 'model', ['input_tokens', 'Uncached input tokens'], 'output_tokens', ['duration_ms', 'Duration', 'ms'], 'status']} />
          <MoreRows pages={callPages} noun="model calls" total={data().summary?.total_calls} />
        </Show>
      }}</Resource>
    </Section>
    <Show when={windows() || rateLimitTools(tool())}>
      <Section title="Rate limits">
        <Show when={windows()} fallback={<PanelState state="unavailable" />}>{rows =>
          <div class={styles.stats}><For each={rows()}>{window => {
            const used = number(window.used_pct)
            return <div><Meter label={`${text(window.window) ?? 'Rate limit'} used`} value={used}
              tone={used == null ? 'neutral' : used > 80 ? 'danger' : used > 60 ? 'warning' : 'positive'} />
              <Show when={text(window.resets_at)}><small>Resets {text(window.resets_at)}</small></Show>
            </div>
          }}</For></div>
        }</Show>
      </Section>
    </Show>
    <Show when={extensions() || languageModelTools(tool())}>
      <Section title="VS Code language models by extension"><Rows label="Language model extensions" rows={extensions()}
        identity={['extension']} columns={['extension', 'total_tokens', 'input_tokens', 'output_tokens', 'calls']} /></Section>
    </Show>
    <Show when={files()}>{count =>
      <Section title="Session files">
        <button type="button" class={styles.button} onClick={() => props.shell.changeTab('artifacts')}>
          {count()} session files · open Artifacts</button>
      </Section>}
    </Show>
  </>
}
