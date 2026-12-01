import { Show } from 'solid-js'
import { fmtBytes, fmtDur, fmtNum, stamp } from '../design/format'
import { Dialog } from '../ui/Dialog'
import { Icon } from '../ui/Icon'
import { Tooltip } from '../ui/Tooltip'
import { askToSave, cancelSave, dismissSave, exportJob, saveCopy, type ExportJob, type ExportTarget } from './exporter'
import { offlineCopy } from './mode'
import styles from './offline.module.css'

/** What an offline copy says about itself, in words. */
function copyLine() {
  const meta = offlineCopy()
  if (!meta) return ''
  const missing = meta.tabs.filter(tab => !tab.complete).map(tab => tab.label)
  return `Offline copy of ${meta.title}, saved ${stamp(meta.savedAt, true)}${meta.version ? ` by aictl ${meta.version}` : ''}. ` +
    `It holds ${fmtNum(meta.tabs.length)} tabs${meta.investigation ? ' and the investigation screen' : ''}` +
    `${missing.length ? `; still reading when saved: ${missing.join(', ')}` : ''}. Live updates and changes are off.`
}

/** The page's mark of an offline copy: the top bar shows it on every screen. */
export function OfflineMark() {
  return <Show when={offlineCopy()}>{meta =>
    <span class={styles.mark} role="status" title={copyLine()} data-offline-mark>
      <Icon glyph="save" small />Offline copy · saved {stamp(meta().savedAt, true)}</span>}</Show>
}

/** The session window's action that saves it offline; an offline copy shows its mark there instead. */
export function SaveOffline(props: { target: () => ExportTarget; class: string }) {
  return <Show when={!offlineCopy()} fallback={<OfflineMark />}>
    <Tooltip class={props.class} label="Save offline"
      text="Save this session window, every tab with all its data, as one HTML file that opens without aictl"
      onClick={() => askToSave(props.target())}><Icon glyph="save" /></Tooltip>
  </Show>
}

const phase = <P extends ExportJob['phase']>(name: P) => () => {
  const job = exportJob()
  return job?.phase === name ? job as Extract<ExportJob, { phase: P }> : undefined
}
const confirming = phase('confirm'), reading = phase('reading'), writing = phase('writing'), done = phase('done'), failed = phase('failed')
const elapsed = (started: number) => fmtDur((Date.now() - started) / 1000)

/** Asks before saving, then shows how far the copy is and lets the reader stop it. */
export function SaveOfflineDialog() {
  return <Dialog title="Save offline" open={!!exportJob()} onClose={dismissSave} actions={<>
    <Show when={confirming()}><button type="button" class={styles.primary} data-save-offline onClick={() => void saveCopy()}>Save</button></Show>
    <Show when={reading() || writing()}><button type="button" class={styles.secondary} onClick={cancelSave}>Stop</button></Show>
  </>}>
    <Show when={confirming()}>
      <p class={styles.lead}>The file holds what this session window shows: every tab, each read to its end, and the
        session's investigation report when it has one. Prompt and response text is in it when the node keeps text.
        Anyone who has the file can read it.</p>
      <p class={styles.note}>Most tabs are read without opening them, six reads at a time; the rest open in turn. Then what
        each step, failure and prompt opens is read. A long session takes a few minutes.</p>
    </Show>
    <Show when={reading()}>{job => <div data-save-progress>
      <progress class={styles.progress} max={job().of} value={job().step} />
      <p class={styles.figures}>{job().step ? `Reading ${fmtNum(job().step)} of ${fmtNum(job().of)}: ${job().label}` : 'Starting'} ·{' '}
        {fmtBytes(job().size)} so far · {elapsed(job().started)}</p>
      <Show when={job().failed}><p class={styles.problem}>{fmtNum(job().failed)} {job().failed === 1 ? 'read' : 'reads'} failed so far; the copy says so where they are shown.</p></Show>
    </div>}</Show>
    <Show when={writing()}>{job => <p class={styles.figures}>Writing the file from {fmtBytes(job().size)} of answers · {elapsed(job().started)}</p>}</Show>
    <Show when={done()}>{job => <div data-save-done>
      <p class={styles.lead}>Saved <span class={styles.file}>{job().file}</span>: {fmtBytes(job().size)} in {fmtDur(job().seconds)}.</p>
      <Show when={job().incomplete.length}><p class={styles.problem}>Not read to its end: {job().incomplete.join(', ')}.</p></Show>
      <Show when={job().failed}><p class={styles.problem}>{fmtNum(job().failed)} {job().failed === 1 ? 'read' : 'reads'} failed; the copy shows their error.</p></Show>
    </div>}</Show>
    <Show when={failed()}>{job => <p class={styles.problem} role="alert">Could not save the copy: {job().message}</p>}</Show>
  </Dialog>
}
