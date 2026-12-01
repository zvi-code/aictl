import { createEffect, createMemo, createSignal, Show, type Accessor } from 'solid-js'
import { fmtNum } from '../design/format'
import { json } from '../panels/data'
import { useReadEverything } from '../offline/mode'
import { agentPath, type TabProps } from './shared'
import styles from './drawer.module.css'

/** The lists of the agent detail that stop at their first rows, read on page by page (the server's detail_page). */
export type PagedList = 'tool_calls' | 'files' | 'tests' | 'errors' | 'artifacts'

/** The rows of one page, as the detail lists them, and the continuation after them (null at the end of the list). */
export type ListPage<T> = { rows: T[]; next: string | null }

/** The rows of a page the server reads: its MAX_DETAIL_ROWS. */
export const DETAIL_PAGE = 200
/** The rows "Read the next" asks for: a read costs about the same at 200 rows as at thousands, so a page is large. */
export const NEXT_PAGE = 1000
/** The rows each read of "Read all" (and of an offline copy) asks for: the server's bound on a continuation
 * (MAX_LIST_PAGE), so 36,419 tool calls are read in four reads, not 182. */
export const MAX_LIST_PAGE = 10000

/** A paged list as a tab shows it: every row read so far, and the reads of the next page and of the rest. */
export type Pages<T> = {
  rows: Accessor<T[]>
  more: Accessor<boolean>
  reading: Accessor<boolean>
  problem: Accessor<string>
  next: () => Promise<void>
  all: () => Promise<void>
}

/**
 * Read page after page: *read* gets where a page starts and gives where the next one starts (null or undefined at
 * the end); without *every*, one page. The start is passed on here, not read back from a signal the page wrote: a
 * signal written in the loop keeps its old value until the next flush, and the loop would read the same page again.
 */
export async function readOn<S>(start: S | null | undefined, every: boolean, read: (start: S) => Promise<S | null | undefined>) {
  let at = start
  while (at != null) {
    const next = await read(at)
    at = every ? next : null
  }
}

type Read<T> = { of: readonly T[] | undefined; rows: T[]; next: string | null }

/**
 * A list of the detail read past its first rows: the detail's rows, then each page after the continuation that the
 * detail (``pages``) or the page before gave. The pages read belong to the detail they continue: a detail read again
 * (Refresh, a running session) starts the list over from its own first rows, so no row is shown twice.
 */
export function listPages<T>(props: TabProps, name: PagedList, first: Accessor<readonly T[] | null | undefined>,
                             cursor: Accessor<string | null | undefined>): Pages<T> {
  return pagesAfter(first, cursor, (from, limit) => json<ListPage<T>>(agentPath(props, '', { list: name, after: from, limit })))
}

/**
 * Any list read past its first rows: *first* and *cursor* are the first answer's rows and continuation, *page* reads
 * the page after a continuation. The pages read belong to the first rows they continue (see listPages).
 */
export function pagesAfter<T>(first: Accessor<readonly T[] | null | undefined>, cursor: Accessor<string | null | undefined>,
                              page: (after: string, limit: number) => Promise<ListPage<T>>): Pages<T> {
  const [read, setRead] = createSignal<Read<T>>()
  const [reading, setReading] = createSignal(false)
  const [problem, setProblem] = createSignal('')
  const current = () => { const pages = read(); return pages && pages.of === (first() ?? undefined) ? pages : undefined }
  const rows = createMemo(() => [...(first() ?? []), ...(current()?.rows ?? [])])
  const after = () => { const pages = current(); return pages ? pages.next : cursor() ?? null }
  const readPages = async (every: boolean) => {
    if (reading()) return
    setReading(true); setProblem('')
    try {
      const base = first() ?? undefined
      await readOn(after(), every, async from => {
        const answer = await page(from, every ? MAX_LIST_PAGE : NEXT_PAGE)
        // The first rows were read again while the page was read: its continuation is of the rows that are gone.
        if ((first() ?? undefined) !== base) return null
        setRead(old => ({ of: base, rows: [...(old && old.of === base ? old.rows : []), ...answer.rows], next: answer.next }))
        return answer.next
      })
    } catch (error) {
      setProblem(error instanceof Error ? error.message : String(error))
    } finally {
      setReading(false)
    }
  }
  // An offline copy holds every row: while one is saved (off-screen), and when it is opened, the list is read to its end.
  const everything = useReadEverything()
  createEffect(() => everything() && first() != null && after() != null && !reading() && !problem(),
    every => { if (every) void readPages(true) })
  return { rows, more: () => after() != null, reading, problem, next: () => readPages(false), all: () => readPages(true) }
}

/**
 * The reads past a list's first rows: the next page, and every row to the end. *total*: the rows of the whole list,
 * when the server counts them; *noun*: what a row is, plural ("changed files").
 */
export function MoreRows<T>(props: { pages: Pages<T>; noun: string; total?: number | null }) {
  const left = () => props.total != null ? Math.max(0, props.total - props.pages.rows().length) : undefined
  const page = () => left() != null ? Math.min(NEXT_PAGE, left()!) : NEXT_PAGE
  return <Show when={props.pages.more() || props.pages.problem()}>
    <div class={styles.bar} data-more-rows>
      <Show when={props.pages.more()}>
        <button type="button" class={styles.button} disabled={props.pages.reading()} onClick={() => void props.pages.next()}
          title={`Read the ${fmtNum(page())} ${props.noun} after the ${fmtNum(props.pages.rows().length)} listed, older first`}>
          {props.pages.reading() ? `Reading ${props.noun}…` : `Read the next ${fmtNum(page())}`}</button>
        <button type="button" class={styles.button} disabled={props.pages.reading()} onClick={() => void props.pages.all()}
          title={`Read every ${props.noun.replace(/s$/, '')} of the session, ${fmtNum(MAX_LIST_PAGE)} at a time`}>
          {left() != null ? `Read all ${fmtNum(left()!)} more ${props.noun}` : `Read every remaining ${props.noun.replace(/s$/, '')}`}</button>
      </Show>
      <Show when={props.pages.problem()}><p class={styles.muted} role="alert">Could not read more {props.noun}: {props.pages.problem()}</p></Show>
    </div>
  </Show>
}
