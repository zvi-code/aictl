import { createMemo, createSignal, For, Show, untrack } from 'solid-js'
import { fmtBytes, fmtNum, fmtPct, stamp, stampSec } from '../../design/format'
import { CodeView } from '../../ui/CodeView'
import { Markdown } from '../../ui/Markdown'
import { InfoBadge, InfoCardHead, InfoCardShell, InfoFacts } from '../../ui/InfoCard'
import { Segmented } from '../../ui/Segmented'
import type { Row } from '../../panels/types'
import { PanelState } from '../../ui/PanelState'
import { listPages, MoreRows } from '../listPages'
import { existence, folderOf, sessionFolders, subagentOfFile, viewable, type FolderGroup } from '../artifactModel'
import { buildChangesTree, isMarkdown, isTextArtifact, type SessionFields, type WorkspaceItem } from '../changesModel'
import { sharedValues, varyingColumns } from '../columnModel'
import { SummaryTable, type SummaryColumn } from '../SummaryTable'
import { fileDetail, openAgent, path, Resource, Rows, Section, Stats, text, type TabProps } from '../shared'
import styles from '../drawer.module.css'
import summary from '../summary.module.css'

export { existence } from '../artifactModel'

export function FileText(props: { path: string; text: string; mode?: string }) {
  const [mode, setMode] = createSignal('preview')
  const markdown = () => isMarkdown(props.path)
  return <>
    <Show when={markdown() && !props.mode}><Segmented label="Markdown view" value={mode()} onChange={setMode}
      options={[{ id: 'preview', label: 'Preview' }, { id: 'source', label: 'Source' }]} /></Show>
    <Show when={markdown() && (props.mode ?? mode()) !== 'source'} fallback={<CodeView label="File text" text={props.text} copy wrap />}>
      <Markdown text={props.text} />
    </Show>
  </>
}

/** Metadata-only files must never start a text read, even when the index calls them viewable. */
export function ArtifactPreview(p: { tab: TabProps; item: WorkspaceItem; mode?: string }) {
  const ctx = untrack(() => p.tab.shell.ctx)
  const local = () => ctx.scope() === 'local'
  const readable = () => isTextArtifact(p.item)
  const read = ctx.detail<string>(createMemo(() => local() && readable() ? path(ctx, '/api/file', { path: p.item.path }) : undefined), 'text')
  const db = () => p.item.fileKind === 'db'
  return <Show when={readable()} fallback={<InfoCardShell>
    <InfoCardHead title={db() ? 'Database artifact' : 'File metadata'} />
    <InfoFacts rows={[{ label: 'path', value: p.item.path, mono: true },
      ...(p.item.bytes == null ? [] : [{ label: 'size', value: fmtBytes(p.item.bytes) }]),
      ...(p.item.modified == null ? [] : [{ label: 'last_modified', value: stampSec(p.item.modified) }])]} />
    <p>{db() ? 'SQLite database. The viewer shows recorded metadata, not binary contents.'
      : p.item.artifact?.exists === false ? 'The index reports this file is missing.'
      : (p.item.bytes ?? 0) > 2 * 1024 * 1024 ? 'This file exceeds the 2 MiB inline preview limit.' : 'No text preview for this file.'}</p>
    <Show when={db() && p.item.tables?.length}><h4>Recorded tables</h4><div class={styles.bar}><For each={p.item.tables}>{t =>
      <InfoBadge>{t.name}{t.rows != null && ` · ${fmtNum(t.rows)} rows`}</InfoBadge>}</For></div></Show>
    <Show when={!db()}><button type="button" class={styles.button} onClick={() =>
      openAgent(p.tab, subagentOfFile(p.item.path, p.tab.entry.id) ?? p.tab.entry.id)}>Inspect in Flow / Source steps</button></Show>
  </InfoCardShell>}>
    <Show when={local()} fallback={<PanelState state="unavailable" message="This file is on another node; its text is not served from here." />}>
      <Resource read={read} part>{value => <FileText path={p.item.path} text={value()} mode={p.mode} />}</Resource>
    </Show>
  </Show>
}

const columns: readonly (readonly [string, string, ('bytes' | 'time' | 'number')?])[] = [['name', 'Name'], ['folder_label', 'Folder'],
  ['ext', 'Extension'], ['size_bytes', 'Size', 'bytes'], ['mtime', 'Changed', 'time'], ['first_ts', 'First written', 'time'],
  ['last_ts', 'Last written', 'time'], ['kind', 'Kind'], ['exists_label', 'Exists'], ['source', 'Source'], ['viewable_label', 'Viewable'],
  ['writes', 'Writes', 'number']]

/** One folder per row: how many artifacts it holds, their size against all of them, and when they changed. */
function Folders(props: { groups: FolderGroup[]; bytes: number; whole: boolean; selected?: string; onSelect: (folder: string) => void }) {
  const of = () => props.whole ? 'all artifacts' : 'listed'
  const share = (bytes: number | null) => bytes != null && props.bytes > 0 ? bytes / props.bytes * 100 : undefined
  const columns: SummaryColumn<FolderGroup>[] = [
    { id: 'folder', label: 'Folder', cell: group => group.folder },
    { id: 'count', label: 'Artifacts', numeric: true, cell: group => fmtNum(group.count) },
    { id: 'bytes', label: 'Size, share of the total', cell: group => group.bytes == null ? undefined : <div class={summary.share}>
      <span class={summary.track}><Show when={share(group.bytes)}>{pct =>
        <span class={summary.fill} style={{ 'inline-size': `${Math.min(100, pct())}%` }} />}</Show></span>
      <span>{fmtBytes(group.bytes)}{share(group.bytes) == null ? '' : ` · ${fmtPct(share(group.bytes))}`}</span>
    </div>, title: group => group.bytes == null ? undefined : `${fmtNum(group.bytes)} bytes` },
    { id: 'first', label: 'First change', cell: group => group.first == null ? undefined : stamp(group.first, true),
      title: group => group.first == null ? undefined : stampSec(group.first) },
    { id: 'last', label: 'Last change', cell: group => group.last == null ? undefined : stamp(group.last, true),
      title: group => group.last == null ? undefined : stampSec(group.last) },
  ]
  return <>
    <SummaryTable label={props.whole ? 'Artifacts by folder' : 'Listed artifacts by folder'} rows={props.groups} key={group => group.folder} columns={columns}
      selected={props.selected} onSelect={folder => props.onSelect(folder)} />
    <p class={summary.legend}><span><i class={summary.swatch} />Size as a share of the {fmtBytes(props.bytes)} of {of()}</span></p>
  </>
}

export default function Artifacts(props: TabProps) {
  const [filter, setFilter] = createSignal('')
  const [folder, setFolder] = createSignal<string>()
  const [selected, select] = createSignal<string>()
  const open = (file: string) => props.shell.open(fileDetail(props.shell.ctx, file, props.entry.id))
  // The server lists the 200 newest artifacts; the older ones are read page by page.
  const pages = listPages(props, 'artifacts', createMemo(() => props.detail()?.data?.artifacts),
    createMemo(() => props.detail()?.data?.pages?.artifacts))
  return <Resource read={props.detail}>{data => {
    const list = createMemo(() => pages.rows().map((row): Row => ({ ...row, folder_label: folderOf(row), exists_label: existence(row.exists),
      viewable_label: row.viewable === true ? 'yes' : row.viewable === false ? 'no' : undefined })))
    const listed = () => list()?.length ?? 0
    const folders = createMemo(() => sessionFolders(data().artifacts_folders, list() ?? []))
    const groups = () => folders().groups
    const folderBytes = () => groups().reduce((total, group) => total + (group.bytes ?? 0), 0)
    const rows = () => {
      const needle = filter().trim().toLowerCase()
      return list()?.filter(row => (!folder() || row.folder_label === folder())
        && [row.path, row.name, row.kind, row.folder, row.ext].some(value => text(value)?.toLowerCase().includes(needle)))
    }
    // Columns are judged on every listed row, so a filter does not make columns come and go.
    const shown = () => varyingColumns(columns, list() ?? [], ['name'])
    const fixed = () => sharedValues(list() ?? [], Object.fromEntries(columns.filter(column => column[0] !== 'name').map(column => [column[0], column[1]])),
      (key, value) => typeof value !== 'number' ? String(value) : key === 'size_bytes' ? fmtBytes(value)
        : key === 'mtime' || key.endsWith('_ts') ? stamp(value, true) : fmtNum(value))
    const counted = () => (list() ?? []).some(row => row.exists != null)
    const of = () => data().artifacts_total != null && listed() < data().artifacts_total ? ` of ${fmtNum(data().artifacts_total)}` : ''
    return <Section title="Artifacts">
      <Stats items={[{ label: 'Indexed', value: data().artifacts_total },
        { label: 'Total size', value: data().artifacts_bytes == null ? undefined : fmtBytes(data().artifacts_bytes) },
        { label: 'Listed', value: listed(), detail: of() ? `${of().trim()} indexed` : undefined },
        ...(counted() ? [{ label: 'Missing', value: list()?.filter(row => row.exists === false).length }] : [])]} />
      <Show when={fixed().length}><p class={summary.shared}>Every listed artifact: <For each={fixed()}>{item =>
        <span>{item.label} <b>{item.value}</b></span>}</For></p></Show>
      <Show when={listed()}>
        <Section title={folders().whole ? `Folders · ${fmtNum(groups().reduce((total, group) => total + group.count, 0))} artifacts`
          : `Folders · ${fmtNum(listed())} listed${of()}`}>
          <Folders groups={groups()} bytes={folderBytes()} whole={folders().whole} selected={folder()}
            onSelect={value => setFolder(old => old === value ? undefined : value)} />
        </Section>
      </Show>
      <div class={styles.bar}>
        <label class={styles.field}>{`Filter the ${fmtNum(listed())} listed`}<input type="search" value={filter()} onInput={event => setFilter(event.currentTarget.value)} /></label>
        <Show when={folder()}>{value => <button type="button" class={styles.button} onClick={() => setFolder(undefined)}>Folder {value()} · show every folder</button>}</Show>
        <Show when={folder() && of()}><span class={styles.muted}>The list holds the {fmtNum(listed())} newest{of()}: a folder shows those of them in it.</span></Show>
      </div>
      <Rows label="Artifacts" rows={rows()} identity={['path']} columns={shown()} actionColumn="name"
        hints={{ name: row => text(row.path),
          size_bytes: row => row.size_bytes == null ? 'Size not recorded: the store holds no size for this file' : undefined }}
        empty={filter().trim() || folder() ? 'No listed artifacts match this filter.' : 'No indexed artifacts.'}
        action={{ label: row => subagentOfFile(text(row.path) ?? '', props.entry.id) ? `Open the subagent session of ${text(row.name) ?? text(row.path)}`
          : `${viewable(row) ? 'Inspect' : 'Open'} ${text(row.name) ?? text(row.path)}`, run: row => {
          const file = text(row.path)
          if (!file) return
          // A subagent's transcript opens that subagent's session, where its steps are read as a flow.
          const subagent = subagentOfFile(file, props.entry.id)
          if (subagent) openAgent(props, subagent)
          else if (viewable(row)) select(file)
          else open(file)
        } }} />
      {/* The files the folder index counts past the rows it holds are in no list: they are not rows to read. */}
      <MoreRows pages={pages} noun="artifacts" total={data().artifacts_total == null ? undefined
        : data().artifacts_total - (data().artifacts_folders?.find(group => group.folder == null)?.count ?? 0)} />
      <Show keyed when={selected()}>{file => <Section title={file}>
        <div class={styles.bar}>
          <button type="button" class={styles.button} onClick={() => props.shell.ctx.copy(file)}>Copy path</button>
          <button type="button" class={styles.button} onClick={() => open(file)}>Open as a file</button>
          <button type="button" class={styles.button} onClick={() => select(undefined)}>Close file</button>
        </div>
        <Show when={buildChangesTree({ session_folder: (data() as SessionFields).session_folder, custom_db_tables: (data() as SessionFields).custom_db_tables,
          artifacts: pages.rows().filter(row => row.path === file) })[0]?.items[0]}>{item =>
          <ArtifactPreview tab={props} item={item()} />
        }</Show>
      </Section>}</Show>
    </Section>
  }}</Resource>
}
