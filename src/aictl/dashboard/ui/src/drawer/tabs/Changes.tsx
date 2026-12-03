import { createMemo, createSignal, For, Match, Show, Switch, untrack } from 'solid-js'
import type { DetailAgent, DetailFile } from '../../data/contract.gen'
import { fmtBytes, fmtMs, fmtNum, stampSec } from '../../design/format'
import { createBoxes, HiddenBoxes } from '../../ui/Box'
import { DiffView } from '../../ui/DiffView'
import { Icon, type Glyph } from '../../ui/Icon'
import { InfoBadge } from '../../ui/InfoCard'
import { Segmented } from '../../ui/Segmented'
import { subagentOfFile } from '../artifactModel'
import { changeFigures } from '../changeFigures'
import { buildChangesTree, changed, isMarkdown, uniqueTests, type FileKind, type LocationGroup, type SessionFields, type WorkspaceItem } from '../changesModel'
import { listPages, MoreRows } from '../listPages'
import { changeKey } from '../memoryMarks'
import { MemoryChanges } from '../MemoryViews'
import { EditHistory } from '../OtherDetail'
import { agentPath, fileDetail, openAgent, path, Resource, type TabProps } from '../shared'
import { ArtifactPreview } from './Artifacts'
import s from '../changes.module.css'

const icons: Record<FileKind, Glyph> = { code: 'file', doc: 'book', script: 'terminal', test: 'check', memory: 'spark', db: 'sources', data: 'table', snapshot: 'clock' }
const filters = [['all', 'All'], ['code', 'Code'], ['doc', 'Docs & Plans'], ['script', 'Scripts'], ['memory', 'Memory'], ['db', 'Databases'], ['session', 'Session']]
const parent = (p: string) => p.slice(0, Math.max(0, p.lastIndexOf('/')))
const edits = (v: WorkspaceItem) => v.file?.edits ?? (v.memory.length || Number(v.artifact?.writes) || undefined)
const hint = (v: WorkspaceItem) => [v.path, edits(v) != null ? `${fmtNum(edits(v))} edits` : '', v.bytes != null ? fmtBytes(v.bytes) : '',
  typeof v.artifact?.first_ts === 'number' ? `First written ${stampSec(v.artifact.first_ts)}` : '',
  v.modified != null ? `Last modified ${stampSec(v.modified)}` : ''].filter(Boolean).join('\n')
function Delta(p: { added?: number | null; removed?: number | null }) {
  return <><Show when={p.added != null}><InfoBadge tone="ok">+{fmtNum(p.added)}</InfoBadge></Show>
    <Show when={p.removed != null}><InfoBadge tone="bad">−{fmtNum(p.removed)}</InfoBadge></Show></>
}

function Location(p: { group: LocationGroup; items: WorkspaceItem[]; selected?: string; filtered: boolean; pick: (id: string) => void }) {
  const [toggle, setToggle] = createSignal<boolean>()
  const expanded = () => toggle() ?? (!p.group.collapsedByDefault || p.filtered)
  const count = () => p.filtered ? p.items.length : p.group.count
  const size = () => p.filtered ? undefined : p.group.bytes
  return <section class={s.group}>
    <button class={s.groupHead} type="button" aria-expanded={expanded() ? 'true' : 'false'} onClick={() => setToggle(!expanded())}>
      <Icon glyph={expanded() ? 'down' : 'chev'} small /><strong>{p.group.label}</strong>
      <small>{fmtNum(count())} {count() === 1 ? 'file' : 'files'}{size() != null ? ` · ${fmtBytes(size())}` : !p.filtered && p.group.edits ? ` · ${fmtNum(p.group.edits)} edits` : ''}</small>
    </button>
    <Show when={expanded()}>
      <For each={p.items} keyed={v => v.id}>{row => <button type="button" class={s.file}
        aria-current={row().id === p.selected ? 'true' : undefined} aria-label={`Inspect ${row().relative}`} title={hint(row())} onClick={() => p.pick(row().id)}>
        <Icon glyph={icons[row().fileKind]} small /><span class={s.fileName}><b>{row().name}</b>
          <Show when={parent(row().relative)}>{folder => <small>{folder()}</small>}</Show></span>
        <span class={s.fileStat}><Show when={row().file?.lines_added != null || row().file?.lines_removed != null}
          fallback={edits(row()) ? `×${fmtNum(edits(row()))}` : row().bytes != null ? fmtBytes(row().bytes) : ''}>
          <Delta added={row().file?.lines_added} removed={row().file?.lines_removed} /></Show></span>
      </button>}</For>
      <Show when={!p.filtered && p.items.length < p.group.count}><p class={s.note}>{fmtNum(p.group.count - p.items.length)} more in the index. Load more artifacts below.</p></Show>
    </Show>
  </section>
}

function WorkspaceDiff(p: { tab: TabProps; item: WorkspaceItem; record: string }) {
  const ctx = untrack(() => p.tab.shell.ctx)
  const read = ctx.detail<DetailFile>(createMemo(() => path(ctx, '/api/board/file', { path: p.item.file?.path ?? p.item.path, record: p.record })))
  const [view, setView] = createSignal('diff')
  return <Resource read={read} what="the recorded file changes" part>{data => <>
    <Show when={isMarkdown(p.item.name)}><Segmented label="File view" options={[{ id: 'diff', label: 'Diff' }, { id: 'rendered', label: 'Rendered' },
      { id: 'source', label: 'Source' }]} value={view()} onChange={setView} /></Show>
    <Show when={view() === 'diff'} fallback={<><p class={s.note}>Current file on disk · not a historical revision</p>
      <ArtifactPreview tab={p.tab} item={p.item} mode={view()} /></>}>
      <Show when={data().diff} fallback={<p class={s.note}>No diff is stored for this file.</p>}>{lines =>
        <DiffView rows={lines()} path={p.item.relative} />}</Show>
    </Show>
    <details class={s.history}><summary>Edit history{data().edits?.length ? ` · ${fmtNum(data().edits.length)} records` : ''}</summary>
      <EditHistory shell={p.tab.shell} record={p.record} edits={data().edits} /></details>
  </>}</Resource>
}

function Inspector(p: { tab: TabProps; item: WorkspaceItem; group: LocationGroup }) {
  const ctx = untrack(() => p.tab.shell.ctx)
  const boxes = createBoxes('aictl-pref-changes-boxes')
  const detail = () => fileDetail(ctx, p.item.file?.path ?? p.item.path, p.tab.entry.id)
  const record = () => detail().record ?? p.tab.entry.id
  const full = () => {
    const sub = subagentOfFile(p.item.path, p.tab.entry.id)
    if (sub) openAgent(p.tab, sub)
    else p.tab.shell.open({ ...detail(), record: record() })
  }
  return <article class={s.inspector} aria-label="File inspector">
    <header class={s.inspectorHead}><span class={s.crumb} title={p.item.path}>{parent(p.item.path.replaceAll('\\', '/')) || p.group.area}</span>
      <h3><Icon glyph={icons[p.item.fileKind]} />{p.item.name}</h3>
      <div class={s.bar}><InfoBadge tone="accent">{p.item.fileKind}</InfoBadge><InfoBadge>{p.group.label}</InfoBadge>
        <span class={s.actions}><button type="button" class={s.button} onClick={() => ctx.copy(p.item.path)}><Icon glyph="copy" small />Copy path</button>
          <button type="button" class={s.button} onClick={full}>Open full view <Icon glyph="external" small /></button></span></div>
    </header>
    <div class={s.preview}><Switch>
      <Match when={p.item.memory.length}><HiddenBoxes boxes={boxes} /><MemoryChanges tab={p.tab} rows={p.item.memory} boxes={boxes} /></Match>
      <Match when={p.item.fileKind === 'db' || !p.item.file}><ArtifactPreview tab={p.tab} item={p.item} /></Match>
      <Match when={p.item.file}><WorkspaceDiff tab={p.tab} item={p.item} record={record()} /></Match>
    </Switch></div>
  </article>
}

export default function Changes(props: TabProps) {
  const ctx = untrack(() => props.shell.ctx)
  const data = () => props.detail()?.data
  const [mode, setMode] = createSignal('all'), [filter, setFilter] = createSignal(''), [kind, setKind] = createSignal('all')
  const [selection, select] = createSignal<string>(), [hideTree, setHideTree] = createSignal(false)
  // Older changes parts omit the inventory. The server and offline bundles call the Artifacts tab's part "record".
  const read = ctx.detail<DetailAgent>(createMemo(() => data() && data()?.artifacts == null ? agentPath(props, '', { part: 'record' }) : undefined))
  const inventory = createMemo(() => data()?.artifacts != null ? data() : read()?.data)
  const sessionFields = () => {
    const base: SessionFields | undefined = data() as SessionFields | undefined, extra = inventory() as SessionFields | undefined
    return { session_folder: base?.session_folder ?? extra?.session_folder, custom_db_tables: base?.custom_db_tables ?? extra?.custom_db_tables }
  }
  const files = listPages(props, 'files', createMemo(() => data()?.files), createMemo(() => data()?.pages?.files))
  const artifacts = listPages(props, 'artifacts', createMemo(() => inventory()?.artifacts), createMemo(() => inventory()?.pages?.artifacts))
  const tests = listPages(props, 'tests', createMemo(() => data()?.tests), createMemo(() => data()?.pages?.tests))
  const groups = createMemo(() => buildChangesTree({ files: files.rows(), memory_changes: data()?.memory_changes, project: props.agent()?.project,
    artifacts: artifacts.rows(), artifacts_folders: inventory()?.artifacts_folders, ...sessionFields() }))
  const figures = createMemo(() => changeFigures(files.rows(), data()?.totals))
  const changedCount = () => (figures().files ?? 0) + groups().reduce((n, g) => n + g.items.filter(v => !v.file && v.memory.length).length, 0)
  const runs = createMemo(() => uniqueTests(tests.rows()))
  const results = createMemo(() => {
    const rows = runs(), totals = data()?.test_totals
    const partial = tests.more() || (totals?.runs ?? 0) > tests.rows().length
    const durations = rows.flatMap(r => r.duration_ms == null ? [] : [r.duration_ms])
    return { count: partial && totals ? totals.runs : rows.length, passed: partial && totals ? totals.passed : rows.filter(r => r.passed === true).length,
      failed: partial && totals ? totals.failed : rows.filter(r => r.passed === false).length,
      ms: durations.length ? durations.reduce((a, b) => a + b, 0) : undefined, partial, missingDuration: durations.length < rows.length }
  })
  const narrowed = () => mode() === 'changed' || !!filter().trim() || kind() !== 'all'
  const visible = createMemo(() => {
    const q = filter().trim().toLowerCase().replaceAll('\\', '/')
    return groups().map(group => ({ group, items: group.items.filter(v => (mode() !== 'changed' || changed(v))
      && (kind() === 'all' || kind() === v.fileKind || kind() === 'code' && v.fileKind === 'test' || kind() === 'session' && group.area === 'Session Folder')
      && (!q || [v.id, v.name, v.fileKind, group.label].some(s => s.toLowerCase().includes(q)))) }))
      .filter(g => g.items.length || !narrowed() && g.group.count)
  })
  const selected = createMemo(() => {
    const id = selection(), memory = props.entry.memoryKey
    for (const { group, items } of visible()) {
      const item = items.find(v => id ? id === v.id : memory && v.memory.some(m => changeKey(m) === memory))
      if (item) return { group, item }
    }
    const first = visible().find(g => !g.group.collapsedByDefault && g.items.length)
    return first ? { group: first.group, item: first.items[0] } : undefined
  })
  const totalArtifacts = () => inventory()?.artifacts_total ?? artifacts.rows().length
  const totalBytes = () => inventory()?.artifacts_bytes ?? (inventory()?.artifacts?.some(a => typeof a.size_bytes === 'number')
    ? artifacts.rows().reduce((n, a) => n + (typeof a.size_bytes === 'number' ? a.size_bytes : 0), 0) : undefined)
  return <Resource read={props.detail}>{() => <section class={s.explorer} aria-label="Changes workspace">
    <header class={s.controls}><div class={s.bar}>
      <Segmented label="Workspace mode" value={mode()} onChange={setMode} options={[{ id: 'all', label: 'All files & artifacts' },
        { id: 'changed', label: `Changed files (${fmtNum(changedCount())})` }, { id: 'tests', label: `Test runs (${fmtNum(results().count)})` }]} />
      <div class={s.summary} aria-label="Workspace summary">
        <InfoBadge>{fmtNum(changedCount())} changed</InfoBadge><Delta added={figures().added} removed={figures().removed} />
        <Show when={inventory()}><InfoBadge>{fmtNum(totalArtifacts())} artifacts{totalBytes() != null && ` · ${fmtBytes(totalBytes())}`}</InfoBadge></Show>
        <InfoBadge tone={results().failed ? 'bad' : results().passed ? 'ok' : 'neutral'}>{results().passed} passed · {results().failed} failed</InfoBadge>
      </div></div>
      <Show when={mode() !== 'tests'}><div class={s.bar}>
        <label class={s.search}><Icon glyph="search" small /><input type="search" aria-label="Filter paths" placeholder="Filter paths, scripts, plans, memory…"
          value={filter()} onInput={e => setFilter(e.currentTarget.value)} /></label>
        <div class={s.filters} role="group" aria-label="File kind"><For each={filters}>{([id, label]) =>
          <button type="button" class={s.pill} aria-pressed={kind() === id ? 'true' : 'false'} onClick={() => setKind(id)}>{label}</button>}</For></div>
      </div></Show>
    </header>
    <Show when={mode() !== 'tests'} fallback={<section class={s.tests} aria-label="Test runs">
      <div class={s.bar}><h3>Test runs</h3><InfoBadge tone="ok">{results().passed} passed</InfoBadge><InfoBadge tone={results().failed ? 'bad' : 'neutral'}>{results().failed} failed</InfoBadge>
        <Show when={results().ms != null}><span class={s.note}>{results().partial || results().missingDuration ? 'Recorded time of listed runs' : 'Total time'} · {fmtMs(results().ms)}</span></Show></div>
      <For each={runs()} fallback={<p class={s.note}>No recorded test runs.</p>}>{run => <div class={s.run}>
        <InfoBadge tone={run.passed == null ? 'neutral' : run.passed ? 'ok' : 'bad'}>{run.passed == null ? 'Unknown' : run.passed ? 'Pass' : 'Fail'}</InfoBadge>
        <code title={run.command}>{run.command}</code><span>{run.duration_ms == null ? '—' : fmtMs(run.duration_ms)}</span><time>{stampSec(run.ts)}</time>
      </div>}</For><MoreRows pages={tests} noun="test runs" total={data()?.test_totals?.runs} />
    </section>}>
      <div class={s.split} data-hidden={hideTree() ? 'true' : undefined}>
        <nav class={s.tree} aria-label="File locations">
          <button class={s.treeToggle} type="button" aria-expanded={hideTree() ? 'false' : 'true'} onClick={() => setHideTree(v => !v)}>
            <Icon glyph="layout" small />{hideTree() ? 'Show file locations' : 'File locations'}<Icon glyph={hideTree() ? 'chev' : 'down'} small /></button>
          <Show when={!hideTree()}><div class={s.treeScroll}>
            <For each={visible()} keyed={g => g.group.id}>{(entry, index) => <>
              <Show when={index() === 0 || visible()[index() - 1]?.group.area !== entry().group.area}>
                <Show when={entry().group.area !== 'Memory & Instructions'}><h4>{entry().group.area}</h4></Show>
              </Show>
              <Location group={entry().group} items={entry().items} pick={select} selected={selected()?.item.id} filtered={narrowed()} />
            </>}</For>
            <Show when={!visible().length}><p class={s.note}>No listed files match.</p></Show>
            <Show when={figures().partial}><p class={s.note}>{fmtNum(figures().listed)} of {fmtNum(figures().files)} changed files listed</p></Show>
            <MoreRows pages={files} noun="changed files" total={figures().files} />
            <Show when={mode() === 'all'}>
              <Show when={!inventory() && data()?.artifacts == null}><Resource read={read} what="the artifact index" part>{() => null}</Resource></Show>
              <Show when={inventory() && artifacts.rows().length < totalArtifacts()}><p class={s.note}>
                {fmtNum(artifacts.rows().length)} of {fmtNum(totalArtifacts())} artifacts listed
                <Show when={inventory()?.artifacts_folders?.find(f => f.folder == null)?.count}>{count =>
                  ` · ${fmtNum(count())} without indexed paths`}</Show>
              </p></Show>
              <MoreRows pages={artifacts} noun="artifacts" total={totalArtifacts() - (inventory()?.artifacts_folders?.find(f => f.folder == null)?.count ?? 0)} />
            </Show>
          </div></Show>
        </nav>
        <Show keyed when={selected()} fallback={<p class={s.note}>Select a file to inspect its changes or contents.</p>}>{entry =>
          <Inspector tab={props} group={entry.group} item={entry.item} />}</Show>
      </div>
    </Show>
  </section>}</Resource>
}
