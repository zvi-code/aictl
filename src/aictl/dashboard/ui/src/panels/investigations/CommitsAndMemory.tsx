import { createMemo, untrack } from 'solid-js'
import { fmtNum, stampSec } from '../../design/format'
import { dataOf, type Investigation as Stored } from '../../drawer/investigationModel'
import { Resource } from '../../drawer/shared'
import type { PanelContext } from '../types'
import { TickRows } from './charts'
import type { Opens } from './Investigations'
import { num, str, type Fields } from './model'
import { useItems } from './Report'
import styles from './investigations.module.css'

type Row = { label: string; events: Fields[]; kind: 'commit' | 'memory' }

/** When the session committed and when it wrote its memory files, on the session's time: a tick per commit and per
 * memory update. */
export function CommitsAndMemory(props: { ctx: PanelContext; session: string; report: Stored; opens: Opens }) {
  const ctx = untrack(() => props.ctx)
  const commits = useItems(ctx, props, 'commits')
  const memory = useItems(ctx, props, 'memory')
  return <section class={styles.part} aria-label="Commits and memory updates">
    <div class={styles.partHead}><h3>Commits and memory updates <span class={styles.muted}>· {fmtNum(num(dataOf(props.report, 'commits').commits))} commits ·
      {' '}{fmtNum(num(dataOf(props.report, 'memory').updates))} memory updates to {fmtNum(num(dataOf(props.report, 'memory').files))} files</span></h3></div>
    <Resource read={commits} what="the commits" part>{commitData => <Resource read={memory} what="the memory updates" part>{memoryData => {
      const rows = createMemo((): Row[] => {
        const memoryRows = new Map<string, Fields[]>()
        for (const item of memoryData().items ?? []) {
          const path = item.name
          memoryRows.set(path, [...(memoryRows.get(path) ?? []), { ...item.detail, ts: item.ts }])
        }
        return [{ label: `Commits · ${fmtNum((commitData().items ?? []).length)}`, kind: 'commit',
          events: (commitData().items ?? []).map(item => ({ ...item.detail, ts: item.ts, sha: item.name })) },
          ...[...memoryRows].map(([path, events]): Row => ({ label: `${path.split(/[\\/]/).pop()} · ${fmtNum(events.length)}`, kind: 'memory', events }))]
      })
      return <TickRows name="Commits and memory updates over time" rows={rows()} events={row => row.events.filter(event => num(event.ts) != null)} at={event => num(event.ts)!}
        weight={event => (num(event.lines_added) ?? 0) + (num(event.lines_removed) ?? 0) + 1} label={row => row.label}
        rowCard={row => () => row.kind === 'commit'
          ? { title: 'Commits of the session', value: `${fmtNum(row.events.length)} commits`, definition: 'Commits recorded for the session, a tick each.',
            open: { label: 'Open the session’s commits', run: () => props.opens.commits() } }
          : { title: str(row.events[0]?.path), value: `${fmtNum(row.events.length)} updates`, definition: 'Writes to a memory file of the tool, a tick each.',
            open: { label: 'Open the file: its versions and diffs', run: () => props.opens.file(str(row.events[0]?.path)) } }}
        card={(row, list) => () => row.kind === 'commit'
          ? { title: `${fmtNum(list.length)} ${list.length === 1 ? 'commit' : 'commits'}`, value: list.length === 1 ? stampSec(num(list[0].ts))
            : `${stampSec(num(list[0].ts))} to ${stampSec(num(list.at(-1)!.ts))}`, definition: 'Commits recorded for the session in this part of its time.',
            facts: list.slice(0, 6).map(event => [str(event.sha).slice(0, 7), str(event.subject).slice(0, 90) || 'subject not kept'] as [string, string]),
            open: { label: 'Open the session’s commits', run: () => props.opens.commits() } }
          : { title: `${fmtNum(list.length)} ${list.length === 1 ? 'update' : 'updates'} of ${str(list[0].path).split(/[\\/]/).pop()}`,
            value: `+${fmtNum(list.reduce((sum, event) => sum + (num(event.lines_added) ?? 0), 0))} −${fmtNum(list.reduce((sum, event) => sum + (num(event.lines_removed) ?? 0), 0))} lines`,
            definition: str(list[0].path), facts: list.slice(0, 6).map(event => [stampSec(num(event.ts)),
              `${str(event.operation)} · ${str(event.mechanism)} · ${str(event.agent_id) || 'main agent'} · ${fmtNum(num(event.before_bytes))} → ${fmtNum(num(event.after_bytes))} bytes`] as [string, string]),
            open: { label: 'Open the file: its versions and diffs', run: () => props.opens.file(str(list[0].path)) } }} />
    }}</Resource>}</Resource>
  </section>
}
