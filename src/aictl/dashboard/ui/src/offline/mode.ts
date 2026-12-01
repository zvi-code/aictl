import { createContext, createSignal, useContext } from 'solid-js'

/** What an offline copy says about itself: the session it holds and how it was saved. */
export interface OfflineMeta {
  format: 1
  /** The drawer's id of the session (on a node or fleet scope, the node and session pair). */
  session: string
  title: string
  node: string | null
  scope: 'local' | 'node' | 'fleet'
  /** Seconds since the epoch. */
  savedAt: number
  /** The page's start time when it was saved: windows the page reads from it are read the same. */
  startedAt: number
  version: string
  /** The address the page showed: the offline copy opens on it. */
  search: string
  /** The scope an address without `scope` shows on the node that saved it. */
  defaultScope: 'local' | 'fleet'
  tabs: { id: string; label: string; complete: boolean }[]
  /** The session's investigation screen was saved too. */
  investigation: boolean
  /** Reads that failed while the copy was saved. */
  failed: number
}

let copy: OfflineMeta | undefined

/** The offline copy this page shows, or undefined on a live page. */
export const offlineCopy = () => copy
export function enterOffline(meta: OfflineMeta) { copy = meta }

/** True inside the session window's off-screen reader: a copy being saved renders there, out of sight, a tab the
 * reader has not opened, and that tab reads every page; the window the reader looks at is not touched. */
export const ReadAll = createContext(false)

/** Called where a reader is set up: whether it reads every page at once (an opened copy holds every page, and the
 * off-screen reader of a copy being saved reads them). The window on screen reads as the reader asks. */
export function useReadEverything() {
  const offscreen = useContext(ReadAll)
  return () => offscreen || copy !== undefined
}

/** The tab a copy being saved reads now in the session window's off-screen reader, if any. */
const [offscreen, setOffscreen] = createSignal<string>()
export const offscreenTab = offscreen
export const readOffscreen = setOffscreen
