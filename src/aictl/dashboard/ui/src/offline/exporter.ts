import { createSignal } from 'solid-js'
import { fileStamp } from '../design/format'
import { withProjects } from '../data/filters'
import { defaultNodeScope } from '../data/urlState'
import { skillPath } from '../drawer/OtherDetail'
import { path } from '../drawer/shared'
import { shortSessionId } from '../panels/insights/sessionName'
import type { PanelContext } from '../panels/types'
import { offlinePage, packAnswers, type Answers } from './bundle'
import { captureAnswers, capturedAnswers } from './capture'
import { detailReads } from './detailReads'
import { readOffscreen, type OfflineMeta } from './mode'
import { settled, type Recorder } from './recorder'
import { createPool, PREFETCHED, readTab, type Read } from './tabReads'
import { answerKey, BUNDLE_ROUTE } from './urlKey'

/** The session window a copy is saved from: its tabs, and the paths its reads take. */
export interface ExportTarget {
  session: string
  title: string
  node: string | null
  scope: OfflineMeta['scope']
  /** The page's start time (seconds): windows read from it are read the same in the copy. */
  startedAt: number
  /** The tabs that show something in this scope, in the drawer's order. */
  tabs: { id: string; label: string }[]
  /** The tab open now. */
  tab: string
  /** The page's context: the paths the drawer's reads take. */
  ctx: PanelContext
  /** The session id the session routes take, when it is known. */
  sessionId?: string
  /** The session's tool (claude-code, copilot, ...): the file is named by it. */
  tool?: string
}

/** One phase of the reads: how many of its reads (or tabs) have ended of those asked so far. */
export interface Stage { id: 'tabs' | 'offscreen' | 'drawers'; label: string; unit: string; done: number; of: number;
  state: 'waiting' | 'running' | 'done' | 'stopped' }

/** What the reads gave: each tab and whether it was read to its end, and the reads given up. */
export interface Walked { tabs: OfflineMeta['tabs']; investigation: boolean; missed: number; stages: Stage[];
  /** The session was read by the server (its bundle), not by walking the tabs. */
  bundled?: boolean }

export type ExportJob =
  | { phase: 'confirm'; file: string; picker: boolean }
  | { phase: 'reading'; file: string; stages: Stage[]; label: string; size: number; failed: number; reused: number; started: number }
  | { phase: 'stopped'; file: string; size: number; failed: number; started: number }
  | { phase: 'writing'; file: string; size: number; started: number }
  | { phase: 'done'; file: string; size: number; seconds: number; failed: number; incomplete: string[]; where: string; partial: string | undefined }
  | { phase: 'failed'; message: string }

/** The node names (the board reads them when the page starts), read beside the tabs. */
const NODES_ROUTE = '/api/board/nodes?view=nodes&scope=fleet'
const INVESTIGATION_ROUTE = '/api/board/investigation'
/** The session's whole-session reads (the server's offline_details): every model call's thinking and every step's
 * source evidence, from which the copy answers each step's own read (derive.ts). */
const OFFLINE_PARTS = ['thinking', 'evidence'] as const
/** The board fields the drawer's header and detail windows read: the tool's label, the board's range. */
const BOARD_FIELDS = ['tool_labels', 'range']
/** The skill evidence Flow's skill filters read (category=skills): all of it in one read (the flow route's maximum). */
const SKILLS_LIMIT = 10000
/** Reads in flight at once (the tabs', the whole session's and the detail reads share one pool), and the rounds of
 * detail reads that name further reads (the context pane's files). */
export const READERS = 6
const DETAIL_ROUNDS = 3
/** How long a save reads at most (ms): then it writes what it has read, and says what is missing. */
export const TIME_BUDGET = 20 * 60000
/** How long a tab rendered off-screen may read (ms), and how long without a new answer before it is left. */
const OFFSCREEN_LIMIT = 120000
const OFFSCREEN_STALL = 30000

const [job, setJob] = createSignal<ExportJob>()
export const exportJob = job
let target: ExportTarget | undefined
let reads: AbortController | undefined
let stoppedByReader = false
/** A save stopped by the reader: what was read, waiting for the reader to save it or not. */
let held: { at: ExportTarget; recorder: Recorder; walked: Walked; started: number; handle: FileHandle | undefined; file: string } | undefined

/** The file a copy is written to, where the browser can ask for its place (File System Access). */
export interface FileHandle { name: string; createWritable(): Promise<{ write(data: Blob): Promise<void>; close(): Promise<void> }> }
type Picker = (options: { suggestedName: string; types: { description: string; accept: Record<string, string[]> }[] }) => Promise<FileHandle>
const picker = () => (globalThis as { showSaveFilePicker?: Picker }).showSaveFilePicker

/** Ask before saving: the copy holds what the session window shows. The file is named now. */
export function askToSave(next: ExportTarget) {
  if (reads) return
  target = next
  held = undefined
  setJob({ phase: 'confirm', file: copyName(next.session, Date.now(), next.tool), picker: !!picker() })
}

/** Stop the reads at once; the dialog then offers to save what was read. */
export function cancelSave() {
  if (!reads) return
  stoppedByReader = true
  reads.abort()
}

/** Close the dialog; a copy being saved stops, and nothing is written. */
export function dismissSave() {
  held = undefined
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

const slug = (text: string) => text.toLowerCase().replace(/[^\w.-]+/g, '-').replace(/^-+|-+$/g, '') || 'session'

/** The file name of a copy: aictl-<tool>-<short session id>-<yyyymmdd-hhmm>.html. */
export const copyName = (session: string, at: number, tool?: string) =>
  `aictl-${slug(tool ?? 'session')}-${slug(shortSessionId(session))}-${fileStamp(at)}.html`

function download(name: string, blob: Blob) {
  const url = URL.createObjectURL(blob)
  const link = Object.assign(document.createElement('a'), { href: url, download: name })
  document.body.append(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(url), 60000)
}

/** Write the copy: to the file the reader chose, else as a download. Returns the name and where it went, in words. */
export async function writeCopy(name: string, blob: Blob, handle?: FileHandle) {
  if (handle) {
    const out = await handle.createWritable()
    await out.write(blob)
    await out.close()
    return { file: handle.name, where: `Saved as ${handle.name} to the folder you chose` }
  }
  download(name, blob)
  return { file: name, where: `Saved as ${name} to your browser's downloads folder` }
}

/** Ask where the file goes, where the browser can (in the Save button's gesture). undefined: the browser cannot ask;
 * null: the reader cancelled. */
export async function chooseFile(name: string): Promise<FileHandle | null | undefined> {
  const pick = picker()
  if (!pick) return undefined
  try {
    return await pick({ suggestedName: name, types: [{ description: 'HTML page', accept: { 'text/html': ['.html'] } }] })
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') return null
    // A picker that cannot run here (a page in a frame, a policy): the copy is downloaded.
    return undefined
  }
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

/** What the server's bundle gave: whether each tab it read was read to its end, the reads it left out, the keys of
 * the answers it gave, and whether it reached its end. *drawers*: its end line says it read the drawers too (every
 * read detailReads names), and *tried* the keys of the reads it left out (a timeout there is a timeout here). */
export interface Bundled { tabs: Record<string, boolean>; missed: number; keys: Set<string>; ended: boolean
  drawers: boolean; tried: Set<string> }

const noBundle = (): Bundled => ({ tabs: {}, missed: 0, keys: new Set(), ended: false, drawers: false, tried: new Set() })

/** The drawer reads the page still makes: those detailReads names that are not saved, and, when the bundle read the
 * drawers, that it did not try either. An older server's bundle has no drawers: the page reads every one not saved. */
export function drawersLeft(named: readonly string[], saved: (key: string) => boolean, bundled: Bundled | undefined) {
  return named.filter(url => {
    const key = answerKey(url)
    return !saved(key) && !(bundled?.drawers && bundled.tried.has(key))
  })
}

/** The bundle of the session window's answers (the server's offline_bundle.py): the session, its tabs read without
 * opening them, and the page's scope, drawer range and project filter, so each answer comes under the request the
 * window itself sends. */
export function bundlePath(at: Pick<ExportTarget, 'ctx' | 'session' | 'sessionId' | 'tabs'>) {
  const { ctx } = at
  // The drawer's range (what errorPath and skillPath add), as one query.
  const range = new URL(skillPath(ctx, 'x'), 'http://offline.invalid').searchParams
  for (const key of ['name', 'scope', 'node_id']) range.delete(key)
  const filters = withProjects('/api/board/agent', ctx.filters()).split('?')[1] ?? ''
  return path(ctx, BUNDLE_ROUTE, { id: at.session, session_id: at.sessionId,
    tabs: at.tabs.map(tab => tab.id).filter(id => PREFETCHED.has(id)).join(','), range: range.toString(), filters })
}

/**
 * Read the server's bundle of the session's answers, one line at a time as the server reads them (gzip NDJSON: a
 * header line, one line per answer, an end line), into *recorder*. *progress* gets the answers planned and done so
 * far. Returns undefined when the server has no bundle (an older server, or a bundle that failed before its first
 * line): the page then reads the session itself. Stopped or cut off, what came is kept.
 */
export async function readBundle(url: string, recorder: Recorder, signal: AbortSignal,
  progress: (planned: number, done: number) => void,
  base: (url: string, stop: AbortSignal) => Promise<Response> = (to, stop) => fetch(to, { signal: stop })): Promise<Bundled | undefined> {
  let answer: Response
  try {
    answer = await base(url, signal)
  } catch {
    return signal.aborted ? noBundle() : undefined
  }
  if (!answer.ok || !answer.body) return undefined
  const got = noBundle()
  let first = true
  /** Take one line; false when the answer is not a bundle. */
  const take = (text: string) => {
    if (!text.trim()) return true
    let item: { bundle?: number; url?: string; status?: number; body?: string; planned?: number; done?: number;
      end?: boolean; tabs?: Record<string, boolean>; missed?: number | string; drawers?: number }
    try { item = JSON.parse(text) } catch { return !first }
    if (first) {
      first = false
      if (item?.bundle !== 1) return false
    } else if (typeof item.url === 'string' && typeof item.body === 'string') {
      recorder.keep(item.url, item.status ?? 200, 'application/json', item.body)
      got.keys.add(answerKey(item.url))
    } else if (item.end) {
      got.tabs = item.tabs ?? {}
      got.missed = typeof item.missed === 'number' ? item.missed : 0
      got.ended = true
      got.drawers = typeof item.drawers === 'number' && item.drawers >= 1
    } else if (typeof item.missed === 'string') {
      got.tried.add(answerKey(item.missed))
    }
    progress(item.planned ?? 0, item.done ?? 0)
    return true
  }
  const bytes = answer.body.getReader()
  const decoder = new TextDecoder()
  let rest = ''
  try {
    for (;;) {
      const { done, value } = await bytes.read()
      rest += decoder.decode(value, { stream: !done })
      const lines = rest.split('\n')
      rest = lines.pop() ?? ''
      for (const text of lines) if (!take(text)) { void bytes.cancel(); return undefined }
      if (done) break
    }
    if (!take(rest)) return undefined
  } catch {
    // Stopped, or the connection was cut: the answers that came are kept, the tabs are not read to their end.
  }
  return first ? undefined : got
}

const newStages = (): Stage[] => [
  { id: 'tabs', label: 'Reading tabs', unit: 'reads', done: 0, of: 0, state: 'waiting' },
  { id: 'offscreen', label: 'Reading tabs off-screen', unit: 'tabs', done: 0, of: 0, state: 'waiting' },
  { id: 'drawers', label: 'Reading drawers', unit: 'reads', done: 0, of: 0, state: 'waiting' },
]

/**
 * Read what the session window shows that is not recorded yet, without touching the window on screen: every tab whose
 * reads are known is read by fetch, many reads at once, with the whole-session reads in the same pool; the tabs whose
 * reads depend on what they render are rendered in turn in the window's off-screen reader; then what each step,
 * failure and prompt opens. An answer already recorded is not read again. Every phase counts its reads; a read that
 * times out is given up (the copy says "not saved"). When *signal* is aborted the reads stop at once, and what was
 * read is returned.
 */
export async function walk(at: ExportTarget, recorder: Recorder, signal: AbortSignal, started: number,
  base: (url: string, stop: AbortSignal) => Promise<Response> = (url, stop) => recorder.fetch(url, { signal: stop }),
  file = '') {
  const stages = newStages()
  const [tabsStage, offscreenStage, drawersStage] = stages
  let stage = tabsStage
  let label = ''
  let reused = 0
  let bundled: Bundled | undefined
  const stageOf = new Map<string, Stage>()
  const pool = createPool(READERS, signal, base, {
    known: url => {
      const saved = recorder.answer(url)
      // An answer the server's bundle gave is not one the window had read.
      if (saved && !bundled?.keys.has(answerKey(url))) reused++
      return saved?.body
    },
    onAsk: url => { stageOf.set(url, stage); stage.of++ },
    onEnd: url => { (stageOf.get(url) ?? stage).done++ },
  })
  const report = () => setJob({ phase: 'reading', file, stages: stages.map(item => ({ ...item })), label,
    size: recorder.size(), failed: recorder.failed().length + pool.missed().length + (bundled?.missed ?? 0), reused, started })
  const begin = (next: Stage, words: string) => { stage = next; next.state = 'running'; label = words; report() }
  const end = (item: Stage) => { item.state = signal.aborted ? 'stopped' : 'done'; report() }
  const timer = setInterval(report, 500)
  const complete = new Map<string, boolean>()
  try {
    const prefetched = at.tabs.filter(tab => PREFETCHED.has(tab.id))
    const opened = at.tabs.filter(tab => !PREFETCHED.has(tab.id))
    const source = { ctx: at.ctx, entry: at.session }
    // The server reads the session itself and streams its answers; the tabs are not walked. An older server has no
    // bundle: the tabs are read here, many reads at once.
    tabsStage.label = 'Reading the session on the server'
    tabsStage.unit = 'answers'
    begin(tabsStage, `${prefetched.map(tab => tab.label).join(', ') || 'The session'}, read by the server, ${READERS} reads at a time`)
    bundled = await readBundle(bundlePath(at), recorder, signal, (planned, done) => {
      tabsStage.of = planned
      tabsStage.done = done
    }, base)
    if (bundled) {
      const read = bundled
      for (const tab of prefetched) complete.set(tab.id, read.ended && read.tabs[tab.id] !== false && !signal.aborted)
      // What the bundle does not hold (the node names, the board fields), and what it left out, is read here.
      await pool.all(wholeReads(at))
    } else {
      Object.assign(tabsStage, { label: 'Reading tabs', unit: 'reads', done: 0, of: 0 })
      begin(tabsStage, prefetched.length ? `${prefetched.map(tab => tab.label).join(', ')} and the whole session, ${READERS} reads at a time`
        : 'The whole session')
      await Promise.all([
        pool.all(wholeReads(at)),
        ...prefetched.map(tab => {
          // A tab is complete when each of its reads answered.
          let answered = true
          const read: Read = (url, again) => pool.read(url, again).then(value => { if (value === undefined) answered = false; return value })
          return readTab(source, tab.id, read).then(() => { complete.set(tab.id, answered && !signal.aborted) })
        }),
      ])
    }
    end(tabsStage)

    offscreenStage.of = opened.length
    for (const tab of opened) {
      if (signal.aborted) break
      begin(offscreenStage, tab.label)
      recorder.touch()
      readOffscreen(tab.id)
      try {
        complete.set(tab.id, await settled(recorder, signal, { stall: OFFSCREEN_STALL, limit: OFFSCREEN_LIMIT }))
      } finally {
        readOffscreen(undefined)
      }
      offscreenStage.done++
    }
    end(offscreenStage)

    if (!signal.aborted) {
      begin(drawersStage, 'What each step, failure and prompt opens')
      const detail = { ctx: at.ctx, entry: at.session, session: at.sessionId }
      const asked = new Set<string>()
      for (let round = 0; round < DETAIL_ROUNDS && !signal.aborted; round++) {
        // The server's bundle read the drawers too: what it gave is saved and what it tried is not read again.
        const fresh = drawersLeft(detailReads(detail, recorder.answers), key => !!recorder.answers[key], bundled)
          .filter(url => !asked.has(url))
        if (!fresh.length) break
        fresh.forEach(url => asked.add(url))
        await pool.all(fresh)
      }
      end(drawersStage)
    }
    const tabs: OfflineMeta['tabs'] = at.tabs.map(tab => ({ ...tab, complete: complete.get(tab.id) ?? false }))
    // The investigation screen is a screen of its own: opening it would move the page the reader looks at. The
    // Investigation tab (read above) holds the session's report.
    return { tabs, investigation: false, missed: pool.missed().length + (bundled?.missed ?? 0), stages, bundled: !!bundled } satisfies Walked
  } finally {
    clearInterval(timer)
    readOffscreen(undefined)
  }
}

/**
 * Save the open session window as one HTML file. The file is named, and where the browser can its place chosen, first
 * (in the Save button's gesture); then what the window has not recorded yet is read, without touching the window on
 * screen; then the file is written.
 */
export async function saveCopy() {
  const at = target
  const asked = job()
  if (!at || reads || asked?.phase !== 'confirm') return
  const name = asked.file
  const handle = await chooseFile(name)
  if (handle === null) return
  const file = handle?.name ?? name
  reads = new AbortController()
  stoppedByReader = false
  const { signal } = reads
  const started = Date.now()
  const release = capturedAnswers() ? undefined : captureAnswers()
  const recorder = capturedAnswers()!
  let overTime = false
  const budget = setTimeout(() => { overTime = true; reads?.abort() }, TIME_BUDGET)
  setJob({ phase: 'reading', file, stages: newStages(), label: '', size: recorder.size(), failed: 0, reused: 0, started })
  let walked: Walked
  try {
    walked = await walk(at, recorder, signal, started, undefined, file)
  } catch (error) {
    setJob({ phase: 'failed', message: error instanceof Error ? error.message : String(error) })
    release?.()
    return
  } finally {
    clearTimeout(budget)
    reads = undefined
  }
  if (stoppedByReader) {
    // Stopped by the reader: the dialog offers to save what was read.
    held = { at, recorder, walked, started, handle, file }
    if (job()) setJob({ phase: 'stopped', file, size: recorder.size(), failed: recorder.failed().length + walked.missed, started })
    return
  }
  await write(at, recorder, walked, started, handle, file,
    overTime ? `The save reached its ${TIME_BUDGET / 60000} minutes and wrote what it had read` : undefined)
  release?.()
}

/** Save what a stopped save read. */
export async function saveWhatWasRead() {
  const kept = held
  held = undefined
  if (!kept) return
  await write(kept.at, kept.recorder, kept.walked, kept.started, kept.handle, kept.file, 'Stopped: the copy holds what was read until then')
}

async function write(at: ExportTarget, recorder: Recorder, walked: Walked, started: number, handle: FileHandle | undefined,
  name: string, partial: string | undefined) {
  try {
    setJob({ phase: 'writing', file: name, size: recorder.size(), started })
    const answer = await fetch('/offline.html')
    if (!answer.ok) throw new Error(`The server did not give the offline page (HTTP ${answer.status}).`)
    const template = await answer.text()
    const saved = Date.now()
    const failed = recorder.failed().length + walked.missed
    const meta: OfflineMeta = {
      format: 1, session: at.session, title: at.title, node: at.node, scope: at.scope, savedAt: saved / 1000,
      startedAt: at.startedAt, version: /<meta name="aictl-version" content="([^"]*)">/.exec(template)?.[1] ?? '',
      search: location.search, defaultScope: defaultNodeScope(), tabs: walked.tabs, investigation: walked.investigation, failed,
    }
    const page = offlinePage(template, meta, await packAnswers(recorder.answers))
    const blob = new Blob([page], { type: 'text/html' })
    const { file, where } = await writeCopy(name, blob, handle)
    setJob({ phase: 'done', file, size: blob.size, seconds: (Date.now() - started) / 1000, failed, where, partial,
      incomplete: walked.tabs.filter(tab => !tab.complete).map(tab => tab.label) })
  } catch (error) {
    setJob({ phase: 'failed', message: error instanceof Error ? error.message : String(error) })
  }
}

/** Test seams: the state a save keeps between calls. */
export const testing = { reset() { target = undefined; reads = undefined; held = undefined; stoppedByReader = false; setJob(undefined) } }
