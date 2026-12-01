// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { flush } from 'solid-js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { identity } from '../../src/drawer/DrawerView'

// jsdom's Blob has no stream(): the answers are packed as they are, the page is written around them.
vi.mock('../../src/offline/bundle', async original => ({ ...await original<typeof import('../../src/offline/bundle')>(), packAnswers: async () => '' }))
import { captureAnswers, capturedAnswers } from '../../src/offline/capture'
import { askToSave, BundleError, cancelSave, chooseFile, chooseLayer, copyName, discardSave, dismissSave, exportJob, readBundle, saveCopy,
  sessionAnswers, testing, walk, writeCopy, type ExportTarget, type FileHandle } from '../../src/offline/exporter'
import { estimate, PAGE_BYTES } from '../../src/offline/layers'
import { createRecorder } from '../../src/offline/recorder'
import { NOT_SAVED, offlineFetch } from '../../src/offline/shim'
import { createPool } from '../../src/offline/tabReads'
import { answerKey } from '../../src/offline/urlKey'
import { stageLine } from '../../src/offline/SaveOffline'
import { harness } from './drawer_harness'
import { installDom, layoutHeaders } from './dom'

const tick = (ms = 2) => new Promise(done => setTimeout(done, ms))
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

/** A server without the bundle route (an older server: 404) that answers every other route with {}, except the routes
 * *hang* names, which never answer until stopped. */
function server(hang: (url: string) => boolean = () => false) {
  const asked: string[] = []
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    asked.push(url)
    if (url.startsWith('/api/board/agent/bundle')) return json({ error: 'No such route' }, 404)
    if (hang(url)) {
      return new Promise<Response>((_, fail) => {
        init?.signal?.addEventListener('abort', () => fail(new DOMException('stopped', 'AbortError')))
      })
    }
    await tick()
    return json({})
  }) as typeof fetch
  return { fetch: fetcher, asked }
}

function target(tabs = [['tools', 'Tool calls']], layers: string[] = ['thinking', 'evidence', 'tools']): ExportTarget {
  const { shell } = harness({})
  return { session: 'sess-1', sessionId: 'sess-1', title: 'A session', node: null, scope: 'local', startedAt: 0, tool: 'claude-code',
    tabs: tabs.map(([id, label]) => ({ id, label })), tab: tabs[0][0], ctx: shell.ctx, layers,
    counts: { tools: 13000, turns: 160, errors: 635, changes: 40, prompts: 160, replies: 2000 } }
}

let live: typeof fetch
beforeEach(() => { installDom(); layoutHeaders(); live = globalThis.fetch; testing.reset() })
afterEach(() => { globalThis.fetch = live; delete (globalThis as { showSaveFilePicker?: unknown }).showSaveFilePicker })

describe('OFFLINE SAVE · the window on screen is not touched', () => {
  it('records from the moment the session window opens, and a save does not change the drawer\'s identity', async () => {
    const host = server()
    globalThis.fetch = host.fetch
    const before = identity({ type: 'agent', id: 'sess-1', tab: 'flow' }, 'local', null)
    const release = captureAnswers()
    await fetch('/api/board/agent?id=sess-1&part=tools')
    expect(capturedAnswers()?.answers[answerKey('/api/board/agent?id=sess-1&part=tools')]).toBeDefined()
    askToSave(target())
    // A save no longer moves an epoch the drawer is keyed on: the window on screen is the same window.
    expect(identity({ type: 'agent', id: 'sess-1', tab: 'flow' }, 'local', null)).toBe(before)
    release()
    expect(globalThis.fetch).toBe(host.fetch)
  })

  it('reuses the answers the window already read: no second read of a URL already read', async () => {
    const host = server()
    const recorder = createRecorder(host.fetch)
    // The window read the Tool calls tab before the save.
    await recorder.fetch('/api/board/agent?id=sess-1&part=tools')
    host.asked.length = 0
    const controller = new AbortController()
    await walk(target(), recorder, controller.signal, Date.now())
    expect(host.asked).not.toContain('/api/board/agent?id=sess-1&part=tools')
    expect((exportJob() as { reused?: number }).reused).toBeGreaterThanOrEqual(1)
  })

  it('reads no tab of a layer not chosen, renders nothing, and marks it not complete', async () => {
    const host = server()
    const recorder = createRecorder(host.fetch)
    const walked = await walk(target([['tools', 'Tool calls'], ['events', 'Events']], []), recorder, new AbortController().signal, Date.now())
    expect(host.asked.some(url => url.includes('part=tools'))).toBe(false)
    expect(walked.tabs.map(tab => tab.complete)).toEqual([false, false])
    expect(walked.layers).toEqual(['flow'])
    expect(document.querySelector('[data-offline-reader]')).toBeNull()
  })
})

describe('OFFLINE SAVE · progress', () => {
  it('reports each phase with its real counts', async () => {
    const recorder = createRecorder(server().fetch)
    const walked = await walk(target(), recorder, new AbortController().signal, Date.now())
    const job = exportJob()
    expect(job?.phase).toBe('reading')
    const stages = (job as Extract<NonNullable<typeof job>, { phase: 'reading' }>).stages
    expect(stages.map(stage => stage.id)).toEqual(['tabs'])
    const tabs = stages[0]
    expect(tabs.of).toBeGreaterThan(0)
    expect(tabs.done).toBe(tabs.of)
    expect(tabs.state).toBe('done')
    expect(walked.stages[0].ms).toBeGreaterThanOrEqual(0)
    expect(stageLine({ id: 'tabs', label: 'Reading tabs', unit: 'reads', done: 120, of: 358, state: 'running' })).toBe('Reading tabs 120 of 358')
  })
})

describe('OFFLINE SAVE · a read that does not answer', () => {
  it('gives up a read past its timeout, and the pool goes on', async () => {
    const host = server(url => url.includes('slow'))
    const pool = createPool(2, new AbortController().signal, (url, stop) => host.fetch(url, { signal: stop }), { timeout: 20 })
    const [slow, fast] = await Promise.all([pool.read('/api/slow'), pool.read('/api/fast')])
    expect(slow).toBeUndefined()
    expect(fast).toEqual({})
    expect(pool.missed()).toEqual(['/api/slow'])
  })

  it('marks a read that failed "not saved" in the copy, and the walk completes', async () => {
    const host = server()
    const failing = (async (input: RequestInfo | URL, init?: RequestInit) => String(input).includes('part=offline') || String(input).includes('/offline?')
      ? Promise.reject(new TypeError('network')) : host.fetch(input, init)) as typeof fetch
    const recorder = createRecorder(failing)
    const walked = await walk(target(), recorder, new AbortController().signal, Date.now())
    expect(walked.missed).toBeGreaterThan(0)
    const lost = '/api/board/agent/offline?id=sess-1&part=thinking'
    expect(recorder.answers[answerKey(lost)]).toBeUndefined()
    const answer = await offlineFetch(recorder.answers)(lost)
    expect(await answer.text()).toContain(NOT_SAVED)
  })
})

/** A page whose save reads hang on the offline parts until stopped; it gives the offline page and records downloads. */
function hangingPage() {
  const template = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../../offline.html'), 'utf8')
  const host = server(url => url.includes('/api/board/agent/offline'))
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => String(input) === '/offline.html'
    ? new Response(template, { status: 200 }) : host.fetch(input, init)) as typeof fetch
  URL.createObjectURL = vi.fn(() => 'blob:copy')
  URL.revokeObjectURL = vi.fn()
  return host
}

describe('OFFLINE SAVE · stop', () => {
  it('stops at once and writes what was read in one click', async () => {
    hangingPage()
    const release = captureAnswers()
    askToSave(target())
    // Solid 2 applies the dialog's state on flush; in the app the Save click comes in a later event.
    flush()
    const saving = saveCopy()
    await vi.waitFor(() => expect(exportJob()?.phase).toBe('reading'))
    cancelSave()
    await saving
    const job = exportJob()
    expect(job?.phase).toBe('done')
    const done = job as Extract<NonNullable<typeof job>, { phase: 'done' }>
    expect(done.partial).toMatch(/^Stopped/)
    expect(done.where).toMatch(/^Saved as aictl-claude-code-sess-1-\d{8}-\d{4}\.html to your browser's downloads folder$/)
    expect(done.estimate).toBeGreaterThan(0)
    release()
  })

  it('writes what was read when the dialog or the window is closed mid-save, and releases the recorder', async () => {
    hangingPage()
    askToSave(target())
    flush()
    const saving = saveCopy()
    await vi.waitFor(() => expect(exportJob()?.phase).toBe('reading'))
    expect(capturedAnswers()).toBeDefined()
    dismissSave()
    await saving
    expect(exportJob()?.phase).toBe('done')
    expect((exportJob() as { partial?: string }).partial).toMatch(/^Stopped/)
    // The save captured the answers itself: it releases them on its end.
    expect(capturedAnswers()).toBeUndefined()
  })

  it('writes nothing when discarded, and releases the recorder', async () => {
    hangingPage()
    askToSave(target())
    flush()
    const saving = saveCopy()
    await vi.waitFor(() => expect(exportJob()?.phase).toBe('reading'))
    discardSave()
    await saving
    expect(exportJob()).toBeUndefined()
    expect(URL.createObjectURL).not.toHaveBeenCalled()
    expect(capturedAnswers()).toBeUndefined()
  })

  it('starts one save when Save is clicked twice while the file picker is open', async () => {
    const host = hangingPage()
    let choose: (handle: FileHandle) => void = () => {}
    const handle: FileHandle = { name: 'mine.html', createWritable: async () => ({ write: async () => {}, close: async () => {} }) }
    Object.assign(globalThis, { showSaveFilePicker: vi.fn(() => new Promise<FileHandle>(done => { choose = done })) })
    askToSave(target())
    flush()
    const first = saveCopy()
    const second = saveCopy()
    choose(handle)
    await vi.waitFor(() => expect(exportJob()?.phase).toBe('reading'))
    cancelSave()
    await Promise.all([first, second])
    expect((globalThis as { showSaveFilePicker?: ReturnType<typeof vi.fn> }).showSaveFilePicker).toHaveBeenCalledTimes(1)
    expect(host.asked.filter(url => url.startsWith('/api/board/agent/bundle'))).toHaveLength(1)
  })

  it('keeps every answer while a save reads, however large, and drops past the budget again after', () => {
    const recorder = createRecorder(server().fetch, 10)
    recorder.hold(true)
    recorder.keep('/api/a', 200, 'application/json', '1234567890')
    recorder.keep('/api/b', 200, 'application/json', '1234567890')
    expect(recorder.count()).toBe(2)
    expect(recorder.dropped()).toEqual([])
    recorder.hold(false)
    recorder.keep('/api/c', 200, 'application/json', '1234567890')
    expect(recorder.count()).toBe(1)
  })
})

describe('OFFLINE SAVE · the bundle route', () => {
  const recorder = () => createRecorder(server().fetch)
  const stream = (pieces: string[], close = true) => new ReadableStream<Uint8Array>({ start(out) {
    for (const piece of pieces) out.enqueue(new TextEncoder().encode(piece))
    if (close) out.close()
  } })

  it('falls back to the page\'s reads only on a 404', async () => {
    const missing = async () => json({ error: 'No such route' }, 404)
    expect(await readBundle('/api/board/agent/bundle?id=s', recorder(), new AbortController().signal, () => {}, missing)).toBeUndefined()
  })

  it('fails with the status on any other answer that is not a bundle', async () => {
    const broken = async () => json({ error: 'store down' }, 503)
    await expect(readBundle('/api/board/agent/bundle?id=s', recorder(), new AbortController().signal, () => {}, broken))
      .rejects.toThrow(/HTTP 503.*store down/)
    const html = async () => new Response('<html>', { status: 200 })
    await expect(readBundle('/api/board/agent/bundle?id=s', recorder(), new AbortController().signal, () => {}, html))
      .rejects.toBeInstanceOf(BundleError)
  })

  it('keeps what came when the server goes silent past the idle timeout', async () => {
    const line = JSON.stringify({ url: '/api/board/agent?id=s&part=header', status: 200, body: '{}', planned: 2, done: 1 })
    const silent = async () => new Response(stream([`{"bundle": 1, "planned": 2}\n${line}\n`], false), { status: 200 })
    const kept = recorder()
    const got = await readBundle('/api/board/agent/bundle?id=s', kept, new AbortController().signal, () => {}, silent, 20)
    expect(got?.idle).toBe(true)
    expect(got?.ended).toBe(false)
    expect(kept.answers[answerKey('/api/board/agent?id=s&part=header')]).toBeDefined()
  })

  it('joins a line cut over many pieces, and reads the contents left out past the cap', async () => {
    const end = JSON.stringify({ end: true, planned: 1, done: 1, tabs: { flow: true }, missed: 0, left_out: 7 })
    const text = `{"bundle": 1, "planned": 1}\n${JSON.stringify({ url: '/api/x', status: 200, body: '"a\\nb"' })}\n${end}\n`
    const pieces = [...text].map(char => char)
    const got = await readBundle('/api/board/agent/bundle?id=s', recorder(), new AbortController().signal, () => {},
      async () => new Response(stream(pieces), { status: 200 }))
    expect(got).toMatchObject({ ended: true, leftOut: 7, tabs: { flow: true } })
    expect(got?.keys.has('/api/x')).toBe(true)
  })
})

describe('OFFLINE SAVE · the file', () => {
  it('is named by the tool, the short session id and the minute, before the save starts', () => {
    const at = new Date(2026, 11, 1, 9, 5).getTime()
    expect(copyName('["node-a","f2cf44a6-8ea0-4999-bb13-1dd7ccb7c44d"]', at, 'claude-code')).toBe('aictl-claude-code-f2cf44a6-20261201-0905.html')
    askToSave(target())
    flush()
    expect(exportJob()).toMatchObject({ phase: 'confirm', picker: false })
    expect((exportJob() as { file: string }).file).toMatch(/^aictl-claude-code-sess-1-\d{8}-\d{4}\.html$/)
  })

  it('asks where to write where the browser can, and writes there', async () => {
    const written: Blob[] = []
    const handle: FileHandle = { name: 'mine.html', createWritable: async () => ({ write: async (blob: Blob) => { written.push(blob) }, close: async () => {} }) }
    const pick = vi.fn(async () => handle)
    Object.assign(globalThis, { showSaveFilePicker: pick })
    expect(await chooseFile('aictl-x.html')).toBe(handle)
    expect(pick).toHaveBeenCalledWith(expect.objectContaining({ suggestedName: 'aictl-x.html' }))
    const result = await writeCopy('aictl-x.html', new Blob(['<html>']), handle)
    expect(written).toHaveLength(1)
    expect(result).toEqual({ file: 'mine.html', where: 'Saved as mine.html to the folder you chose' })
  })

  it('takes a cancelled picker as no save', async () => {
    Object.assign(globalThis, { showSaveFilePicker: async () => { throw new DOMException('cancelled', 'AbortError') } })
    expect(await chooseFile('aictl-x.html')).toBeNull()
  })

  it('downloads where the browser cannot ask, and says where it went', async () => {
    URL.createObjectURL = vi.fn(() => 'blob:copy')
    URL.revokeObjectURL = vi.fn()
    expect(await chooseFile('aictl-x.html')).toBeUndefined()
    const result = await writeCopy('aictl-x.html', new Blob(['<html>']))
    expect(result).toEqual({ file: 'aictl-x.html', where: "Saved as aictl-x.html to your browser's downloads folder" })
  })
})

/** A server with the bundle route: it streams *answers* (url -> body) as the server's NDJSON lines, and answers every
 * other route with {}. */
function bundleServer(answers: Record<string, unknown>, tabs: Record<string, boolean> = {},
  end: { missed?: string[] } = {}) {
  const asked: string[] = []
  const count = Object.keys(answers).length
  const lines = [{ bundle: 1, planned: count },
    ...Object.entries(answers).map(([url, body], at) => ({ url, status: 200, body: JSON.stringify(body), planned: count, done: at + 1 })),
    ...(end.missed ?? []).map(url => ({ missed: url, planned: count, done: count })),
    { end: true, planned: count, done: count, tabs, missed: end.missed?.length ?? 0 }]
  const fetcher = (async (input: RequestInfo | URL) => {
    const url = String(input)
    asked.push(url)
    await tick()
    if (url.startsWith('/api/board/agent/bundle')) {
      const text = lines.map(line => JSON.stringify(line)).join('\n') + '\n'
      // Sent in two pieces, cut inside a line: the page joins them.
      const cut = Math.floor(text.length / 2)
      const body = new ReadableStream<Uint8Array>({ start(out) {
        out.enqueue(new TextEncoder().encode(text.slice(0, cut)))
        out.enqueue(new TextEncoder().encode(text.slice(cut)))
        out.close()
      } })
      return new Response(body, { status: 200, headers: { 'Content-Type': 'application/x-ndjson' } })
    }
    return json({})
  }) as typeof fetch
  return { fetch: fetcher, asked }
}

describe('OFFLINE SAVE · the server reads the session', () => {
  it('reads the bundle, keeps its answers under the window\'s keys, and does not walk the tabs', async () => {
    const tools = '/api/board/agent?id=sess-1&part=tools'
    const page = '/api/board/agent?id=sess-1&list=tool_calls&after=c1&limit=10000'
    const host = bundleServer({ [tools]: { pages: { tool_calls: 'c1' } }, [page]: { rows: [], next: null } }, { tools: true })
    const recorder = createRecorder(host.fetch)
    const walked = await walk(target(), recorder, new AbortController().signal, Date.now())
    expect(walked.bundled).toBe(true)
    const bundles = host.asked.filter(url => url.startsWith('/api/board/agent/bundle'))
    expect(bundles).toHaveLength(1)
    const asked = new URL(bundles[0], 'http://x').searchParams
    expect(asked.get('id')).toBe('sess-1')
    // Flow always, then the layers chosen; nothing else of the window.
    expect(asked.get('layers')).toBe('flow,thinking,evidence,tools')
    expect(asked.has('tabs')).toBe(false)
    // The tab's reads came in the bundle: the page did not read them itself.
    expect(host.asked).not.toContain(tools)
    expect(host.asked.some(url => url.includes('list=tool_calls'))).toBe(false)
    expect(JSON.parse(recorder.answers[answerKey(tools)].body)).toEqual({ pages: { tool_calls: 'c1' } })
    expect(recorder.answers[answerKey(page)]).toBeDefined()
    // The bundle itself is never saved as an answer.
    expect(Object.keys(recorder.answers).some(key => key.startsWith('/api/board/agent/bundle'))).toBe(false)
    expect(walked.tabs).toEqual([{ id: 'tools', label: 'Tool calls', complete: true }])
    const job = exportJob() as Extract<NonNullable<ReturnType<typeof exportJob>>, { phase: 'reading' }>
    expect(job.stages[0]).toMatchObject({ id: 'tabs', unit: 'answers', state: 'done' })
    expect(job.stages[0].done).toBeGreaterThanOrEqual(2)
  })

  it('writes only the session\'s answers: what the window recorded of the board or another session is left out', async () => {
    const tools = '/api/board/agent?id=sess-1&part=tools'
    const host = bundleServer({ [tools]: {} }, { tools: true })
    const recorder = createRecorder(host.fetch)
    await recorder.fetch('/api/board/nodes?view=nodes&scope=fleet')
    await recorder.fetch('/api/board/agent?id=other&part=tools')
    const walked = await walk(target(), recorder, new AbortController().signal, Date.now())
    expect(Object.keys(sessionAnswers(recorder.answers, walked.keys))).toEqual([answerKey(tools)])
    // Nothing beside the bundle is read: no board field, no node names, no drawer.
    expect(host.asked.filter(url => !url.startsWith('/api/board/agent/bundle'))).toEqual(['/api/board/nodes?view=nodes&scope=fleet',
      '/api/board/agent?id=other&part=tools'])
  })

  it('walks the tabs as before when the server has no bundle route', async () => {
    const host = server()
    const missing = (async (input: RequestInfo | URL, init?: RequestInit) => String(input).startsWith('/api/board/agent/bundle')
      ? json({ error: 'No such route' }, 404) : host.fetch(input, init)) as typeof fetch
    const recorder = createRecorder(missing)
    const walked = await walk(target(), recorder, new AbortController().signal, Date.now())
    expect(walked.bundled).toBe(false)
    expect(host.asked).toContain('/api/board/agent?id=sess-1&part=tools')
  })

  it('marks a tab the server could not read to its end', async () => {
    const host = bundleServer({ '/api/board/agent?id=sess-1&part=tools': {} }, { tools: false })
    const walked = await walk(target(), createRecorder(host.fetch), new AbortController().signal, Date.now())
    expect(walked.tabs[0].complete).toBe(false)
  })
})

describe('OFFLINE SAVE · the layers', () => {
  it('estimates the size from the counts the window has, and follows the boxes', () => {
    askToSave(target([['flow', 'Flow']], ['thinking']))
    flush()
    const first = exportJob() as Extract<NonNullable<ReturnType<typeof exportJob>>, { phase: 'confirm' }>
    expect(first.layers).toEqual(['flow', 'thinking'])
    expect(first.estimate).toBe(estimate(['flow', 'thinking'], first.counts))
    expect(first.estimate).toBeGreaterThan(PAGE_BYTES)
    // Solid 2 applies the dialog's state on flush; in the app each checkbox click is its own event.
    chooseLayer('tools', true)
    flush()
    const second = exportJob() as typeof first
    expect(second.layers).toEqual(['flow', 'thinking', 'tools'])
    // 13,000 tool calls add their rows' size.
    expect(second.estimate - first.estimate).toBe(estimate(['tools'], first.counts) - estimate([], first.counts))
    expect(second.estimate).toBeGreaterThan(first.estimate)
    // Flow cannot be unchecked.
    chooseLayer('flow', false)
    flush()
    expect((exportJob() as typeof first).layers).toContain('flow')
  })

  it('lists the failed reads and the time of each phase when done', async () => {
    const template = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../../offline.html'), 'utf8')
    const lost = '/api/board/agent?id=sess-1&list=tool_calls&after=c1&limit=10000'
    const host = bundleServer({ '/api/board/agent?id=sess-1&part=tools': { pages: { tool_calls: 'c1' } } }, { tools: false }, { missed: [lost] })
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => String(input) === '/offline.html'
      ? new Response(template, { status: 200 }) : host.fetch(input, init)) as typeof fetch
    const release = captureAnswers()
    URL.createObjectURL = vi.fn(() => 'blob:copy')
    URL.revokeObjectURL = vi.fn()
    askToSave(target())
    flush()
    await saveCopy()
    const job = exportJob() as Extract<NonNullable<ReturnType<typeof exportJob>>, { phase: 'done' }>
    expect(job.phase).toBe('done')
    expect(job.failures).toEqual([answerKey(lost)])
    expect(job.failed).toBe(1)
    expect(job.phases.map(item => item.phase)).toEqual(['bundle', 'writing'])
    expect(job.phases.every(item => item.seconds >= 0)).toBe(true)
    release()
  })
})
