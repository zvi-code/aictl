import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { fileDetail, recordNode } from '../src/drawer/shared'
import type { PanelContext } from '../src/panels/types'

const ctx = (scope: string, node: string | null = null) => ({ scope: () => scope, nodeId: () => node }) as unknown as PanelContext
const session = JSON.stringify(['mac.local', 'abc'])

describe('DRW-FILE · a file a session names opens in every scope', () => {
  it('names the file on the session\'s node outside This node, and only the path on This node', () => {
    expect(recordNode(session)).toBe('mac.local')
    expect(recordNode('abc')).toBeUndefined()
    expect(fileDetail(ctx('local'), '/r/a.md', 'abc', 1)).toEqual({ type: 'file', path: '/r/a.md', line: 1 })
    // The file route of a node scope reads one node's file: its record is ["node","path"], not the session's id.
    expect(fileDetail(ctx('fleet'), '/r/a.md', session)).toEqual({ type: 'file', path: '/r/a.md', record: JSON.stringify(['mac.local', '/r/a.md']) })
    expect(fileDetail(ctx('node', 'win-1'), 'C:\\r\\a.md', 'abc')).toEqual({ type: 'file', path: 'C:\\r\\a.md', record: JSON.stringify(['win-1', 'C:\\r\\a.md']) })
  })

  it('no drawer source opens a file with the session id as its record, or only on This node', () => {
    // Both were how file names went dead in All nodes scope: the route refuses a record that is not the file's.
    const folder = join(__dirname, '../src/drawer')
    const sources = [...readdirSync(folder).map(file => join(folder, file)), ...readdirSync(join(folder, 'tabs')).map(file => join(folder, 'tabs', file))]
      .filter(file => /\.tsx?$/.test(file))
    const offending = sources.filter(file => /type: 'file', path: [^}]*record: props(\.tab)?\.entry\.id/.test(readFileSync(file, 'utf8')))
    expect(offending).toEqual([])
  })
})
