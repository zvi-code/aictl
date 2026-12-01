import { For, Show } from 'solid-js'
import { fmtBytes, fmtDur, fmtNum, stamp } from '../design/format'
import { Dialog } from '../ui/Dialog'
import { Icon } from '../ui/Icon'
import { Tooltip } from '../ui/Tooltip'
import { askToSave, cancelSave, chooseLayer, discardSave, dismissSave, exportJob, leftOutLine, saveCopy, TIME_BUDGET, type ExportJob,
  type ExportTarget, type Stage } from './exporter'
import { LAYERS, layerSize, tabIncluded } from './layers'
import { RECORD_BUDGET } from './recorder'
import { offlineCopy } from './mode'
import { READ_TIMEOUT } from './tabReads'
import styles from './offline.module.css'

/** What an offline copy says about itself, in words. */
function copyLine() {
  const meta = offlineCopy()
  if (!meta) return ''
  const held = meta.tabs.filter(tab => tabIncluded(tab.id, meta.layers))
  const missing = held.filter(tab => !tab.complete).map(tab => tab.label)
  return `Offline copy of ${meta.title}, saved ${stamp(meta.savedAt, true)}${meta.version ? ` by aictl ${meta.version}` : ''}. ` +
    `It holds one session: ${held.map(tab => tab.label).join(', ') || 'Flow'}${meta.investigation ? ' and the investigation screen' : ''}` +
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
      text="Save this session as one HTML file that opens without aictl: its Flow, and the layers you choose"
      onClick={() => askToSave(props.target())}><Icon glyph="save" /></Tooltip>
  </Show>
}

const phase = <P extends ExportJob['phase']>(name: P) => () => {
  const job = exportJob()
  return job?.phase === name ? job as Extract<ExportJob, { phase: P }> : undefined
}
const confirming = phase('confirm'), reading = phase('reading'), writing = phase('writing'),
  done = phase('done'), failed = phase('failed')
const elapsed = (started: number) => fmtDur((Date.now() - started) / 1000)
const reads = (count: number) => `${fmtNum(count)} ${count === 1 ? 'read' : 'reads'}`

/** One phase of the reads, with its real counts: "Reading drawers 120 of 358". */
export function stageLine(stage: Stage) {
  const counts = stage.of ? ` ${fmtNum(stage.done)} of ${fmtNum(stage.of)}${stage.unit === 'tabs' ? ' tabs' : ''}` : ''
  const state = stage.state === 'waiting' ? ' · waiting' : stage.state === 'done' ? ' · done' : stage.state === 'stopped' ? ' · stopped' : ''
  return `${stage.label}${counts}${state}`
}

/** A read's key (path and query) cut to *max* characters; the whole key is on hover. */
export const shortRead = (key: string, max = 90) => key.length <= max ? key : `${key.slice(0, max - 1)}…`

/** How long each phase took: "bundle 2 s · writing 1 s". */
export const phaseLine = (phases: { phase: string; seconds: number }[]) =>
  phases.map(item => `${item.phase} ${fmtDur(item.seconds)}`).join(' · ')

/** Asks before saving and names the file, then shows each phase of the reads and lets the reader stop them. */
export function SaveOfflineDialog() {
  return <Dialog title="Save offline" open={!!exportJob()} onClose={dismissSave} actions={<>
    <Show when={confirming()}><button type="button" class={styles.primary} data-save-offline onClick={() => void saveCopy()}>
      {confirming()?.picker ? 'Choose where and save' : 'Save'}</button></Show>
    <Show when={reading()}>
      <button type="button" class={styles.primary} data-save-stop title="Stop reading and write what was read" onClick={cancelSave}>Stop and save what was read</button>
      <button type="button" class={styles.secondary} data-save-discard title="Stop reading and write nothing" onClick={discardSave}>Discard</button>
    </Show>
  </>}>
    <Show when={confirming()}>{job => <>
      <p class={styles.lead}>The file holds this one session: its Flow, complete, with every step's detail and hover, and
        the layers checked below. Prompt and response text is in it when the node keeps text. Anyone who has the file
        can read it.</p>
      <fieldset class={styles.layers} data-save-layers>
        <legend>What the copy holds · estimated {fmtBytes(job().estimate)}</legend>
        <For each={LAYERS}>{layer => <label data-layer={layer.id}>
          <input type="checkbox" checked={job().layers.includes(layer.id)} disabled={layer.required}
            onChange={event => chooseLayer(layer.id, event.currentTarget.checked)} />
          {layer.label}{layer.required ? ' (always)' : ''} · {layerSize(layer, job().counts, fmtBytes)}</label>}</For>
      </fieldset>
      <Show when={job().large}><p class={styles.problem} data-save-large>About {fmtBytes(job().estimate)}: near the
        {' '}{fmtBytes(RECORD_BUDGET)} the page keeps while it saves. The save holds it all in this tab's memory; uncheck a
        layer to make it smaller.</p></Show>
      <p class={styles.lead}>File: <span class={styles.file} data-save-file>{job().file}</span>{job().picker
        ? ', in the folder you choose next.' : ", in your browser's downloads folder."}</p>
      <p class={styles.note}>The server reads the layers chosen in a few bulk reads and sends them as it reads. A tab of a
        layer not checked shows "not included in this copy". A read that takes over {fmtDur(READ_TIMEOUT / 1000)} is left
        out and marked "not saved". The save reads for at most {fmtDur(TIME_BUDGET / 1000)}, then writes what it has;
        Stop, or closing this dialog or the session window, writes what was read until then.</p>
    </>}</Show>
    <Show when={reading()}>{job => <div data-save-progress>
      <p class={styles.figures}>Saving as <span class={styles.file}>{job().file}</span></p>
      <ul class={styles.stages}><For each={job().stages}>{stage =>
        <li data-stage={stage.id} data-state={stage.state}>{stageLine(stage)}
          <Show when={stage.of}><progress class={styles.progress} max={stage.of} value={stage.done} /></Show></li>}</For></ul>
      <Show when={job().label}><p class={styles.note}>Now: {job().label}</p></Show>
      <p class={styles.figures}>{fmtBytes(job().size)} of answers so far · {elapsed(job().started)} of at most {fmtDur(TIME_BUDGET / 1000)}</p>
      <Show when={job().failed}><p class={styles.problem}>{reads(job().failed)} failed or timed out so far; the copy says "not saved" where they are shown.</p></Show>
    </div>}</Show>
    <Show when={writing()}>{job => <p class={styles.figures}>Writing <span class={styles.file}>{job().file}</span> from{' '}
      {fmtBytes(job().size)} of answers · {elapsed(job().started)}</p>}</Show>
    <Show when={done()}>{job => <div data-save-done>
      <p class={styles.lead} data-save-where>{job().where}: {fmtBytes(job().size)} in {fmtDur(job().seconds)}.</p>
      <p class={styles.figures} data-save-estimate>Estimated before the save: {fmtBytes(job().estimate)} · written: {fmtBytes(job().size)}</p>
      <Show when={job().partial}><p class={styles.problem}>{job().partial}.</p></Show>
      <Show when={job().leftOut}><p class={styles.problem} data-save-left-out>{leftOutLine(job().leftOut)}</p></Show>
      <Show when={job().dropped}><p class={styles.problem} data-save-dropped>{reads(job().dropped)} the page had read were
        dropped past its {fmtBytes(RECORD_BUDGET)} while it saved; the copy says "not saved" where they are shown.</p></Show>
      <Show when={job().incomplete.length}><p class={styles.problem}>Not read to its end: {job().incomplete.join(', ')}.</p></Show>
      <Show when={job().phases.length}><p class={styles.figures} data-save-phases>Time: {phaseLine(job().phases)}</p></Show>
      <Show when={job().failed}><p class={styles.problem}>{reads(job().failed)} failed or timed out; the copy says "not saved" or shows their error{job().failures.length ? ':' : '.'}</p>
        <Show when={job().failures.length}><ul class={styles.stages} data-save-failures><For each={job().failures}>{key =>
          <li title={key}><span class={styles.file}>{shortRead(key)}</span></li>}</For></ul></Show>
        <Show when={job().failed > job().failures.length}><p class={styles.note}>
          {fmtNum(job().failed - job().failures.length)} more the server left out without naming them.</p></Show>
      </Show>
    </div>}</Show>
    <Show when={failed()}>{job => <p class={styles.problem} role="alert">Could not save the copy: {job().message}</p>}</Show>
  </Dialog>
}
