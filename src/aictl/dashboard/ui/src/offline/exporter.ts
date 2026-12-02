import { createSignal } from 'solid-js'
import { fileStamp } from '../design/format'
import { withProjects } from '../data/filters'
import { defaultNodeScope } from '../data/urlState'
import { parseDrawerSessionIdentity, v2SessionReads, v2Url } from '../data/v2'
import { skillPath } from '../drawer/OtherDetail'
import { path } from '../drawer/shared'
import { shortSessionId } from '../panels/insights/sessionName'
import type { PanelContext } from '../panels/types'
import { offlinePage, packAnswers, type Answers } from './bundle'
import { captureAnswers, capturedAnswers } from './capture'
import { chosenLayers, CONTENT_READS, defaultLayers, estimate, tabIncluded, type LayerId, type SessionCounts } from './layers'
import type { OfflineMeta } from './mode'
import { RECORD_BUDGET, type Recorder } from './recorder'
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
  /** The counts the window already shows: each layer's size is estimated from them before the save. */
  counts?: SessionCounts
  /** The layers to save (layers.ts); Flow always. Unset: the dialog's defaults. */
  layers?: readonly string[]
}

/** The phase of the reads: how many of its reads have ended of those planned so far, and when it began and how long it
 * took (ms): the server's bundle, or, from an older server, the tabs read here. */
export interface Stage { id: 'tabs'; label: string; unit: string; done: number; of: number;
  state: 'waiting' | 'running' | 'done' | 'stopped'; began?: number; ms?: number }

/** How long one phase of a save took: the server's bundle (or the tabs), the page's own reads, writing. */
export interface PhaseTime { phase: string; seconds: number }

/** What the reads gave: each tab and whether it was read to its end, and the reads given up. */
export interface Walked { tabs: OfflineMeta['tabs']; investigation: boolean; missed: number; stages: Stage[];
  /** The session was read by the server (its bundle), not by walking the tabs. */
  bundled?: boolean
  /** The keys of the reads given up (timed out, failed on the network, or left out by the bundle), and how many more
   * the bundle left out without naming them. */
  failures?: string[]; unnamed?: number
  /** The keys of the answers that belong in the copy: the bundle's and the page's own reads of the session. Whatever
   * else the window recorded (the board, other sessions) is left out. */
  keys?: string[]
  /** The layers saved. */
  layers?: string[]
  /** Contents the bundle left out past its cap, and whether the bundle went silent and was cut off. */
  leftOut?: number; idle?: boolean }

export type ExportJob =
  | { phase: 'confirm'; file: string; picker: boolean; layers: LayerId[]; counts: SessionCounts; estimate: number
      /** The estimate nears what the page keeps of its answers (RECORD_BUDGET): the save may take much memory. */
      large: boolean }
  | { phase: 'reading'; file: string; stages: Stage[]; label: string; size: number; failed: number; reused: number; started: number }
  | { phase: 'writing'; file: string; size: number; started: number }
  | { phase: 'done'; file: string; size: number; seconds: number; failed: number; incomplete: string[]; where: string; partial: string | undefined
      /** Each read that failed or timed out, by its key (path and query). */
      failures: string[]
      phases: PhaseTime[]
      /** The size estimated before the save (bytes), beside the size written. */
      estimate: number
      /** Memory diffs and rewind-point files left out past the cap (CONTENT_READS). */
      leftOut: number
      /** Answers the page dropped past its budget while it read (none while a save holds them). */
      dropped: number }
  | { phase: 'failed'; message: string }

const INVESTIGATION_ROUTE = '/api/board/investigation'
/** The session's whole-session reads (the server's offline_details): every model call's thinking and every step's
 * source evidence, from which the copy answers each step's own read (derive.ts). */
const OFFLINE_PARTS = ['thinking', 'evidence'] as const
/** The skill evidence Flow's skill filters read (category=skills): all of it in one read (the flow route's maximum). */
const SKILLS_LIMIT = 10000
/** Reads in flight at once (the tabs' and the whole session's reads share one pool). */
export const READERS = 6
/** How long a save reads at most (ms): then it writes what it has read, and says what is missing. */
export const TIME_BUDGET = 20 * 60000
/** How long the bundle may send nothing (ms) before the save takes it as cut off and writes what came. */
export const IDLE_TIMEOUT = 90000
/** The share of RECORD_BUDGET past which the dialog warns that the copy is large. */
const LARGE = 0.8
/** The node list the page reads when it starts (src/shell/Shell.tsx readNodes): the bundle reads it too. */
export const NODES_ROUTE = '/api/board/nodes?view=nodes&scope=fleet'
/** The board fields the window's header and drawers read beside the session (the tool's label, the board's range):
 * the board sections that hold them are read by the page, as the server does not know the board's sections. */
export const BOARD_FIELDS = ['tool_labels', 'range'] as const

const [job, setJob] = createSignal<ExportJob>()
export const exportJob = job
let target: ExportTarget | undefined
let reads: AbortController | undefined
/** The file picker is open: a second click of Save waits for it, and does not start a second save. */
let choosing = false
let stoppedByReader = false
/** The reader discarded the save: what was read is not written. */
let discarded = false

/** The file a copy is written to, where the browser can ask for its place (File System Access). */
export interface FileHandle { name: string; createWritable(): Promise<{ write(data: Blob): Promise<void>; close(): Promise<void> }> }
type Picker = (options: { suggestedName: string; types: { description: string; accept: Record<string, string[]> }[] }) => Promise<FileHandle>
const picker = () => (globalThis as { showSaveFilePicker?: Picker }).showSaveFilePicker

/** The layers chosen, the copy's estimated size, and whether it nears what the page keeps while it saves. */
const sized = (layers: LayerId[], counts: SessionCounts) => {
  const bytes = estimate(layers, counts)
  return { layers, estimate: bytes, large: bytes >= LARGE * RECORD_BUDGET }
}

/** Ask before saving: the copy holds what the session window shows. The file is named now. */
export function askToSave(next: ExportTarget) {
  if (reads || choosing) return
  target = next
  const counts = next.counts ?? {}
  setJob({ phase: 'confirm', file: copyName(next.session, Date.now(), next.tool), picker: !!picker(), counts,
    ...sized(chosenLayers(next.layers ?? defaultLayers()), counts) })
}

/** Check or uncheck a layer in the dialog; the estimate follows. Flow stays. */
export function chooseLayer(id: LayerId, on: boolean) {
  const asked = job()
  if (asked?.phase !== 'confirm') return
  setJob({ ...asked, ...sized(chosenLayers(on ? [...asked.layers, id] : asked.layers.filter(layer => layer !== id)), asked.counts) })
}

/** Stop the reads at once and write what was read (one click: the copy says it was stopped). */
export function cancelSave() {
  if (!reads) return
  stoppedByReader = true
  reads.abort()
}

/** Stop the reads at once and write nothing. */
export function discardSave() {
  if (!reads) { setJob(undefined); return }
  discarded = true
  reads.abort()
}

/** Close the dialog (its close button, Escape, or the session window closing). While the save reads, closing stops it
 * and writes what was read, as Stop does: nothing read is lost silently. Otherwise the dialog closes. */
export function dismissSave() {
  if (reads) cancelSave()
  else if (!choosing) {
    const now = job()
    // A copy being written finishes, and the dialog then says where it went.
    if (now?.phase !== 'writing') setJob(undefined)
  }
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

/** The reads of the whole session beside the tabs (from an older server without a bundle): the bulk parts of the layers
 * chosen and the skill evidence. Nothing of the board. */
export function wholeReads(at: Pick<ExportTarget, 'ctx' | 'session' | 'layers'>) {
  const { ctx } = at
  const layers = chosenLayers(at.layers ?? defaultLayers())
  const scoped = (route: string, values: Parameters<typeof path>[2]) => withProjects(path(ctx, route, values), ctx.filters())
  return [
    ...OFFLINE_PARTS.filter(part => layers.includes(part)).map(part => scoped('/api/board/agent/offline', { id: at.session, part })),
    scoped('/api/board/agent/flow', { id: at.session, category: 'skills', limit: SKILLS_LIMIT }),
  ]
}

/** What the server's bundle gave: whether each tab it read was read to its end, the reads it left out, the keys of
 * the answers it gave, whether it reached its end, *tried* the keys of the reads it left out, *leftOut* the contents
 * it left out past its cap, and *idle* whether it stopped sending for IDLE_TIMEOUT. */
export interface Bundled { tabs: Record<string, boolean>; missed: number; keys: Set<string>; ended: boolean; tried: Set<string>
  leftOut: number; idle: boolean }

const noBundle = (): Bundled => ({ tabs: {}, missed: 0, keys: new Set(), ended: false, tried: new Set(), leftOut: 0, idle: false })

/** The bundle of the session's answers (the server's offline_bundle.py): the session, the layers chosen (Flow always),
 * and the page's scope, drawer range and project filter, so each answer comes under the request the window sends. */
export function bundlePath(at: Pick<ExportTarget, 'ctx' | 'session' | 'sessionId' | 'layers'>) {
  const { ctx } = at
  // The drawer's range (what errorPath and skillPath add), as one query.
  const range = new URL(skillPath(ctx, 'x'), 'http://offline.invalid').searchParams
  for (const key of ['name', 'scope', 'node_id']) range.delete(key)
  const filters = withProjects('/api/board/agent', ctx.filters()).split('?')[1] ?? ''
  return path(ctx, BUNDLE_ROUTE, { id: at.session, session_id: at.sessionId,
    layers: chosenLayers(at.layers ?? defaultLayers()).join(','), range: range.toString(), filters })
}

/** The bundle route could not give the session: its status and what it said. */
export class BundleError extends Error {}

/**
 * Read the server's bundle of the session's answers, one line at a time as the server reads them (gzip NDJSON: a
 * header line, one line per answer, an end line), into *recorder*. *progress* gets the answers planned and done so
 * far. Returns undefined only when the server has no bundle route (a 404: an older server): the page then reads the
 * session itself. Any other answer that is not a bundle throws a BundleError that names its status. Stopped, cut off,
 * or silent for *idle* ms, what came is kept.
 */
export async function readBundle(url: string, recorder: Recorder, signal: AbortSignal,
  progress: (planned: number, done: number) => void,
  base: (url: string, stop: AbortSignal) => Promise<Response> = (to, stop) => fetch(to, { signal: stop }),
  idle = IDLE_TIMEOUT): Promise<Bundled | undefined> {
  let answer: Response
  try {
    answer = await base(url, signal)
  } catch (error) {
    if (signal.aborted) return noBundle()
    throw new BundleError(`The server could not be reached for the session's bundle: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (answer.status === 404) return undefined
  if (!answer.ok || !answer.body) {
    const said = await answer.text().catch(() => '')
    let reason = said
    try { reason = JSON.parse(said)?.error ?? said } catch { /* not JSON */ }
    throw new BundleError(`The server could not read the session (HTTP ${answer.status})${reason ? `: ${String(reason).slice(0, 200)}` : ''}`)
  }
  const got = noBundle()
  let first = true
  /** Take one line; false when the answer is not a bundle. */
  const take = (text: string) => {
    if (!text.trim()) return true
    let item: { bundle?: number; url?: string; status?: number; body?: string; planned?: number; done?: number;
      end?: boolean; tabs?: Record<string, boolean>; missed?: number | string; left_out?: number }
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
      got.leftOut = typeof item.left_out === 'number' ? item.left_out : 0
      got.ended = true
    } else if (typeof item.missed === 'string') {
      got.tried.add(answerKey(item.missed))
    }
    progress(item.planned ?? 0, item.done ?? 0)
    return true
  }
  const notBundle = () => new BundleError(`The server's answer to the bundle was not a bundle (HTTP ${answer.status}).`)
  const bytes = answer.body.getReader()
  const decoder = new TextDecoder()
  let rest = ''
  let silence: ReturnType<typeof setTimeout> | undefined
  const IDLE = Symbol('idle')
  try {
    for (;;) {
      const next = await Promise.race([bytes.read(),
        new Promise<typeof IDLE>(done => { silence = setTimeout(() => done(IDLE), idle) })])
      clearTimeout(silence)
      if (next === IDLE) {
        got.idle = true
        void bytes.cancel().catch(() => {})
        break
      }
      const { done, value } = next
      // Only the new piece is searched for line breaks: a long line is not split again with every piece.
      const piece = decoder.decode(value, { stream: !done })
      let from = 0
      for (let at = piece.indexOf('\n'); at >= 0; at = piece.indexOf('\n', from)) {
        const line = rest + piece.slice(from, at)
        rest = ''
        from = at + 1
        if (!take(line)) { void bytes.cancel().catch(() => {}); throw notBundle() }
      }
      rest += piece.slice(from)
      if (done) break
    }
    if (!got.idle && !take(rest)) throw notBundle()
  } catch (error) {
    if (error instanceof BundleError) throw error
    // Stopped, or the connection was cut: the answers that came are kept, the tabs are not read to their end.
  } finally {
    clearTimeout(silence)
  }
  if (first) throw notBundle()
  return got
}

const newStages = (): Stage[] => [
  { id: 'tabs', label: 'Reading the session on the server', unit: 'answers', done: 0, of: 0, state: 'waiting' }]

/** Follow exactly the trace pages that the drawer's Load more button would read. */
async function readTrace(first: string, read: Read) {
  const url = new URL(first, 'http://offline.invalid')
  const limit = 120
  url.searchParams.set('include_text', 'true')
  url.searchParams.set('limit', String(limit))
  const seen = new Set<string>()
  for (;;) {
    const page = await read(url.pathname + url.search) as { rows?: { cursor?: string }[] } | undefined
    if (!Array.isArray(page?.rows)) return false
    if (page.rows.length < limit) return true
    const cursor = page.rows.at(-1)?.cursor
    if (!cursor || seen.has(cursor)) return false
    seen.add(cursor)
    url.searchParams.set('after', cursor)
  }
}

/**
 * Read what the session window shows, without touching the window on screen. The server reads the session in a set of
 * bulk reads that does not grow with the session (offline_bundle.py), with what the window reads when it opens (its
 * header, tab counts, the node list), and streams the answers; the page then reads only the board sections that hold
 * the board fields the window shows (BOARD_FIELDS), which the server cannot name. Nothing is rendered and nothing is
 * waited for: a tab of a layer not chosen shows "not included in this copy", and each drawer is made in the copy from
 * the session's saved lists (derive.ts). An older server has no bundle (404): the tabs whose reads are known are read
 * here. A read that takes over READ_TIMEOUT is given up; when *signal* is aborted the reads stop at once and what was
 * read is returned.
 */
export async function walk(at: ExportTarget, recorder: Recorder, signal: AbortSignal, started: number,
  base: (url: string, stop: AbortSignal) => Promise<Response> = (url, stop) => recorder.fetch(url, { signal: stop }),
  file = '') {
  const stages = newStages()
  const [tabsStage] = stages
  let stage = tabsStage
  let label = ''
  let reused = 0
  let bundled: Bundled | undefined
  const stageOf = new Map<string, Stage>()
  const pooled = new Set<string>()
  const pool = createPool(READERS, signal, base, {
    known: url => {
      const saved = recorder.answer(url)
      // An answer the server's bundle gave is not one the window had read.
      if (saved && !bundled?.keys.has(answerKey(url))) reused++
      return saved?.body
    },
    onAsk: url => { stageOf.set(url, stage); stage.of++; pooled.add(answerKey(url)) },
    onEnd: url => { (stageOf.get(url) ?? stage).done++ },
  })
  const report = () => setJob({ phase: 'reading', file, stages: stages.map(item => ({ ...item })), label,
    size: recorder.size(), failed: recorder.failed().length + pool.missed().length + (bundled?.missed ?? 0), reused, started })
  const begin = (next: Stage, words: string) => {
    stage = next; next.state = 'running'; next.began ??= Date.now(); label = words; report()
  }
  const end = (item: Stage) => {
    item.state = signal.aborted ? 'stopped' : 'done'
    if (item.began !== undefined) item.ms = Date.now() - item.began
    report()
  }
  const timer = setInterval(report, 500)
  const complete = new Map<string, boolean>()
  const layers = chosenLayers(at.layers ?? defaultLayers())
  try {
    begin(tabsStage, `${at.tabs.map(tab => tab.label).join(', ') || 'The session'}, read by the server, ${READERS} reads at a time`)
    bundled = await readBundle(bundlePath(at), recorder, signal, (planned, done) => {
      tabsStage.of = planned
      tabsStage.done = done
    }, base)
    if (bundled) {
      const read = bundled
      // A tab is complete when the server read it to its end; a tab of a layer not chosen is not in the copy.
      for (const tab of at.tabs) complete.set(tab.id, read.ended && read.tabs[tab.id] === true && !signal.aborted)
      // The board fields the window shows beside the session: their sections, read here.
      if (!signal.aborted) await pool.all(at.ctx.boardSections?.(BOARD_FIELDS) ?? [])
    } else {
      const prefetched = at.tabs.filter(tab => PREFETCHED.has(tab.id) && tabIncluded(tab.id, layers))
      const source = { ctx: at.ctx, entry: at.session }
      Object.assign(tabsStage, { label: 'Reading tabs', unit: 'reads', done: 0, of: 0 })
      begin(tabsStage, prefetched.length ? `${prefetched.map(tab => tab.label).join(', ')} and the whole session, ${READERS} reads at a time`
        : 'The whole session')
      await Promise.all([
        pool.all([NODES_ROUTE, ...at.ctx.boardSections?.(BOARD_FIELDS) ?? [], ...wholeReads(at)]),
        ...prefetched.map(tab => {
          // A tab is complete when each of its reads answered.
          let answered = true
          const read: Read = (url, again) => pool.read(url, again).then(value => { if (value === undefined) answered = false; return value })
          return readTab(source, tab.id, read).then(() => { complete.set(tab.id, answered && !signal.aborted) })
        }),
      ])
    }
    // Both generations of the server bundle leave v2 to the client. A drawer without the
    // Thinking tab still gets Flow's bulk thinking read, but needs no v2 trace.
    const identity = parseDrawerSessionIdentity(at.sessionId || at.session)
    const node = identity.nodeId ?? parseDrawerSessionIdentity(at.session).nodeId ?? at.node ?? undefined
    const parts = v2SessionReads(identity.sessionId, node)
    await Promise.all(['v2', 'thinking'].map(async tab => {
      if (!tabIncluded(tab, layers) || !at.tabs.some(t => t.id === tab) || signal.aborted) {
        complete.set(tab, false)
        return
      }
      if (tab === 'thinking') {
        complete.set(tab, await readTrace(parts.find(p => p.part === 'thinking')!.url, pool.read) && !signal.aborted)
      } else {
        const urls = [...parts.filter(p => p.part !== 'thinking').map(p => p.url),
          v2Url('/api/v2/graph/lineage', { session_id: identity.sessionId, node })]
        const replies = await Promise.all(urls.map(url => pool.read(url)))
        complete.set(tab, replies.every(reply => Array.isArray((reply as { rows?: unknown } | undefined)?.rows)) && !signal.aborted)
      }
    }))
    end(tabsStage)
    const tabs: OfflineMeta['tabs'] = at.tabs.map(tab => ({ ...tab, complete: complete.get(tab.id) ?? false }))
    const failures = [...new Set([...pool.missed().map(answerKey), ...bundled?.tried ?? []])]
    const unnamed = Math.max(0, (bundled?.missed ?? 0) - (bundled?.tried.size ?? 0))
    return { tabs, investigation: false, missed: pool.missed().length + (bundled?.missed ?? 0), stages, bundled: !!bundled,
      failures, unnamed, keys: [...new Set([...bundled?.keys ?? [], ...pooled])], layers,
      leftOut: bundled?.leftOut ?? 0, idle: bundled?.idle ?? false } satisfies Walked
  } finally {
    clearInterval(timer)
  }
}

/**
 * Save the open session window as one HTML file. The file is named, and where the browser can its place chosen, first
 * (in the Save button's gesture); then what the window has not recorded yet is read, without touching the window on
 * screen; then the file is written. Stopped (Stop, closing the dialog or the window), it writes what was read;
 * discarded, it writes nothing. The recorder keeps every answer while the save reads, and is released on every end.
 */
export async function saveCopy() {
  const at = target
  const asked = job()
  if (!at || reads || choosing || asked?.phase !== 'confirm') return
  const name = asked.file
  choosing = true
  let handle: FileHandle | null | undefined = undefined
  try {
    handle = await chooseFile(name)
  } finally {
    choosing = false
  }
  if (handle === null || job() !== asked) return
  const file = handle?.name ?? name
  reads = new AbortController()
  stoppedByReader = false
  discarded = false
  const { signal } = reads
  const started = Date.now()
  const release = capturedAnswers() ? undefined : captureAnswers()
  const recorder = capturedAnswers()!
  recorder.hold(true)
  let overTime = false
  const budget = setTimeout(() => { overTime = true; reads?.abort() }, TIME_BUDGET)
  try {
    setJob({ phase: 'reading', file, stages: newStages(), label: '', size: recorder.size(), failed: 0, reused: 0, started })
    let walked: Walked
    try {
      walked = await walk({ ...at, layers: asked.layers }, recorder, signal, started, undefined, file)
    } finally {
      clearTimeout(budget)
      reads = undefined
    }
    if (discarded) {
      setJob(undefined)
      return
    }
    const partial = stoppedByReader ? 'Stopped: the copy holds what was read until then'
      : overTime ? `The save reached its ${TIME_BUDGET / 60000} minutes and wrote what it had read`
        : walked.idle ? `The server sent nothing for ${IDLE_TIMEOUT / 1000} s: the copy holds what came until then` : undefined
    await write(at, recorder, walked, started, handle, file, partial, asked.estimate)
  } catch (error) {
    setJob({ phase: 'failed', message: error instanceof Error ? error.message : String(error) })
  } finally {
    recorder.hold(false)
    release?.()
  }
}

async function write(at: ExportTarget, recorder: Recorder, walked: Walked, started: number, handle: FileHandle | undefined,
  name: string, partial: string | undefined, estimated: number) {
  const writing = Date.now()
  setJob({ phase: 'writing', file: name, size: recorder.size(), started })
  const answer = await fetch('/offline.html')
  if (!answer.ok) throw new Error(`The server did not give the offline page (HTTP ${answer.status}).`)
  const template = await answer.text()
  const saved = Date.now()
  // A read given up that an answer came for since (the window on screen read it) is not missing.
  const failures = [...new Set([...recorder.failed(), ...walked.failures ?? []])].filter(key => !recorder.given(key))
  const failed = walked.failures ? failures.length + (walked.unnamed ?? 0) : recorder.failed().length + walked.missed
  const meta: OfflineMeta = {
    format: 1, session: at.session, title: at.title, node: at.node, scope: at.scope, savedAt: saved / 1000,
    startedAt: at.startedAt, version: /<meta name="aictl-version" content="([^"]*)">/.exec(template)?.[1] ?? '',
    search: location.search, defaultScope: defaultNodeScope(), tabs: walked.tabs, investigation: walked.investigation, failed,
    layers: walked.layers, leftOut: walked.leftOut || undefined,
  }
  const page = offlinePage(template, meta, await packAnswers(sessionAnswers(recorder.answers, walked.keys)))
  const blob = new Blob([page], { type: 'text/html' })
  const { file, where } = await writeCopy(name, blob, handle)
  setJob({ phase: 'done', file, size: blob.size, seconds: (Date.now() - started) / 1000, failed, where, partial,
    incomplete: walked.tabs.filter(tab => !tab.complete && tabIncluded(tab.id, walked.layers)).map(tab => tab.label), failures,
    phases: [...phaseTimes(walked), { phase: 'writing', seconds: (Date.now() - writing) / 1000 }],
    estimate: estimated, leftOut: walked.leftOut ?? 0, dropped: recorder.dropped().length })
}

/** What the done state says of the contents left out past the cap. */
export const leftOutLine = (count: number) =>
  `${count} memory ${count === 1 ? 'diff or rewind-point file was' : 'diffs and rewind-point files were'} left out: a copy reads at most ${CONTENT_READS}.`

/** The answers of *keys* only: a copy holds one session, not the board or another session the window recorded. */
export function sessionAnswers(answers: Answers, keys: readonly string[] | undefined): Answers {
  if (!keys) return answers
  const kept: Answers = {}
  for (const key of keys) if (answers[key]) kept[key] = answers[key]
  return kept
}

const PHASE_NAMES: Record<Stage['id'], string> = { tabs: 'tabs' }

/** How long each phase of the reads took: the bundle (or the tabs). */
export const phaseTimes = (walked: Pick<Walked, 'stages' | 'bundled'>): PhaseTime[] => walked.stages
  .filter(stage => stage.ms !== undefined)
  .map(stage => ({ phase: stage.id === 'tabs' && walked.bundled ? 'bundle' : PHASE_NAMES[stage.id], seconds: stage.ms! / 1000 }))

/** Test seams: the state a save keeps between calls. */
export const testing = { reset() { target = undefined; reads = undefined; choosing = false; stoppedByReader = false; discarded = false; setJob(undefined) } }
