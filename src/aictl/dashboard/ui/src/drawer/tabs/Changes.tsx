import { createMemo } from 'solid-js'
import { createBoxes, HiddenBoxes } from '../../ui/Box'
import { fmtNum } from '../../design/format'
import { MemoryChanges } from '../MemoryViews'
import { changeFigures } from '../changeFigures'
import { listPages, MoreRows } from '../listPages'
import { fileDetail, Resource, Rows, Section, Stats, type TabProps } from '../shared'

export default function Changes(props: TabProps) {
  const boxes = createBoxes('aictl-pref-changes-boxes')
  // The server lists the 200 most recently changed files; the older ones are read page by page.
  const files = listPages(props, 'files', createMemo(() => props.detail()?.data?.files),
    createMemo(() => props.detail()?.data?.pages?.files))
  return <Resource read={props.detail}>{data => {
    const figures = () => changeFigures(files.rows(), data().totals)
    return <>
    <HiddenBoxes boxes={boxes} />
    <Section title={figures().partial ? `Files changed · ${fmtNum(figures().listed)} of ${fmtNum(figures().files)} listed` : 'Files changed'}>
      <Stats items={[{ label: 'Files', value: figures().files, detail: figures().partial ? `${fmtNum(figures().listed)} listed, the most recently changed` : undefined },
        { label: 'Tests', value: data().tests?.length },
        { label: 'Recorded added lines', value: figures().added, detail: 'Of every file the session changed' },
        { label: 'Recorded removed lines', value: figures().removed, detail: 'Of every file the session changed' }]} />
      <Rows label="Changed files" rows={files.rows()} identity={['path']}
        columns={[['path', 'Path', 'path'], 'lines_added', 'lines_removed', 'edits']} actionColumn="path"
        action={{ label: row => `Open ${row.path}`, run: row => props.shell.open(fileDetail(props.shell.ctx, row.path, props.entry.id)) }} />
      <MoreRows pages={files} noun="changed files" total={figures().files} />
    </Section>
    <MemoryChanges tab={props} boxes={boxes} rows={data().memory_changes} />
    <Section title="Test runs"><Rows label="Test runs" rows={data().tests} identity={['ts', 'command']}
      columns={[[ 'ts', 'Time', 'time' ], 'command', 'passed', ['duration_ms', 'Duration (ms)', 'number']]} /></Section>
    </>
  }}</Resource>
}
