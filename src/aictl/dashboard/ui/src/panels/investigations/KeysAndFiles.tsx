import { createMemo, createSignal, Show, untrack } from 'solid-js'
import { fmtMs, fmtNum } from '../../design/format'
import { dataOf, type Investigation as Stored } from '../../drawer/investigationModel'
import { Resource, rowId, Rows } from '../../drawer/shared'
import { Table } from '../../ui/Table'
import type { PanelContext } from '../types'
import { Figure } from './HoverCard'
import type { Opens } from './Investigations'
import { num, str, type Fields } from './model'
import { useItems } from './Report'
import styles from './investigations.module.css'

const SHOWN = 10
const FILES_SHOWN = 6
const clip = (text: string, length: number) => text.length > length ? `${text.slice(0, length - 1)}…` : text
const baseName = (file: string) => file.split(/[\\/]/).pop() || file

/** A bar of a table: its length is the row's share of the largest value of the column. */
function Bar(props: { value: number; top: number; tone: 'calls' | 'reads' | 'writes' }) {
  return <span class={styles.barTrack}><span class={styles[`bar_${props.tone}`]} style={{ 'inline-size': `${props.top ? 100 * props.value / props.top : 0}%` }} /></span>
}

function Keys(props: { rows: Fields[]; opens: Opens; total: number; failedTotal: number }) {
  const [all, setAll] = createSignal(false)
  const top = () => Math.max(1, ...props.rows.map(row => num(row.calls) ?? 0))
  const open = (row: Fields) => () => props.opens.key(str(row.tool_name), str(row.detail_kind), str(row.detail))
  const keyCard = (row: Fields) => () => ({
    title: str(row.name), value: `${fmtNum(num(row.calls))} calls`,
    definition: 'Tool calls of every agent with this call key: the tool, and for a shell call the program it ran and its subcommand.',
    facts: [['Failed', fmtNum(num(row.failed))], ['Share of all calls', `${fmtNum(Math.round(1000 * (num(row.calls) ?? 0) / Math.max(1, props.total)) / 10)}%`],
      ['Median · 90th percentile', `${fmtMs(num(row.p50_ms))} · ${fmtMs(num(row.p90_ms))}`], ['Total time', fmtMs(num(row.duration_ms))],
      ['Agents that ran it', fmtNum(num(row.agents))],
      ...((Array.isArray(row.top_targets) ? row.top_targets as Fields[] : []).slice(0, 3)
        .map((target, index) => [`Most used ${index + 1}`, `${fmtNum(num(target.calls))}× ${clip(str(target.target), 90)}`] as [string, string]))] as [string, string][],
    rows: { kind: 'calls' as const, tool: str(row.tool_name), detail: str(row.detail) },
    open: { label: `Open ${str(row.name)}: its calls, failures and sessions`, run: open(row) },
  })
  return <>
    <Table label="Tools and commands by key" rows={all() ? props.rows : props.rows.slice(0, SHOWN)} rowId={row => rowId(str(row.name))} fields={[
      { id: 'name', label: 'Key', read: row => str(row.name), render: row => <Figure class={styles.link} card={keyCard(row)}>{str(row.name)}</Figure> },
      { id: 'bar', label: 'Calls', read: row => num(row.calls), sortable: false, render: row => <Bar value={num(row.calls) ?? 0} top={top()} tone="calls" /> },
      { id: 'calls', label: 'Calls', numeric: true, read: row => num(row.calls) },
      { id: 'failed', label: 'Failed', numeric: true, read: row => num(row.failed) ?? 0, render: row => <Show when={num(row.failed)} fallback="0">{failed =>
        <Figure class={styles.link} card={() => ({ ...keyCard(row)(), title: `${str(row.name)}: failed calls`, value: `${fmtNum(failed())} failed`,
          facts: Object.entries((row.exit_codes ?? {}) as Record<string, number>).map(([code, count]) => [`Exit ${code}`, fmtNum(count)] as [string, string]),
          rows: { kind: 'calls', tool: str(row.tool_name), detail: str(row.detail), failed: true } })}>{fmtNum(failed())}</Figure>}</Show> },
      { id: 'time', label: 'Time', numeric: true, read: row => num(row.duration_ms), format: value => fmtMs(Number(value)) },
    ]} />
    <p class={styles.legend}><i class={styles.swatchCalls} /> calls of the key · {fmtNum(props.total)} calls, {fmtNum(props.failedTotal)} failed
      <Show when={props.rows.length > SHOWN}> · <button type="button" class={styles.link} onClick={() => setAll(!all())}>
        {all() ? `Show the first ${SHOWN}` : `Show all ${fmtNum(props.rows.length)} keys`}</button></Show></p>
  </>
}

function Files(props: { rows: Fields[]; opens: Opens; data: Fields }) {
  const [all, setAll] = createSignal(false)
  const read = createMemo(() => props.rows.filter(row => num(row.reads)).sort((a, b) => (num(b.reads) ?? 0) - (num(a.reads) ?? 0)).slice(0, FILES_SHOWN))
  const written = createMemo(() => props.rows.filter(row => num(row.writes)).sort((a, b) => (num(b.writes) ?? 0) - (num(a.writes) ?? 0)).slice(0, FILES_SHOWN))
  const fileCard = (row: Fields) => () => ({
    title: baseName(str(row.path)), value: `${fmtNum(num(row.reads))} reads · ${fmtNum(num(row.writes))} writes`, definition: str(row.path),
    facts: [['Read again', fmtNum(num(row.repeat_reads))], ['Read after a compaction', fmtNum(num(row.reads_after_compaction))],
      ['Agents reading · writing', `${fmtNum(num(row.read_agents))} · ${fmtNum(num(row.write_agents))}`],
      ['Lines', `+${fmtNum(num(row.lines_added))} −${fmtNum(num(row.lines_removed))}`], ['Failed edits', fmtNum(num(row.failed_edits))],
      ['Writes after tests', fmtNum(num(row.written_after_tests))]] as [string, string][],
    open: { label: 'Open the file: its versions and diffs', run: () => props.opens.file(str(row.path)) },
  })
  const topReads = () => Math.max(1, ...read().map(row => num(row.reads) ?? 0))
  const topWrites = () => Math.max(1, ...written().map(row => num(row.writes) ?? 0))
  return <>
    <h4>Read most <span class={styles.muted}>· {fmtNum(num(props.data.reads))} reads</span></h4>
    <Table label="Files read most" rows={read()} rowId={row => rowId(str(row.path))} fields={[
      { id: 'file', label: 'File', read: row => baseName(str(row.path)), render: row => <Figure class={styles.link} card={fileCard(row)}>{baseName(str(row.path))}</Figure> },
      { id: 'bar', label: 'Reads', read: row => num(row.reads), sortable: false, render: row => <Bar value={num(row.reads) ?? 0} top={topReads()} tone="reads" /> },
      { id: 'reads', label: 'Reads', numeric: true, read: row => num(row.reads) },
      { id: 'agents', label: 'Agents', numeric: true, read: row => num(row.read_agents) },
      { id: 'again', label: 'Read again', numeric: true, read: row => num(row.repeat_reads) },
      { id: 'after', label: 'After compaction', numeric: true, read: row => num(row.reads_after_compaction) },
    ]} />
    <h4>Edited most <span class={styles.muted}>· {fmtNum(num(props.data.writes))} writes · {fmtNum(num(props.data.written))} files</span></h4>
    <Table label="Files edited most" rows={written()} rowId={row => rowId(str(row.path))} defaultHidden={['agents', 'removed']} fields={[
      { id: 'file', label: 'File', read: row => baseName(str(row.path)), render: row => <Figure class={styles.link} card={fileCard(row)}>{baseName(str(row.path))}</Figure> },
      { id: 'bar', label: 'Writes', read: row => num(row.writes), sortable: false, render: row => <Bar value={num(row.writes) ?? 0} top={topWrites()} tone="writes" /> },
      { id: 'writes', label: 'Writes', numeric: true, read: row => num(row.writes) },
      { id: 'added', label: '+ lines', numeric: true, read: row => num(row.lines_added) },
      { id: 'removed', label: '− lines', numeric: true, read: row => num(row.lines_removed) },
      { id: 'agents', label: 'Agents', numeric: true, read: row => num(row.write_agents) },
      { id: 'diffs', label: 'Diffs', read: row => num(row.writes), render: row => <button type="button" class={styles.link}
        title={`Open ${str(row.path)} at its versions: each edit's diff, first to last`} onClick={() => props.opens.file(str(row.path))}>
        {fmtNum(num(row.writes))} edits · first → last</button> },
    ]} />
    <p class={styles.legend}><i class={styles.swatchReads} /> reads of the file <i class={styles.swatchWrites} /> writes to the file
      · base names shown, full paths on hover · every file opens the file drawer with its diffs ·{' '}
      <button type="button" class={styles.link} onClick={() => setAll(!all())}>{all() ? 'Hide the list' : `List all ${fmtNum(props.rows.length)} files`}</button></p>
    <Show when={all()}>
      <Rows label="Files" rows={props.rows} identity={['path']} actionColumn="path"
        action={{ label: row => `Open ${str(row.path)}: its versions and diffs`, run: row => props.opens.file(str(row.path)) }}
        columns={[['path', 'File', 'path'], 'reads', ['repeat_reads', 'Read again'], 'writes', ['lines_added', 'Lines added'],
          ['lines_removed', 'Lines removed'], ['read_agents', 'Agents reading'], ['write_agents', 'Agents writing'], ['first_read_ts', 'First read', 'timeSec'],
          ['last_write_ts', 'Last write', 'timeSec']]} />
    </Show>
  </>
}

export function KeysAndFiles(props: { ctx: PanelContext; session: string; report: Stored; opens: Opens }) {
  const ctx = untrack(() => props.ctx)
  const commands = useItems(ctx, props, 'commands')
  const files = useItems(ctx, props, 'files')
  const commandData = () => dataOf(props.report, 'commands')
  return <div class={styles.columns}>
    <section class={styles.part} aria-label="Tools and commands by key">
      <div class={styles.partHead}><h3>Tools and commands by key <span class={styles.muted}>· whole session · every agent · {fmtNum(num(commandData().calls))} calls</span></h3></div>
      <Resource read={commands} what="the call keys" part>{data =>
        <Keys rows={(data().items ?? []).map(item => ({ ...item.detail, name: item.name }))} opens={props.opens}
          total={num(commandData().calls) ?? 0} failedTotal={num(commandData().failed) ?? 0} />}</Resource>
    </section>
    <section class={styles.part} aria-label="Files, named">
      <div class={styles.partHead}><h3>Files, named <span class={styles.muted}>· whole session · every agent</span></h3></div>
      <Resource read={files} what="the files" part>{data =>
        <Files rows={(data().items ?? []).map(item => item.detail as Fields)} opens={props.opens} data={dataOf(props.report, 'files')} />}</Resource>
    </section>
  </div>
}
