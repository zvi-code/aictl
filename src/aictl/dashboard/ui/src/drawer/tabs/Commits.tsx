import { createSignal, For, Show } from 'solid-js'
import { fmtNum, stampSec } from '../../design/format'
import { sharedValues, varyingColumns } from '../columnModel'
import { fileDetail, openAgent, Resource, records, Rows, Section, Stats, text, type TabProps } from '../shared'
import styles from '../drawer.module.css'
import summary from '../summary.module.css'

function safeLink(value: unknown) {
  try { const url = new URL(String(value)); return url.protocol === 'https:' && !url.username && !url.password ? url.href : undefined }
  catch { return undefined }
}

const columns: readonly (readonly [string, string, 'timeSec'?])[] = [['short_sha', 'Commit'], ['ts', 'Time', 'timeSec'], ['subject', 'Subject'],
  ['author_name', 'Author'], ['branch', 'Branch']]

/** The files a commit names, as paths: a list of paths or of records with a path. */
export function commitFiles(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.map(item => text(item) ?? text(records([item])?.[0]?.path)).filter((path): path is string => !!path)
}

export default function Commits(props: TabProps) {
  const [sha, pick] = createSignal<unknown>()
  const openFile = (path: string) => props.shell.open(fileDetail(props.shell.ctx, path, props.entry.id))
  return <Resource read={props.detail}>{data => {
    const selected = () => data().commits?.find(row => row.sha === sha())
    const changed = () => data().files?.length
    return <Section title="Commits">
      <Show when={data().commits?.length !== 0} fallback={<p class={styles.muted}>No commits during this session
        <Show when={changed() != null}>; <Show when={changed()} fallback="no files changed">
          <button type="button" class={summary.name} onClick={() => openAgent(props, props.entry.id, 'changes')}>{fmtNum(changed())} files changed</button>, not committed
        </Show></Show>.</p>}>
        <Stats items={[{ label: 'Commits', value: data().commits?.length,
          detail: 'Commits recorded for the session; Convergence counts the git commit calls it ran' }, { label: 'Branch', value: data().git?.branch },
          { label: 'Pull requests', value: data().commits?.reduce((count, row) => count + (records(row.prs)?.length ?? 0), 0) }]} />
        <Show when={sharedValues(data().commits ?? [], { ts: 'Time', author_name: 'Author', branch: 'Branch' },
          (key, value) => key === 'ts' && typeof value === 'number' ? stampSec(value) : String(value))}>{fixed =>
          <Show when={fixed().length}><p class={summary.shared}>Every commit: <For each={fixed()}>{item =>
            <span>{item.label} <b>{item.value}</b></span>}</For></p></Show>}</Show>
        <Rows label="Commits" rows={data().commits} identity={['sha']} columns={varyingColumns(columns, data().commits ?? [], ['short_sha', 'subject'])}
          actionColumn="short_sha" hints={{ short_sha: row => text(row.sha) }}
          action={{ label: row => `Inspect commit ${text(row.short_sha) ?? text(row.sha)}`, run: row => pick(row.sha) }} />
      </Show>
      <Show when={selected()}>{row => <Section title={text(row().subject) ?? 'Commit detail'}>
        <p class={styles.meta}><span>{text(row().sha)}</span><span>{typeof row().ts === 'number' && stampSec(Number(row().ts))}</span>
          <Show when={text(row().author_name)}>{author => <span>{author()}</span>}</Show></p>
        <div class={styles.bar}><For each={records(row().prs)}>{pr => <Show when={safeLink(pr.url)}>{href =>
          <a class={styles.button} href={href()} target="_blank" rel="noopener noreferrer">#{text(pr.number) ?? String(pr.number)} {text(pr.title)} · {text(pr.state)}</a>
        }</Show>}</For></div>
        <Show when={commitFiles(row().files).length} fallback={<p class={styles.muted}>The files of this commit are not available from this source.</p>}>
          <ul class={summary.files} aria-label="Files of this commit"><For each={commitFiles(row().files)}>{file =>
            <li><button type="button" class={summary.name} onClick={() => openFile(file)}>{file}</button></li>}</For></ul>
        </Show>
      </Section>}</Show>
      <Show when={data().commits?.length && data().prs_note}><p class={styles.muted}>{data().prs_note}</p></Show>
    </Section>
  }}</Resource>
}
