// Artifacts of a session, grouped by the folder they are in.

type Artifact = Readonly<Record<string, unknown>>

export const TOP_FOLDER = 'Top level'

const num = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? value : undefined

/** What the index says of a file's presence: it is not checked unless a source read the disk. */
export const existence = (exists: unknown) => exists === true ? 'yes' : exists === false ? 'missing' : 'not checked'

/** The folder an artifact is in, relative to the session folder; the session folder itself is the top level. */
export const folderOf = (row: Artifact) => typeof row.folder === 'string' && row.folder ? row.folder : TOP_FOLDER

export type FolderGroup = {
  folder: string
  count: number
  /** The sum of the sizes recorded; null when no artifact of the folder records its size. */
  bytes: number | null
  /** The earliest and latest change among the folder's artifacts. */
  first?: number
  last?: number
}

/** The folders of the artifacts listed, the largest first. Counts only the rows given, not the whole index. */
export function folderGroups(rows: readonly Artifact[]): FolderGroup[] {
  const groups = new Map<string, FolderGroup>()
  for (const row of rows) {
    const folder = folderOf(row)
    const group = groups.get(folder) ?? { folder, count: 0, bytes: null }
    const size = num(row.size_bytes)
    const times = [num(row.first_ts), num(row.mtime), num(row.last_ts)].filter((value): value is number => value != null)
    group.count++
    if (size != null) group.bytes = (group.bytes ?? 0) + size
    for (const time of times) {
      group.first = Math.min(group.first ?? time, time)
      group.last = Math.max(group.last ?? time, time)
    }
    groups.set(folder, group)
  }
  return [...groups.values()].sort((a, b) => (b.bytes ?? -1) - (a.bytes ?? -1) || b.count - a.count || a.folder.localeCompare(b.folder))
}

/** Whether the index says a file's text can be shown here; a file the index says nothing of is tried. */
export const viewable = (row: Artifact) => row.viewable !== false && row.exists !== false
