import { createSignal } from 'solid-js'
import { fileStamp } from '../design/format'
import { withProjects } from '../data/filters'
import { defaultNodeScope, type UrlPatch } from '../data/urlState'
import { path } from '../drawer/shared'
import { shortSessionId } from '../panels/insights/sessionName'
import type { PanelContext } from '../panels/types'
import { offlinePage, packAnswers, type Answers } from './bundle'
import { detailReads } from './detailReads'
import { nextExportEpoch, setRecording, type OfflineMeta } from './mode'
import { createRecorder, settled, type Recorder } from './recorder'
import { answerKey } from './urlKey'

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
  /** The page's context: the paths the drawer's reads take. */
  ctx: PanelContext
  /** The session id the session routes take, when it is known. */
  sessionId?: string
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
/** The session's whole-session reads (the server's offline_details): every model call's thinking and every step's
 * source evidence, from which the copy answers each step's own read (derive.ts). */
const OFFLINE_PARTS = ['thinking', 'evidence'] as const
/** The board fields the drawer's header and detail windows read: the tool's label, the board's range. */
const BOARD_FIELDS = ['tool_labels', 'range']
/** The skill evidence Flow's skill filters read (category=skills): all of it in one read (the flow route's maximum). */
const SKILLS_LIMIT = 10000
/** Detail reads in flight at once, and the rounds of reads that name further reads (the context pane's files). */
const DETAIL_READERS = 6
const DETAIL_ROUNDS = 3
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

/** Read *urls* through the page's fetch (the recorder while saving), *readers* at a time. */
async function readAll(urls: readonly string[], signal: AbortSignal, readers = DETAIL_READERS) {
  let next = 0
  const reader = async () => {
    while (!signal.aborted && next < urls.length) {
      const url = urls[next++]
      await fetch(url).then(answer => answer.text()).catch(() => undefined)
    }
  }
  await Promise.all(Array.from({ length: Math.min(readers, urls.length) }, reader))
}

/** The reads of the whole session beside the tabs: the node names, the board fields the drawer reads, the bulk parts
 * and the skill evidence. */
export function wholeReads(at: Pick<ExportTarget, 'ctx' | 'session'>) {
  const { ctx } = at
  const scoped = (route: string, values: Parameters<typeof path>[2]) => withProjects(path(ctx, route, values), ctx.filters())
  return [
    NODES_ROUTE,
    ...ctx.boardSections?.(BOARD_FIELDS) ?? [],
    ...OFFLINE_PARTS.map(part => scoped('/api/board/agent/offline', { id: at.session, part })),
    scoped('/api/board/agent/flow', { id: at.session, category: 'skills', limit: SKILLS_LIMIT }),
  ]
}

/** Open each tab in turn and wait until its reads settle, with the whole-session reads going on beside them (a tab
 * mounted out of sight would render all its rows at once); then what each step and the context pane open; then the
 * investigation screen when there is a report. */
async function walk(at: ExportTarget, recorder: Recorder, signal: AbortSignal, started: number) {
  let investigation = false
  const of = at.tabs.length + 2
  const report = (step: number, label: string) =>
    setJob({ phase: 'reading', step, of, label, size: recorder.size(), failed: recorder.failed().length, started })
  const timer = setInterval(() => {
    const now = job()
    if (now?.phase === 'reading') setJob({ ...now, size: recorder.size(), failed: recorder.failed().length })
  }, 500)
  try {
    const whole = readAll(wholeReads(at), signal, Infinity)
    const tabs: OfflineMeta['tabs'] = []
    for (const [index, tab] of at.tabs.entries()) {
      report(index + 1, tab.label)
      recorder.touch()
      at.changeTab(tab.id)
      const complete = await settled(recorder, signal)
      if (signal.aborted) return
      tabs.push({ ...tab, complete })
    }
    await whole
    if (signal.aborted) return

    report(at.tabs.length + 1, 'What each step opens')
    const source = { ctx: at.ctx, entry: at.session, session: at.sessionId }
    const asked = new Set<string>()
    for (let round = 0; round < DETAIL_ROUNDS && !signal.aborted; round++) {
      const fresh = detailReads(source, recorder.answers).filter(url => !asked.has(url) && !recorder.answers[answerKey(url)])
      if (!fresh.length) break
      fresh.forEach(url => asked.add(url))
      report(at.tabs.length + 1, `What each step opens: ${fresh.length} reads`)
      await readAll(fresh, signal)
    }
    if (signal.aborted) return

    const session = investigatedSession(recorder.answers)
    if (session) {
      report(of, 'Investigation screen')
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
  setJob({ phase: 'reading', step: 0, of: at.tabs.length + 2, label: '', size: 0, failed: 0, started })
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
