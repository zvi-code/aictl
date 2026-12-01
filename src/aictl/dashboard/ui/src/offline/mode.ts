import { createSignal } from 'solid-js'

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

const [recording, setRecording] = createSignal(false)
export { setRecording }
export const isRecording = recording

/** Paged readers read every page at once: while a copy is saved, and when one is opened (it holds every page). */
export const readEverything = () => copy !== undefined || recording()

/** Moves on when a copy starts to be saved: the drawer's reads are kept per epoch, so each is read again, and recorded. */
const [epoch, setEpoch] = createSignal(0)
export const exportEpoch = epoch
export const nextExportEpoch = () => setEpoch(value => value + 1)
