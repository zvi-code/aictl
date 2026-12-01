import { createSignal } from 'solid-js'
import { fileStamp } from '../design/format'
import { defaultNodeScope, type UrlPatch } from '../data/urlState'
import { shortSessionId } from '../panels/insights/sessionName'
import { offlinePage, packAnswers, type Answers } from './bundle'
import { nextExportEpoch, setRecording, type OfflineMeta } from './mode'
import { createRecorder, settled, type Recorder } from './recorder'

/** The session window a copy is saved from: its tabs, and how to open each of them and the investigation screen. */
export interface ExportTarget {
  session: string
  title: string
  node: string | null
  scope: OfflineMeta['scope']
  /** The page's start time (seconds): windows read from it are read the same in the copy. */
  startedAt: number
  /** The tabs that show something in this scope, in the drawer's order. */
  tabs: { id: string; label: string }[]
  /** The tab open now: it is open again at the end. */
  tab: string
  changeTab(id: string): void
  navigate(patch: UrlPatch): void
}

export type ExportJob =
  | { phase: 'confirm' }
  | { phase: 'reading'; step: number; of: number; label: string; size: number; failed: number; started: number }
  | { phase: 'writing'; size: number; started: number }
  | { phase: 'done'; file: string; size: number; seconds: number; failed: number; incomplete: string[] }
  | { phase: 'failed'; message: string }

/** The node names (the board reads them when the page starts) and the session's report, read beside the tabs. */
const NODES_ROUTE = '/api/board/nodes?view=nodes&scope=fleet'
const INVESTIGATION_ROUTE = '/api/board/investigation'
/** The address parameters of a screen: the investigation screen sets them, and they are set back after it. */
const SCREEN_KEYS = ['screen', 'session', 'turn'] as const

const [job, setJob] = createSignal<ExportJob>()
export const exportJob = job
let target: ExportTarget | undefined
let controller: AbortController | undefined

/** Ask before saving: the copy holds what the session window shows. */
export function askToSave(next: ExportTarget) {
  if (controller) return
  target = next
  setJob({ phase: 'confirm' })
}

/** Stop a copy being saved; nothing is written. */
export function cancelSave() { controller?.abort() }

/** Close the dialog; a copy being saved stops. */
export function dismissSave() {
  cancelSave()
  setJob(undefined)
}

/** The session id of a stored investigation report among the recorded answers, if the session has one. */
export function investigatedSession(answers: Answers) {
  for (const [key, answer] of Object.entries(answers)) {
    const url = new URL(key, 'http://offline.invalid')
    if (url.pathname !== INVESTIGATION_ROUTE || answer.status !== 200 || url.searchParams.has('section')) continue
    try {
      const report = JSON.parse(answer.body)?.investigation
      if (report?.sections?.length) return url.searchParams.get('session_id') ?? undefined
    } catch { /* not a report */ }
  }
}

/** The file name of a copy: aictl-session-<short id>-<yyyymmdd-hhmm>.html. */
export const copyName = (session: string, at: number) =>
  `aictl-session-${shortSessionId(session).replace(/[^\w.-]+/g, '-')}-${fileStamp(at)}.html`

function download(name: string, blob: Blob) {
  const url = URL.createObjectURL(blob)
  const link = Object.assign(document.createElement('a'), { href: url, download: name })
  document.body.append(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(url), 60000)
}

/** Open each tab in turn and wait until its reads settle; then the investigation screen when there is a report. */
async function walk(at: ExportTarget, recorder: Recorder, signal: AbortSignal, started: number) {
  const tabs: OfflineMeta['tabs'] = []
  let investigation = false
  const report = (step: number, of: number, label: string) =>
    setJob({ phase: 'reading', step, of, label, size: recorder.size(), failed: recorder.failed().length, started })
  const timer = setInterval(() => {
    const now = job()
    if (now?.phase === 'reading') setJob({ ...now, size: recorder.size(), failed: recorder.failed().length })
  }, 500)
  try {
    void fetch(NODES_ROUTE).catch(() => undefined)
    for (const [index, tab] of at.tabs.entries()) {
      report(index + 1, at.tabs.length, tab.label)
      recorder.touch()
      at.changeTab(tab.id)
      const complete = await settled(recorder, signal)
      if (signal.aborted) return
      tabs.push({ ...tab, complete })
    }
    const session = investigatedSession(recorder.answers)
    if (session) {
      report(at.tabs.length + 1, at.tabs.length + 1, 'Investigation screen')
      const before = new URLSearchParams(location.search)
      recorder.touch()
      at.navigate({ screen: 'investigations', session, turn: null })
      investigation = await settled(recorder, signal)
      at.navigate(Object.fromEntries(SCREEN_KEYS.map(key => [key, before.get(key)])))
    }
    return { tabs, investigation }
  } finally {
    clearInterval(timer)
  }
}

/** Save the open session window as one HTML file: record every answer while each tab is read, then write the file. */
export async function saveCopy() {
  const at = target
  if (!at || controller) return
  controller = new AbortController()
  const { signal } = controller
  const started = Date.now()
  const search = location.search
  const live = globalThis.fetch
  const recorder = createRecorder(live.bind(globalThis))
  setJob({ phase: 'reading', step: 0, of: at.tabs.length, label: '', size: 0, failed: 0, started })
  globalThis.fetch = recorder.fetch
  setRecording(true)
  // The drawer opens again with reads of its own: what it showed before is read again, and recorded.
  nextExportEpoch()
  let walked: Awaited<ReturnType<typeof walk>>
  try {
    walked = await walk(at, recorder, signal, started)
  } catch (error) {
    setJob({ phase: 'failed', message: error instanceof Error ? error.message : String(error) })
    return
  } finally {
    globalThis.fetch = live
    setRecording(false)
    at.changeTab(at.tab)
    controller = undefined
  }
  if (!walked || signal.aborted) { setJob(undefined); return }
  try {
    setJob({ phase: 'writing', size: recorder.size(), started })
    const answer = await live('/offline.html')
    if (!answer.ok) throw new Error(`The server did not give the offline page (HTTP ${answer.status}).`)
    const template = await answer.text()
    const saved = Date.now()
    const meta: OfflineMeta = {
      format: 1, session: at.session, title: at.title, node: at.node, scope: at.scope, savedAt: saved / 1000,
      startedAt: at.startedAt, version: /<meta name="aictl-version" content="([^"]*)">/.exec(template)?.[1] ?? '',
      search, defaultScope: defaultNodeScope(), tabs: walked.tabs, investigation: walked.investigation,
      failed: recorder.failed().length,
    }
    const page = offlinePage(template, meta, await packAnswers(recorder.answers))
    const file = copyName(at.session, saved)
    const blob = new Blob([page], { type: 'text/html' })
    download(file, blob)
    setJob({ phase: 'done', file, size: blob.size, seconds: (Date.now() - started) / 1000, failed: meta.failed,
      incomplete: walked.tabs.filter(tab => !tab.complete).map(tab => tab.label) })
  } catch (error) {
    setJob({ phase: 'failed', message: error instanceof Error ? error.message : String(error) })
  }
}
