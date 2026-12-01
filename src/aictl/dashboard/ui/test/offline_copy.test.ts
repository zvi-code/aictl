import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { DATA_MARK, offlinePage, packAnswers, readOfflineCopy, unpackAnswers, type Answers } from '../src/offline/bundle'
import { copyName, investigatedSession } from '../src/offline/exporter'
import type { OfflineMeta } from '../src/offline/mode'
import { createRecorder, settled } from '../src/offline/recorder'
import { installOffline, NO_LIVE, NOT_SAVED, offlineFetch, READ_ONLY } from '../src/offline/shim'
import { answerKey, looseKey, recordable } from '../src/offline/urlKey'

const json = (value: unknown, status = 200) => ({ status, type: 'application/json', body: JSON.stringify(value) })

const meta: OfflineMeta = {
  format: 1, session: '["node-a","s-1234567890abcdef"]', title: 'A session </script> title', node: 'node-a', scope: 'fleet',
  savedAt: 1_700_000_000, startedAt: 1_699_999_000, version: '1.2.3', search: '?agent=x&tab=flow', defaultScope: 'fleet',
  tabs: [{ id: 'flow', label: 'Flow', complete: true }], investigation: false, failed: 0,
}

describe('OFFLINE · the key of a saved answer', () => {
  it('sorts the parameters and leaves out the ones that never change an answer', () => {
    expect(answerKey('/api/board/agent?part=turns&id=a&viewer=x1y2&_=99')).toBe('/api/board/agent?id=a&part=turns')
    expect(answerKey('http://localhost:8484/api/board/agent?id=a&part=turns')).toBe('/api/board/agent?id=a&part=turns')
    expect(answerKey('/api/board/agent/flow?scope=fleet&id=%5B%22n%22%2C%22s%22%5D'))
      .toBe(answerKey('/api/board/agent/flow?id=["n","s"]&scope=fleet'))
  })

  it('falls back to the request without the clock window', () => {
    expect(looseKey('/api/x?since=1&until=2&id=a')).toBe('/api/x?id=a')
    expect(answerKey('/api/x?since=1&until=2&id=a')).toBe('/api/x?id=a&since=1&until=2')
  })

  it('records the dashboard routes and the board sections, not the live stream or this node\'s whole board', () => {
    expect(recordable('/api/board/agent?id=a')).toBe(true)
    expect(recordable('/api/board/investigation?session_id=s')).toBe(true)
    expect(recordable('/api/live/stream')).toBe(false)
    expect(recordable('/api/history/board/section?section=kpis')).toBe(true)
    expect(recordable('/api/history/board?view=charts')).toBe(false)
    expect(recordable('/offline.html')).toBe(false)
  })
})

describe('OFFLINE · the fetch of an opened copy', () => {
  const answers: Answers = {
    [answerKey('/api/board/agent?id=a&part=turns')]: json({ turns: [1, 2] }),
    [answerKey('/api/board/agent/flow?id=a&since=10&until=20')]: json({ turns: ['window'] }),
    [answerKey('/api/board/agent?id=a&part=processes&scope=fleet')]: json({ error: 'Available only on This node' }, 422),
  }
  const read = offlineFetch(answers)

  it('answers a saved GET by its key, whatever the order of its parameters and its viewer', async () => {
    const response = await read('/api/board/agent?part=turns&id=a&viewer=other')
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ turns: [1, 2] })
  })

  it('answers a window read at another time with the saved window of the same request', async () => {
    expect(await (await read('/api/board/agent/flow?id=a&since=500&until=900')).json()).toEqual({ turns: ['window'] })
  })

  it('gives a saved failure as it was', async () => {
    const response = await read('/api/board/agent?id=a&part=processes&scope=fleet')
    expect(response.status).toBe(422)
    expect((await response.json()).error).toBe('Available only on This node')
  })

  it('says a read was not saved, so the panel shows its error, never a spinner', async () => {
    const response = await read('/api/board/agent?id=a&part=commits')
    expect(response.status).toBe(404)
    expect((await response.json()).error).toBe(NOT_SAVED)
  })

  it('refuses every write', async () => {
    for (const method of ['POST', 'PUT', 'DELETE']) {
      const response = await read('/api/board/investigations/start', { method, body: '{}' })
      expect(response.status).toBe(405)
      expect((await response.json()).error).toBe(READ_ONLY)
    }
  })

  it('stops a read whose caller has stopped it', async () => {
    const controller = new AbortController()
    controller.abort()
    await expect(read('/api/board/agent?id=a&part=turns', { signal: controller.signal })).rejects.toBeDefined()
  })

  it('opens no live stream', () => {
    const page = {} as typeof globalThis
    installOffline(answers, page)
    expect(() => new page.EventSource('/api/live/stream')).toThrow(NO_LIVE)
    expect(typeof page.fetch).toBe('function')
  })
})

describe('OFFLINE · the recorder', () => {
  function server(script: Record<string, { status: number; body: unknown }[]>) {
    const seen: string[] = []
    const base: typeof fetch = async (input, init) => {
      const url = String(input)
      seen.push(`${init?.method ?? 'GET'} ${url}`)
      const next = script[url]?.shift() ?? { status: 404, body: { error: 'none' } }
      return new Response(JSON.stringify(next.body), { status: next.status, headers: { 'Content-Type': 'application/json' } })
    }
    return { base, seen }
  }

  it('keeps the newest answer of each GET by its key and gives the caller the same answer', async () => {
    const { base } = server({ '/api/a?x=1&viewer=v1': [{ status: 200, body: { n: 1 } }], '/api/a?viewer=v2&x=1': [{ status: 200, body: { n: 2 } }] })
    const recorder = createRecorder(base)
    expect(await (await recorder.fetch('/api/a?x=1&viewer=v1')).json()).toEqual({ n: 1 })
    await recorder.fetch('/api/a?viewer=v2&x=1')
    expect(Object.keys(recorder.answers)).toEqual(['/api/a?x=1'])
    expect(JSON.parse(recorder.answers['/api/a?x=1'].body)).toEqual({ n: 2 })
    expect(recorder.size()).toBe(JSON.stringify({ n: 2 }).length)
  })

  it('never lets a failed read replace a good answer, and counts what failed', async () => {
    const { base } = server({ '/api/a': [{ status: 200, body: { ok: 1 } }, { status: 429, body: { error: 'throttled' } }],
      '/api/b': [{ status: 500, body: { error: 'boom' } }] })
    const recorder = createRecorder(base)
    await recorder.fetch('/api/a')
    await recorder.fetch('/api/a')
    await recorder.fetch('/api/b')
    expect(recorder.answers['/api/a'].status).toBe(200)
    expect(recorder.answers['/api/b'].status).toBe(500)
    expect(recorder.failed()).toEqual(['/api/b'])
  })

  it('records only the GETs of the dashboard routes, and passes every other request through', async () => {
    const { base, seen } = server({})
    const recorder = createRecorder(base)
    await recorder.fetch('/api/board/action', { method: 'POST', body: '{}' })
    await recorder.fetch('/api/history/board?view=charts')
    expect(recorder.count()).toBe(0)
    expect(seen).toEqual(['POST /api/board/action', 'GET /api/history/board?view=charts'])
  })

  it('is idle only when no read is in flight and the quiet time has passed', async () => {
    let clock = 0
    let release = () => {}
    const base: typeof fetch = () => new Promise(resolve => { release = () => resolve(new Response('{}', { status: 200 })) })
    const recorder = createRecorder(base, () => clock)
    const pending = recorder.fetch('/api/slow')
    clock = 5000
    expect(recorder.inflight()).toBe(1)
    expect(recorder.idle(1000)).toBe(false)
    release()
    await pending
    expect(recorder.idle(1000)).toBe(false)
    clock = 6000
    expect(recorder.idle(1000)).toBe(true)
    recorder.touch()
    expect(recorder.idle(1000)).toBe(false)
  })
})

describe('OFFLINE · waiting for a tab', () => {
  function busy(script: () => string) {
    let clock = 0
    const pending: (() => void)[] = []
    const base: typeof fetch = () => new Promise(resolve => pending.push(() => resolve(new Response('{}', { status: 200 }))))
    const recorder = createRecorder(base, () => clock)
    // Each step of the wait: one read answers and the next starts, at *script*'s URL, 100 ms later.
    const step = async () => {
      clock += 100
      pending.shift()?.()
      void recorder.fetch(script())
      await new Promise(done => setTimeout(done))
    }
    return { recorder, step, now: () => clock }
  }
  async function wait(recorder: ReturnType<typeof createRecorder>, step: () => Promise<void>, now: () => number) {
    const controller = new AbortController()
    let steps = 0
    let ended: number | undefined
    const result = settled(recorder, controller.signal, { quiet: 1000, stall: 2000, limit: 60000, step: 0 })
      .then(value => { ended = now(); return value })
    // Drive the fake clock while the wait runs: 10 s of reads, then the wait is stopped.
    while (steps < 120 && now() < 10000) { await step(); steps++ }
    controller.abort()
    return { settled: await result, ended: ended! }
  }

  it('waits for a tab that keeps reading new pages', async () => {
    let page = 0
    const { recorder, step, now } = busy(() => `/api/list?after=${page++}`)
    // A list read page after page never goes quiet, and never stalls: the wait goes on until it is stopped.
    expect(await wait(recorder, step, now)).toEqual({ settled: false, ended: 10000 })
  })

  it('stops waiting for a tab that only reads the same answer again', async () => {
    const { recorder, step, now } = busy(() => '/api/poll')
    const { settled: done, ended } = await wait(recorder, step, now)
    expect(done).toBe(false)
    expect(ended).toBeGreaterThan(2000)
    expect(ended).toBeLessThan(3000)
  })
})

describe('OFFLINE · the file', () => {
  const template = readFileSync(new URL('../offline.html', import.meta.url), 'utf8')

  it('round-trips the answers: compressed, written into the page, read back the same', async () => {
    const answers: Answers = {
      '/api/board/agent?id=a&part=header': json({ agent: { title: 'Ünïcødé </script><!-- text' } }),
      '/api/board/agent/flow?id=a&limit=500': json({ turns: Array.from({ length: 2000 }, (_, i) => ({ ts: i, type: 'tool_use' })) }),
    }
    const packed = await packAnswers(answers)
    expect(packed).toMatch(/^[A-Za-z0-9+/=]+$/)
    expect(await unpackAnswers(packed)).toEqual(answers)
    const page = offlinePage(template, meta, packed)
    // The saved data closes no element early: only the page's own script end tags are in it.
    expect(page.split('</script>').length).toBe(template.split('</script>').length + 1)
    expect(page).toContain('<title>A session &#60;/script&#62; title · aictl offline copy</title>')
    const data = /<script type="application\/json" id="aictl-offline">([^<]*)<\/script>/.exec(page)?.[1]
    const doc = { getElementById: (id: string) => id === 'aictl-offline' ? { textContent: data } : null } as unknown as Document
    const copy = await readOfflineCopy(doc)
    expect(copy?.meta).toEqual(meta)
    expect(copy?.answers).toEqual(answers)
  })

  it('needs the place for the data in the page', () => {
    expect(() => offlinePage('<html></html>', meta, '')).toThrow(/no place/)
  })

  it('is named by the session and the minute it was saved', () => {
    const at = new Date(2026, 11, 1, 9, 5).getTime()
    expect(copyName('["node-a","f2cf44a6-8ea0-4999-bb13-1dd7ccb7c44d"]', at)).toBe('aictl-session-f2cf44a6-20261201-0905.html')
  })

  it('finds the session of a stored investigation report among the answers', () => {
    expect(investigatedSession({ '/api/board/investigation?scope=fleet&session_id=s1': json({ investigation: null }) })).toBeUndefined()
    expect(investigatedSession({
      '/api/board/investigation?section=turns&session_id=s1': json({ investigation: { sections: [{}] } }),
      '/api/board/investigation?scope=fleet&session_id=s1': json({ investigation: { sections: [{ name: 'turns' }] } }),
    })).toBe('s1')
  })
})

describe('OFFLINE · the built offline page', () => {
  const built = readFileSync(new URL('../../dist/offline.html', import.meta.url), 'utf8')

  it('loads no script, style or font from anywhere: the file opens from disk with no network', () => {
    expect(built).not.toMatch(/<script[^>]+\bsrc=/i)
    expect(built).not.toMatch(/<link[^>]+rel="?(stylesheet|modulepreload|preload|icon)/i)
    expect(built).not.toMatch(/@import/)
    for (const [, target] of built.matchAll(/url\(\s*["']?([^"')\s]+)/g)) expect(target).toMatch(/^(data:|#)/)
    expect(built).toMatch(/<script type="module">/)
  })

  it('has the place for the data before the app, and the server’s placeholders', () => {
    expect(built.indexOf(DATA_MARK)).toBeGreaterThan(0)
    expect(built.indexOf(DATA_MARK)).toBeLessThan(built.indexOf('<script type="module">'))
    for (const name of ['%%TOOL_COLORS_JS%%', '%%TOOL_ICONS_JS%%', '%%TAXONOMY_JS%%', '%%AICTL_VERSION%%']) expect(built).toContain(name)
  })
})
