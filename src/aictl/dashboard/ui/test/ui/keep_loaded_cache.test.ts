// What the resource cache keeps for released keys: their last answers, bounded, shown at once and read again,
// never for another token, and dropped when the live stream says their source changed. Reads in flight that no
// panel waits for still give way, as before.
import { expect, it, vi } from 'vitest'
import { createResourceCache, IDLE_KEYS, KEPT_KEYS } from '../../src/data/resource'
import { liveEntity } from '../fixtures/live.fixture'
import { storeHarness } from '../data/harness'

function reads() {
  const pending: { key: string; signal: AbortSignal; resolve: (value: string) => void; reject: (error: Error) => void }[] = []
  const load = vi.fn((key: string, signal: AbortSignal) => new Promise<string>((resolve, reject) => {
    pending.push({ key, signal, resolve, reject })
  }))
  const answerAll = async (prefix = 'answer') => {
    for (const read of pending.filter(read => !read.signal.aborted)) read.resolve(`${prefix} ${read.key}`)
    await Promise.resolve()
  }
  return { load, pending, answerAll }
}

it('KEEP-10 · more than four released keys keep their answers, each shown at once and read again once', async () => {
  const { load, answerAll } = reads()
  const cache = createResourceCache({ load })
  const keys = Array.from({ length: 3 * IDLE_KEYS }, (_, index) => `/api/board/insights/v${index}`)
  for (const key of keys) {
    const handle = cache.acquire(key, 't')
    await answerAll()
    await vi.waitFor(() => expect(handle.state.status).toBe('ready'))
    handle.release()
  }
  expect(load).toHaveBeenCalledTimes(keys.length)
  for (const key of keys) {
    const back = cache.acquire(key, 't')
    expect(back.state).toMatchObject({ status: 'refreshing', data: `answer ${key}` })
    back.release()
  }
  // One background read for each return, and none more.
  expect(load).toHaveBeenCalledTimes(2 * keys.length)
})

it('KEEP-11 · released reads in flight still give way: only IDLE_KEYS go on, the kept answers stay', async () => {
  const { load, pending, answerAll } = reads()
  const cache = createResourceCache({ load })
  const keys = Array.from({ length: IDLE_KEYS + 3 }, (_, index) => `/k${index}`)
  const first = keys.map(key => cache.acquire(key, 't'))
  await answerAll()
  await vi.waitFor(() => expect(first.every(handle => handle.state.status === 'ready')).toBe(true))
  first.forEach(handle => handle.release())
  // Each opened again and left while its read is in flight.
  const again = keys.map(key => cache.acquire(key, 't'))
  again.forEach(handle => handle.release())
  const second = pending.slice(keys.length)
  expect(second.map(read => read.signal.aborted)).toEqual([true, true, true, ...Array(IDLE_KEYS).fill(false)])
  // A stopped read keeps its earlier answer, and is read again when it is wanted.
  const back = cache.acquire(keys[0], 't')
  expect(back.state).toMatchObject({ status: 'refreshing', data: 'answer /k0' })
  expect(load).toHaveBeenCalledTimes(2 * keys.length + 1)
  back.release()
})

it('KEEP-12 · the kept answers stay within their count and their weight, the oldest released going first', async () => {
  const { load, answerAll } = reads()
  const cache = createResourceCache({ load, keptKeys: 3, keptWeight: 40, weigh: value => value.length })
  const kept = async (key: string) => {
    const handle = cache.acquire(key, 't')
    const shown = handle.state.data
    handle.release()
    await answerAll()
    return shown
  }
  // Each answer is "answer /x" plus padding: 10 to 20 long.
  for (const key of ['/a', '/b', '/c', '/d']) await kept(key)
  expect(KEPT_KEYS).toBeGreaterThan(2 * 20)
  // Three keys at most, and 40 of weight at most: /a and /b went, /c and /d are kept.
  expect(await kept('/a')).toBeUndefined()
  expect(await kept('/d')).toBe('answer /d')
  const big = cache.acquire('/big', 't')
  await answerAll('x'.repeat(39))
  big.release()
  // An answer heavier than the bound is not kept, and everything released before it went.
  expect(await kept('/d')).toBeUndefined()
})

it('KEEP-13 · an answer read for another token is never shown again, and is let go at the next acquire', async () => {
  const { load, pending, answerAll } = reads()
  const cache = createResourceCache({ load })
  const view = cache.acquire('/view', 'before')
  await answerAll()
  await vi.waitFor(() => expect(view.state.status).toBe('ready'))
  view.release()
  // Another view is opened after a refresh: the kept answer of /view is dropped now.
  const other = cache.acquire('/other', 'after')
  const back = cache.acquire('/view', 'after')
  expect(back.state).toMatchObject({ status: 'loading', data: undefined })
  back.release()
  other.release()
  // A read in flight for the old token is stopped when it is dropped.
  const slow = cache.acquire('/slow', 'after')
  slow.release()
  cache.acquire('/next', 'later').release()
  expect(pending.find(read => read.key === '/slow')?.signal.aborted).toBe(true)
})

it('KEEP-14 · a related live change drops a released answer and leaves a read on screen alone', async () => {
  const h = storeHarness()
  h.bootstrap()
  h.tick()
  const { load, answerAll } = reads()
  const cache = createResourceCache({
    load, live: { store: h.store, relatesTo: (key, change) => key === `/agent?id=${change.entity.id}`, reread: false },
  })
  const left = cache.acquire('/agent?id=a', 't')
  const open = cache.acquire('/agent?id=b', 't')
  await answerAll()
  await vi.waitFor(() => expect(open.state.status).toBe('ready'))
  left.release()
  h.change(2, [liveEntity('runtime.agent', 'a', {}, 2), liveEntity('runtime.agent', 'b', {}, 2)])
  h.tick()
  expect(load).toHaveBeenCalledTimes(2)
  expect(open.state).toMatchObject({ status: 'ready', data: 'answer /agent?id=b' })
  const back = cache.acquire('/agent?id=a', 't')
  expect(back.state).toMatchObject({ status: 'loading', data: undefined })
  back.release()
  open.release()
})

it('KEEP-15 · a window that moved with the clock shows the earlier window of the same request while it is read', async () => {
  const { load, pending, answerAll } = reads()
  const cache = createResourceCache({ load })
  const earlier = cache.acquire('/nodes?view=series&since=0&until=100', 't', 'series#100')
  await answerAll()
  await vi.waitFor(() => expect(earlier.state.status).toBe('ready'))
  earlier.release()
  const other = cache.acquire('/nodes?view=series&since=0&until=200', 't', 'series#200')
  expect(other.state).toMatchObject({ status: 'loading', data: undefined })
  other.release()
  const next = cache.acquire('/nodes?view=series&since=50&until=150', 't', 'series#100')
  expect(next.state).toMatchObject({ status: 'refreshing', data: 'answer /nodes?view=series&since=0&until=100' })
  // Its own read failing does not leave the earlier window's answer as this window's.
  pending.at(-1)!.reject(new Error('down'))
  await vi.waitFor(() => expect(next.state).toMatchObject({ status: 'error', data: undefined }))
  next.release()
})
