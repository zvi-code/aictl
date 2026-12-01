import { createMemo, createSignal, For, Show, untrack } from 'solid-js'
import type { DetailBoardSettings } from '../data/contract.gen'
import { nodeNameCell, nodeTitle } from '../data/nodeNames'
import { fmtNum, stamp } from '../design/format'
import { detailPath } from '../panels/data'
import type { PanelContext } from '../panels/types'
import { nodePatch, toolPatch } from '../shell/links'
import { PanelState } from '../ui/PanelState'
import { Stat } from '../ui/Stat'
import { Table } from '../ui/Table'
import type { Field } from '../ui/tableModel'
import {
  DASH, isFileSource, matches, plainValue, rowState, rowValue, scopeLabel, setIn, toolEntries,
  type Environment, type Scope, type Setting,
} from './model'
import styles from './Settings.module.css'

type PublishedNode = DetailBoardSettings['nodes'][number]

/** One setting or environment variable of one tool on one node, as a node last published it. */
export type FleetRow = {
  id: string; node: string; tool: string; toolLabel: string; label: string; key: string; value: string
  state: string; where: string; source?: string; line?: number; scopes: readonly Scope[]
  setting?: Setting; env?: Environment
}

export type NodeSummary = {
  node: string; published: number; folder: string; tools: number; settings: number; variables: number
}

/** Every node's published settings as rows, each naming its node; tools outside the tool filter are left out. */
export function fleetRows(nodes: readonly PublishedNode[] | undefined, tools: string[] | null): FleetRow[] {
  return (nodes ?? []).flatMap(node => toolEntries(node.tool_configs, undefined, tools).flatMap(entry => [
    ...entry.rows.map((setting): FleetRow => ({
      id: `${node.node_id}\u0001${setting.uid}`, node: node.node_id, tool: entry.id, toolLabel: entry.label,
      label: setting.label, key: setting.key, value: rowValue(setting, true), state: rowState(setting),
      where: setIn(setting, entry.scopes) ?? DASH, source: setting.source ?? undefined, line: setting.line,
      scopes: entry.scopes, setting,
    })),
    ...entry.envVars.filter(env => env.set === true).map((env): FleetRow => ({
      id: `${node.node_id}\u0001${env.uid}`, node: node.node_id, tool: entry.id, toolLabel: entry.label,
      label: env.label || env.name, key: env.name, value: env.value || DASH,
      state: env.masked ? 'Set · value hidden' : 'Set', where: 'Environment variable', scopes: entry.scopes, env,
    })),
  ]))
}

export function nodeSummaries(nodes: readonly PublishedNode[] | undefined, rows: readonly FleetRow[]): NodeSummary[] {
  return (nodes ?? []).map(node => {
    const own = rows.filter(row => row.node === node.node_id)
    return { node: node.node_id, published: node.published_at, folder: node.project_path,
      tools: new Set(own.map(row => row.tool)).size, settings: own.filter(row => row.setting).length,
      variables: own.filter(row => row.env).length }
  })
}

/**
 * The Settings screen of another node or of All nodes: the settings each node last published to the store
 * (settings_publication.py). Every row names its node; a node opens its own scope, a tool the board of its sessions,
 * a setting its details here and a file the file's drawer on that node.
 */
export default function FleetSettings(props: { ctx: PanelContext }) {
  const ctx = untrack(() => props.ctx)
  const detail = ctx.detail<DetailBoardSettings>(() => detailPath(ctx, '/api/board/settings'))
  const [query, setQuery] = createSignal('')
  const [selected, setSelected] = createSignal('')
  const nodes = () => detail()?.data?.nodes
  const rows = createMemo(() => fleetRows(nodes(), ctx.tools()))
  const shown = createMemo(() => rows().filter(row => matches(query(), row.node, row.toolLabel, row.tool, row.label,
    row.key, row.value, row.where, row.source)))
  const summaries = createMemo(() => nodeSummaries(nodes(), rows()))
  const choice = () => rows().find(row => row.id === selected())
  const fleet = () => ctx.scope() === 'fleet'
  const openNode = (node: string) => ctx.navigate(nodePatch(node))
  const openFile = (row: FleetRow) => {
    if (isFileSource(row.source)) {
      ctx.openDetail({ type: 'file', path: row.source, ...(row.line ? { line: row.line } : {}),
        record: JSON.stringify([row.node, row.source]) })
    }
  }
  const nodeField = <T,>(id: (row: T) => string): Field<T> => ({
    id: 'node', label: 'Node', ...nodeNameCell<T>(id),
    action: { label: row => fleet() && id(row) !== 'legacy' ? `Show the settings of node ${nodeTitle(id(row))}` : undefined,
      run: row => openNode(id(row)) },
  })
  const fields: Field<FleetRow>[] = [
    nodeField<FleetRow>(row => row.node),
    { id: 'tool', label: 'Tool', read: row => row.toolLabel,
      action: { label: row => `Show ${row.toolLabel} on the board`, run: row => ctx.navigate(toolPatch(row.tool)) } },
    { id: 'setting', label: 'Setting', read: row => row.label, hint: row => row.key,
      action: { label: row => `Show the setting ${row.label} of node ${nodeTitle(row.node)}`, run: row => setSelected(row.id) } },
    { id: 'value', label: 'Value', read: row => row.value },
    { id: 'state', label: 'State', read: row => row.state },
    { id: 'where', label: 'Set in', read: row => row.where, hint: row => row.source,
      action: { label: row => isFileSource(row.source) ? `Open ${row.source} of node ${nodeTitle(row.node)}` : undefined,
        run: openFile } },
  ]
  const summaryFields: Field<NodeSummary>[] = [
    nodeField<NodeSummary>(row => row.node),
    { id: 'published', label: 'Published', read: row => row.published, format: value => stamp(Number(value), true), numeric: true,
      describe: 'When the node last wrote its settings: when it started, or when a settings file changed.' },
    { id: 'folder', label: 'Project folder', read: row => row.folder, clip: 'start',
      describe: 'The folder the node serves: project settings are this folder\'s.' },
    { id: 'tools', label: 'Tools', read: row => row.tools, numeric: true },
    { id: 'settings', label: 'Settings', read: row => row.settings, numeric: true },
    { id: 'variables', label: 'Variables', read: row => row.variables, numeric: true },
  ]
  return <div class={styles.stack} data-fleet-settings>
    <Show when={detail()?.data} fallback={<PanelState state={detail()?.status === 'error' ? 'error' : 'loading'}
      onRetry={detail()?.status === 'error' ? detail.retry : undefined} />}>
      <Show when={detail()?.status === 'stale'}><PanelState inline state="stale" onRetry={detail.retry} /></Show>
      <Show when={summaries().length} fallback={<PanelState state="empty" message={
        'No node has published its settings yet: a node publishes them when its aictl daemon starts and when a settings file changes.'} />}>
        <div class={styles.stats} role="group" aria-label="Published settings totals">
          <Stat label="Nodes" value={summaries().length} />
          <Stat label="Tools" value={new Set(rows().map(row => row.tool)).size} />
          <Stat label="Settings" value={fmtNum(rows().filter(row => row.setting).length)} />
          <Stat label="Variables" value={fmtNum(rows().filter(row => row.env).length)} />
        </div>
        <Table label="Published settings by node" tableId="fleet-settings-nodes" rows={summaries()} rowId={row => row.node}
          fields={summaryFields} />
        <div class={styles.controls}>
          <label class={styles.search}>
            <span class={styles.visuallyHidden}>Find a node, tool, setting, value or file</span>
            <input type="search" value={query()} placeholder="Find a node, tool, setting, value or file"
              onInput={event => setQuery(event.currentTarget.value)} />
          </label>
        </div>
        <div class={styles.panel}>
          <Table label="Settings of every node" tableId="fleet-settings" rows={shown()} rowId={row => row.id} fields={fields} />
        </div>
        <Show when={choice()}>{row => <SettingFacts row={row()} />}</Show>
      </Show>
    </Show>
  </div>
}

function SettingFacts(props: { row: FleetRow }) {
  const row = () => props.row
  const chain = () => (row().setting?.chain ?? []).map((layer, index) => ({ ...layer, index }))
  const wins = (index: number) => row().setting?.wins === index
  return <section class={styles.panel} aria-label={`Setting ${row().label}`} data-fleet-setting={row().key}>
    <h2>{row().label}</h2>
    <dl class={styles.facts}>
      <dt>Node</dt><dd>{nodeTitle(row().node)}</dd>
      <dt>Tool</dt><dd>{row().toolLabel}</dd>
      <dt>Key</dt><dd>{row().key}</dd>
      <dt>Value</dt><dd>{row().setting ? plainValue(row().setting!.value) : row().value}</dd>
      <dt>State</dt><dd>{row().state}</dd>
      <dt>Set in</dt><dd>{row().where}{row().source && isFileSource(row().source) ? ` (${row().source})` : ''}</dd>
      <Show when={row().setting?.note || row().env?.description}>{text => <><dt>Note</dt><dd>{text()}</dd></>}</Show>
      <Show when={row().env?.persisted?.length}>
        <dt>Set by</dt>
        <dd><For each={row().env!.persisted}>{origin => <div>{origin.origin}: {origin.value ?? DASH}</div>}</For></dd>
      </Show>
    </dl>
    <Show when={chain().length}>
      <Table label={`Where ${row().label} is set`} tableId="fleet-settings-chain" rows={chain()}
        rowId={layer => String(layer.index)}
        fields={[
          { id: 'scope', label: 'Scope', read: layer => scopeLabel(layer.scope, row().scopes) },
          { id: 'value', label: 'Value', read: layer => plainValue(layer.value) },
          { id: 'source', label: 'Source', read: layer => layer.source ?? DASH, clip: 'start' },
          { id: 'wins', label: 'In force', read: layer => wins(layer.index) ? 'Yes' : 'No' },
        ]} />
    </Show>
  </section>
}
