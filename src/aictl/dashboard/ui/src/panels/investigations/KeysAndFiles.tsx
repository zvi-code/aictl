import { createMemo, createSignal, Show, untrack } from 'solid-js'
import { fmtMs, fmtNum, stampSec, toolDetailLabel } from '../../design/format'
import { dataOf, type Investigation as Stored } from '../../drawer/investigationModel'
import { Resource } from '../../drawer/shared'
import { Segmented } from '../../ui/Segmented'
import type { PanelContext } from '../types'
import { HBars, TickRows, Treemap } from './charts'
import type { Card } from './HoverCard'
import type { Opens } from './Investigations'
import { distinctNames, keyGroup, KEY_GROUPS, num, str, type Fields } from './model'
import { useItems } from './Report'
import styles from './investigations.module.css'

// The keys the treemap draws one by one; the rest share one tile.
const KEYS_SHOWN = 40
const FILES_SHOWN = 10
const clip = (text: string, length: number) => text.length > length ? `${text.slice(0, length - 1)}…` : text

/** The name of a call key for people: "Bash › git › commit", "ccd_turn › update_plan". */
export const keyLabel = (row: Fields) => toolDetailLabel(str(row.tool_name), str(row.detail_kind), str(row.detail))

function keyCard(row: Fields, total: number, opens: Opens): () => Card {
  return () => ({
    title: keyLabel(row), value: `${fmtNum(num(row.calls))} calls`,
    definition: 'Tool calls of every agent with this call key: the tool, and for a shell call the program it ran and its subcommand.',
    facts: [['Failed', `${fmtNum(num(row.failed))}${Object.keys((row.exit_codes ?? {}) as object).length ? ` · exit ${Object.entries(row.exit_codes as Record<string, number>)
      .map(([code, count]) => `${code}: ${fmtNum(count)}`).join(', ')}` : ''}`],
      ['Share of all calls', `${fmtNum(Math.round(1000 * (num(row.calls) ?? 0) / Math.max(1, total)) / 10)}%`],
      ['Median · 90th percentile', `${fmtMs(num(row.p50_ms))} · ${fmtMs(num(row.p90_ms))}`], ['Total time', fmtMs(num(row.duration_ms))],
      ['Agents that ran it', fmtNum(num(row.agents))], ['First · last', `${stampSec(num(row.first_ts))} · ${stampSec(num(row.last_ts))}`],
      ...((Array.isArray(row.top_targets) ? row.top_targets as Fields[] : []).slice(0, 3)
        .map((target, index) => [`Most used ${index + 1}`, `${fmtNum(num(target.calls))}× ${clip(str(target.target), 90)}`] as [string, string]))],
    rows: { kind: 'calls', tool: str(row.tool_name), detail: str(row.detail) },
    open: { label: `Open ${keyLabel(row)}: its calls, failures and sessions`, run: () => opens.key(str(row.tool_name), str(row.detail_kind), str(row.detail)) },
  })
}

export function KeysAndFiles(props: { ctx: PanelContext; session: string; report: Stored; opens: Opens }) {
  const ctx = untrack(() => props.ctx)
  const commands = useItems(ctx, props, 'commands')
  const files = useItems(ctx, props, 'files')
  // The treemap and the file lists show the most used first; each expands to all of them.
  const [allKeys, setAllKeys] = createSignal(false)
  const [allFiles, setAllFiles] = createSignal(false)
  const commandData = () => dataOf(props.report, 'commands')
  const fileData = () => dataOf(props.report, 'files')
  return <div class={styles.columns}>
    <section class={styles.part} aria-label="Tools and commands by key">
      <div class={styles.partHead}><h3>Tools and commands by key <span class={styles.muted}>· whole session · every agent · {fmtNum(num(commandData().calls))} calls,
        {' '}{fmtNum(num(commandData().failed))} failed · area: calls</span></h3>
        <Show when={(num(commandData().keys) ?? 0) > KEYS_SHOWN}>
          <Segmented label="Keys drawn" value={allKeys() ? 'all' : 'top'} onChange={value => setAllKeys(value === 'all')}
            options={[{ id: 'top', label: `${KEYS_SHOWN} most used` }, { id: 'all', label: `All ${fmtNum(num(commandData().keys))}` }]} />
        </Show></div>
      <Resource read={commands} what="the call keys" part>{data => {
        const rows = createMemo(() => {
          const all = (data().items ?? []).map(item => item.detail as Fields).sort((a, b) => (num(b.calls) ?? 0) - (num(a.calls) ?? 0))
          const shown = allKeys() ? all.length : KEYS_SHOWN, rest = all.slice(shown)
          return rest.length ? [...all.slice(0, shown), { tool_name: `${fmtNum(rest.length)} more keys`, detail_kind: '', detail: '', rest: true,
            calls: rest.reduce((sum, row) => sum + (num(row.calls) ?? 0), 0), failed: rest.reduce((sum, row) => sum + (num(row.failed) ?? 0), 0) }] : all
        })
        const total = () => num(commandData().calls) ?? 0
        return <Treemap rows={rows()} value={row => num(row.calls) ?? 0} part={row => num(row.failed) ?? 0} label={keyLabel}
          group={row => row.rest ? 'other' : keyGroup(row)} groups={KEY_GROUPS}
          card={row => row.rest ? () => ({ title: str(row.tool_name), value: `${fmtNum(num(row.calls))} calls`,
            definition: `The call keys past the ${KEYS_SHOWN} most used, in one tile.`, facts: [['Failed', fmtNum(num(row.failed))]],
            open: { label: 'Draw every key', run: () => setAllKeys(true) } })
            : keyCard(row, total(), props.opens)} />
      }}</Resource>
    </section>
    <section class={styles.part} aria-label="Files, named">
      <div class={styles.partHead}><h3>Files, named <span class={styles.muted}>· whole session · every agent · {fmtNum(num(fileData().files))} files</span></h3></div>
      <Resource read={files} what="the files" part>{data => {
        const rows = createMemo(() => (data().items ?? []).map(item => item.detail as Fields))
        const allRead = createMemo(() => rows().filter(row => num(row.reads)).sort((a, b) => (num(b.reads) ?? 0) - (num(a.reads) ?? 0)))
        const allWritten = createMemo(() => rows().filter(row => num(row.writes)).sort((a, b) => (num(b.writes) ?? 0) - (num(a.writes) ?? 0)))
        const read = createMemo(() => allFiles() ? allRead() : allRead().slice(0, FILES_SHOWN))
        const written = createMemo(() => allFiles() ? allWritten() : allWritten().slice(0, FILES_SHOWN))
        const names = createMemo(() => distinctNames([...read(), ...written()].map(row => str(row.path))))
        const nameOf = (row: Fields) => names().get(str(row.path)) ?? str(row.path)
        const fileCard = (row: Fields) => (): Card => ({
          title: nameOf(row), value: `${fmtNum(num(row.reads))} reads · ${fmtNum(num(row.writes))} writes`, definition: str(row.path),
          facts: [['Read again', fmtNum(num(row.repeat_reads))], ['Read after a compaction', fmtNum(num(row.reads_after_compaction))],
            ['Agents reading · writing', `${fmtNum(num(row.read_agents))} · ${fmtNum(num(row.write_agents))}`],
            ['Lines', `+${fmtNum(num(row.lines_added))} −${fmtNum(num(row.lines_removed))}`], ['Failed edits', fmtNum(num(row.failed_edits))],
            ['Writes after tests', fmtNum(num(row.written_after_tests))]],
          open: { label: 'Open the file: its versions and diffs', run: () => props.opens.file(str(row.path)) },
        })
        const edits = (row: Fields) => (Array.isArray(row.edits) ? row.edits as Fields[] : []).filter(edit => num(edit.ts) != null)
        return <>
          <Show when={allRead().length > FILES_SHOWN || allWritten().length > FILES_SHOWN}>
            <Segmented label="Files listed" value={allFiles() ? 'all' : 'top'} onChange={value => setAllFiles(value === 'all')}
              options={[{ id: 'top', label: `${FILES_SHOWN} most used` }, { id: 'all', label: `All ${fmtNum(rows().length)} files` }]} />
          </Show>
          <h4>Edits over time <span class={styles.muted}>· {allFiles() ? `all ${fmtNum(allWritten().length)} files written` : `the ${FILES_SHOWN} files written most`} · a tick per write, taller for more lines changed</span></h4>
          <Show when={written().length} fallback={<p class={styles.muted} data-no-writes>No file write is recorded for this session{
            num(fileData().reads) ? `; its ${fmtNum(num(fileData().reads))} reads are below` : ''}.</p>}>
          <TickRows name="Edits over time" rows={written()} events={edits} at={edit => num(edit.ts)!} weight={edit => (num(edit.lines_added) ?? 0) + (num(edit.lines_removed) ?? 0) + 1}
            label={row => `${nameOf(row)} · ${fmtNum(num(row.writes))}`} rowCard={fileCard}
            card={(row, list) => () => {
              const added = list.reduce((sum, edit) => sum + (num(edit.lines_added) ?? 0), 0), removed = list.reduce((sum, edit) => sum + (num(edit.lines_removed) ?? 0), 0)
              const agents = new Set(list.map(edit => str(edit.agent_id) || 'main agent')), turns = new Set(list.map(edit => String(num(edit.turn) ?? '?')))
              return { title: `${nameOf(row)}: ${fmtNum(list.length)} ${list.length === 1 ? 'write' : 'writes'}`, value: `+${fmtNum(added)} −${fmtNum(removed)} lines`,
                definition: str(row.path), facts: [['Time', list.length === 1 ? stampSec(num(list[0].ts)) : `${stampSec(num(list[0].ts))} to ${stampSec(num(list.at(-1)!.ts))}`],
                  ['Agents', [...agents].map(agent => agent === 'main agent' ? agent : agent.slice(0, 9)).join(', ')], [turns.size === 1 ? 'Turn' : 'Turns', [...turns].join(', ')],
                  ['Tools', [...new Set(list.map(edit => str(edit.tool_name)))].join(', ')]],
                open: { label: 'Open the file: its versions and diffs', run: () => props.opens.file(str(row.path)) } }
            }} />
          </Show>
          <h4>{allFiles() ? 'Read' : 'Read most'} <span class={styles.muted}>· {fmtNum(num(fileData().reads))} reads, {fmtNum(num(fileData().repeat_reads))} of a file read before</span></h4>
          <HBars rows={read()} value={row => num(row.reads) ?? 0} tone="reads" label={nameOf} card={fileCard}
            note={row => `${fmtNum(num(row.read_agents))} ${num(row.read_agents) === 1 ? 'agent' : 'agents'} · ${fmtNum(num(row.repeat_reads))} read again · ${fmtNum(num(row.reads_after_compaction))} after a compaction`} />
        </>
      }}</Resource>
    </section>
  </div>
}
