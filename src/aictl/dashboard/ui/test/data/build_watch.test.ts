import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createLiveClient } from '../../src/data/live'
import { checkBuild, createBuildWatch, takeUpdatedNotice, UPDATED_KEY } from '../../src/data/buildWatch'
import { liveBootstrap, liveCapabilities } from '../fixtures/live.fixture'
import { frameClock } from './harness'

class Source {
  closed = false
  onopen: ((event: Event) => void) | null = null
  onerror: ((event: Event) => void) | null = null
  private listeners = new Map<string, (event: MessageEvent<string>) => void>()
  constructor(readonly url: string) {}
  addEventListener(type: string, listener: (event: MessageEvent<string>) => void) { this.listeners.set(type, listener) }
  open() { this.onopen?.(new Event('open')) }
  fail() { this.onerror?.(new Event('error')) }
  close() { this.closed = true }
  emit(type: string, message: unknown) { this.listeners.get(type)?.(new MessageEvent(type, { data: JSON.stringify(message) })) }
}

const built = (commit: string, dist: string) => liveBootstrap([], '', 1, {
  capabilities: { ...liveCapabilities, build: { commit, commit_time: 1, dist } },
})

class Memory {
  values = new Map<string, string>()
  getItem(key: string) { return this.values.get(key) ?? null }
  setItem(key: string, value: string) { this.values.set(key, value) }
  removeItem(key: string) { this.values.delete(key) }
}

describe('a restarted server after aictl update', () => {
  let client: ReturnType<typeof createLiveClient> | undefined
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => { client?.stop(); vi.useRealTimers() })

  function reconnect(first: unknown, second: unknown) {
    const reload = vi.fn()
    const storage = new Memory()
    const watch = createBuildWatch({ reload, storage })
    const sources: Source[] = []
    client = createLiveClient({
      frames: frameClock().frames, onBuild: watch.see,
      eventSource(url) { const source = new Source(url); sources.push(source); return source },
    })
    client.start()
    sources[0].open()
    sources[0].emit('bootstrap', first)
    sources[0].fail()
    vi.advanceTimersByTime(1000)
    sources[1].open()
    sources[1].emit('bootstrap', second)
    return { reload, storage, sources }
  }

  it('reloads the page at the same address when the dashboard build changed, and says what it runs now', () => {
    const { reload, storage, sources } = reconnect(built('aaaaaaaaaaaa', 'dist-1'), built('bbbbbbbbbbbb', 'dist-2'))
    expect(sources).toHaveLength(2)
    expect(reload).toHaveBeenCalledTimes(1)
    expect(storage.getItem(UPDATED_KEY)).toBe('bbbbbbbbbbbb')
    expect(takeUpdatedNotice(storage)).toBe('Updated to bbbbbbbbb')
    expect(takeUpdatedNotice(storage)).toBeUndefined()
  })

  it('keeps the page when only the Python side changed', () => {
    const { reload, storage } = reconnect(built('aaaaaaaaaaaa', 'dist-1'), built('bbbbbbbbbbbb', 'dist-1'))
    expect(reload).not.toHaveBeenCalled()
    expect(storage.getItem(UPDATED_KEY)).toBeNull()
  })

  it('checks the build over HTTP where no live stream is held open (fleet scope)', async () => {
    const reload = vi.fn()
    const watch = createBuildWatch({ reload, storage: new Memory() })
    const answer = (dist: string) => vi.fn(async () => new Response(JSON.stringify({ build: { commit: 'c', dist } })))
    await checkBuild(watch, answer('dist-1') as unknown as typeof fetch)
    await checkBuild(watch, vi.fn(async () => { throw new Error('restarting') }) as unknown as typeof fetch)
    await checkBuild(watch, answer('dist-1') as unknown as typeof fetch)
    expect(reload).not.toHaveBeenCalled()
    await checkBuild(watch, answer('dist-2') as unknown as typeof fetch)
    expect(reload).toHaveBeenCalledTimes(1)
  })
})
