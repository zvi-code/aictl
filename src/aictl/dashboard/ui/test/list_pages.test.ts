// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import { createEffect, createMemo, createRoot, createSignal, flush } from 'solid-js'
import type { TabProps } from '../src/drawer/shared'

/** A server list of 2,450 changed files, newest first, in pages of the asked limit after a continuation (its last row's index). */
const files = Array.from({ length: 2450 }, (_, i) => ({ path: `/r/f${i}.py` }))
const reads: string[] = []
let hold: Promise<void> | undefined

vi.mock('../src/panels/data', () => ({
  json: async (url: string) => {
    const params = new URL(url, 'http://x').searchParams
    const limit = Number(params.get('limit') ?? 200)
    reads.push(`${params.get('list')}:${params.get('after')}:${limit}`)
    await hold
    const start = Number(params.get('after')) + 1
    const rows = files.slice(start, start + limit)
    return { rows, next: start + limit < files.length ? String(start + limit - 1) : null }
  },
}))

const props = { shell: { ctx: { scope: () => 'local', node: () => undefined } }, entry: { id: 'a1' } } as unknown as TabProps

async function pages(everything = false) {
  const { listPages } = await import('../src/drawer/listPages')
  const { ReadAll } = await import('../src/offline/mode')
  return createRoot(dispose => {
    const [detail, setDetail] = createSignal({ rows: files.slice(0, 200), next: '199' as string | null })
    const made: { list?: ReturnType<typeof listPages<(typeof files)[number]>> } = {}
    // The off-screen reader of a copy being saved sets ReadAll around the tab it renders. A Solid 2 provider returns
    // its children as a lazy memo: reading it runs them under the provider's context.
    const make = () => { made.list = listPages(props, 'files', createMemo(() => detail().rows), createMemo(() => detail().next)); return null }
    if (everything) {
      // Observed as the app's JSX observes it, so the effects under the provider run.
      const out = ReadAll({ value: true, get children() { return make() } }) as unknown as () => unknown
      createEffect(() => out(), () => {})
    }
    else make()
    return { list: made.list!, setDetail, dispose }
  })
}

describe('LIST-PAGES · a drawer list read past its first 200 rows', () => {
  it('reads the next page after the detail’s continuation, then every page to the end, each row once', async () => {
    reads.length = 0
    const { list, dispose } = await pages()
    flush()
    expect(list.rows()).toHaveLength(200)
    expect(list.more()).toBe(true)
    await list.next()
    flush()
    expect(list.rows()).toHaveLength(1200)
    // Read all does not flush between its pages: each page continues the one before, not the rows shown.
    await list.all()
    flush()
    expect(list.rows().map(row => row.path)).toEqual(files.map(row => row.path))
    expect(list.more()).toBe(false)
    // "Next" reads NEXT_PAGE rows, "Read all" MAX_LIST_PAGE rows a read: a read costs the session's whole list either way.
    expect(reads).toEqual(['files:199:1000', 'files:1199:10000'])
    dispose()
  })

  it('starts over from the rows of a detail read again, and drops a page that continues the rows replaced', async () => {
    reads.length = 0
    const { list, setDetail, dispose } = await pages()
    flush()
    await list.next()
    flush()
    expect(list.rows()).toHaveLength(1200)
    // Refresh: the detail is read again, with its own first rows; the pages read before were of the old ones.
    setDetail({ rows: files.slice(0, 200), next: '199' })
    flush()
    expect(list.rows()).toHaveLength(200)
    let release = () => {}
    hold = new Promise(resolve => { release = resolve })
    const reading = list.next()
    setDetail({ rows: files.slice(0, 200), next: '199' })
    flush()
    release()
    await reading
    hold = undefined
    flush()
    expect(list.rows()).toHaveLength(200)
    dispose()
  })

  it('passes each page’s continuation to the next read, never a value read back before a flush', async () => {
    const { readOn } = await import('../src/drawer/listPages')
    const starts: number[] = []
    await readOn(0, true, async start => { starts.push(start); return start + 200 < 600 ? start + 200 : null })
    expect(starts).toEqual([0, 200, 400])
    await readOn(0, false, async start => { starts.push(start); return start + 200 })
    expect(starts).toEqual([0, 200, 400, 0])
  })

  it('reads every page without a click in the off-screen reader of a copy being saved, as the copy reads it when opened', async () => {
    reads.length = 0
    const { list, dispose } = await pages(true)
    flush()
    await vi.waitFor(() => { flush(); expect(list.more()).toBe(false) })
    expect(list.rows().map(row => row.path)).toEqual(files.map(row => row.path))
    expect(reads).toEqual(['files:199:10000'])
    dispose()
  })

  it('shows nothing more for a list the detail holds whole', async () => {
    const { listPages } = await import('../src/drawer/listPages')
    createRoot(dispose => {
      const list = listPages(props, 'errors', () => [{ ts: 1 }], () => null)
      expect(list.more()).toBe(false)
      expect(list.rows()).toEqual([{ ts: 1 }])
      dispose()
    })
  })
})
