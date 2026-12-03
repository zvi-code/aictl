// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flush } from 'solid-js'
import type { DetailAgent } from '../../src/data/contract.gen'
import { DiffView, type DiffLine } from '../../src/ui/DiffView'
import Changes from '../../src/drawer/tabs/Changes'
import { buildChangesTree, uniqueTests } from '../../src/drawer/changesModel'
import { harness } from './drawer_harness'
import { installDom, layoutHeaders, mount } from './dom'

beforeEach(() => { installDom(); layoutHeaders() })
function click(host: Element, label: string) {
  const button = [...host.querySelectorAll('button')].find(b => b.getAttribute('aria-label') === label || b.textContent?.trim() === label)
  expect(button, `button: ${label}`).toBeDefined()
  button!.click(); flush()
}
const pair: DiffLine[] = [
  { kind: 'del', text: 'const oldValue = 1', old_line: 24 },
  { kind: 'add', text: 'const newValue = 1', new_line: 30 },
]
describe('Diff viewer', () => {
  it('keeps dual coordinates, marks just the replacement, aligns split sides and copies all lines including folded context', async () => {
    const clipboard = { writeText: vi.fn().mockResolvedValue(undefined) }
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: clipboard })
    const rows = [...pair, ...Array.from({ length: 10 }, (_, i) => ({ kind: 'ctx', text: `line ${i}` })), { kind: 'add', text: 'tail' }]
    const { host, dispose } = mount(() => <DiffView rows={rows} path="src/main.ts" />)
    const lines = host.querySelector('[aria-label="Diff lines"]')!
    expect(host.querySelector('td')).toBeNull()
    expect(host.querySelector('[aria-label="2 additions"]')?.textContent).toBe('+2')
    expect(host.querySelector('[aria-label="1 deletions"]')?.textContent).toBe('−1')
    expect(lines.querySelector('[data-kind="add"] mark')?.textContent).toBe('new')
    expect(lines.querySelector('[data-kind="del"] mark')?.textContent).toBe('old')
    expect(lines.querySelector('[data-kind="del"] [aria-label="Old line"]')?.textContent).toBe('24')
    expect(lines.querySelector('[data-kind="add"] [aria-label="New line"]')?.textContent).toBe('30')
    expect(lines.textContent).not.toContain('line 5')
    click(host, 'Split')
    expect(lines.querySelector('[data-side="left"] mark')?.textContent).toBe('old')
    expect(lines.querySelector('[data-side="right"] mark')?.textContent).toBe('new')
    expect(lines.querySelector('[data-side="left"][data-kind="empty"]')?.nextElementSibling?.textContent).toContain('tail')
    click(host, 'Copy')
    expect(clipboard.writeText).toHaveBeenCalledWith(expect.stringContaining('\n line 5\n'))
    click(host, '⋯ Show 4 unchanged lines')
    click(host, 'Unified')
    expect(lines.textContent).toContain('line 5')
    click(host, 'Wrap')
    expect(host.querySelector('button[aria-pressed="true"]')?.textContent).toBe('Wrap')
    await Promise.resolve()
    dispose()
  })
})

const root = 'C:\\Users\\me\\.copilot\\session-state\\s1'
const art = (relative: string, bytes = 100) => ({ path: `${root}\\${relative}`, size_bytes: bytes, kind: 'session-folder', mtime: 250 })
const artifacts = [art('plan.md'), art('checkpoints\\01.md'), art('files\\helpers\\verify.py'), art('session.db'), art('events.jsonl', 250_000_000),
  art('rewind-file-snapshots\\ab\\hash'), art('rewind-snapshots\\cd\\hash'), art('files\\logo.png')]
const main = 'C:\\repos\\native\\src\\main.ts'
const files = [
  { path: main, edits: 5, lines_added: null, lines_removed: null },
  { path: 'C:\\repos\\engine\\docs\\report.md', edits: 2, lines_added: 3, lines_removed: 1 },
  { path: 'C:\\repos\\native\\AGENTS.md', edits: 2, lines_added: null, lines_removed: null },
]
const run = { ts: 240, command: 'npm test', passed: true, duration_ms: 263_000, tool_call_id: 'tc-1' }
const tests = [run, { ...run, ts: 241 }, { ...run, tool_call_id: undefined }]
describe('Changes location model', () => {
  it('groups by worktree and session role, merges duplicate paths, and counts unlisted snapshot files without inventing leaves', () => {
    const groups = buildChangesTree({ project: 'C:\\repos\\native', files, memory_changes: [{
      path: 'c:/repos/native/agents.md', ts: 123,
    } as NonNullable<DetailAgent['memory_changes']>[number]], artifacts, session_folder: { folder: root },
    artifacts_folders: [{ folder: 'rewind-file-snapshots', count: 439, bytes: 25_999_900, first: null, last: null },
      { folder: 'rewind-snapshots', count: 1, bytes: 100, first: null, last: null }] })
    expect(groups.map(g => g.label)).toEqual(['engine', 'native', 'Memory & Instructions', 'Plans & Checkpoints', 'Scripts & Working Files', 'Session Databases', 'Runtime & Logs', 'Rewind Snapshots'])
    expect(groups[1].items[0]).toMatchObject({ name: 'main.ts', relative: 'src/main.ts', fileKind: 'code' })
    expect(groups[2].items).toHaveLength(1)
    expect(groups[2].items[0]).toMatchObject({ fileKind: 'memory', memory: [{ ts: 123 }], file: { edits: 2 } })
    expect(groups[3].items.every(i => i.fileKind === 'doc')).toBe(true)
    expect(groups[4].items.find(i => i.name === 'verify.py')?.fileKind).toBe('script')
    expect(groups[5].items[0].fileKind).toBe('db')
    expect(groups[6].items[0].fileKind).toBe('data')
    expect(groups[7]).toMatchObject({ collapsedByDefault: true, count: 440, bytes: 26_000_000, items: [{ fileKind: 'snapshot' }, { fileKind: 'snapshot' }] })
  })
  it('deduplicates test rows by call or timestamp and command, not the command alone', () => {
    const later = { ...run, ts: 250, tool_call_id: 'tc-2' }
    expect(uniqueTests([...tests, later])).toEqual([run, later])
  })
})

describe('Changes workspace', () => {
  it('loads the inventory alongside older changes parts, selects an inline diff, groups its edit history and deduplicates test runs', () => {
    const edit = { ts: 240, title: 'Review', agent_id: 'sess-1', action: 'Update', tool_name: 'apply_patch', tool_call_id: 'edit-1' }
    const { asked, opened, tab } = harness({
      '/api/board/agent': q => q.get('part') === 'record' ? { artifacts, session_folder: root } : undefined,
      '/api/board/file': () => ({ diff: pair, edits: [edit, edit] }), '/api/file': () => '# On disk',
    }, { detail: { files, tests }, agent: { project: 'C:\\repos\\native' } })
    const { host, dispose } = mount(() => <Changes {...tab} />)
    const tree = host.querySelector('[aria-label="File locations"]')!
    click(tree, 'Inspect src/main.ts')
    expect(asked).toContain('/api/board/agent?id=sess-1&part=record')
    expect(asked).toContain(`/api/board/file?path=${encodeURIComponent(main)}&record=sess-1`)
    expect(host.querySelector('[aria-label="File inspector"] [aria-label="Recorded diff"] mark')?.textContent).toBe('old')
    expect(host.querySelectorAll('details tbody tr[data-row-id]')).toHaveLength(1)
    click(host, 'Jump to Flow')
    expect(opened.at(-1)).toMatchObject({ type: 'agent', id: 'sess-1', tab: 'flow', flowRef: { field: 'tool_call_id', id: 'edit-1' } })
    click(tree, 'Inspect docs/report.md')
    click(host, 'Rendered')
    expect(host.querySelector('[aria-label="File inspector"] h1')?.textContent).toBe('On disk')
    click(host, 'Source')
    expect(host.querySelector('[aria-label="File text scroll area"]')?.textContent).toBe('# On disk')
    expect(host.querySelector('[aria-label="File locations"]')).toBe(tree)
    click(host, 'Changed files (3)')
    expect(tree.textContent).not.toContain('plan.md')
    click(host, 'Test runs (1)')
    expect(host.querySelectorAll('[aria-label="Test runs"] code')).toHaveLength(1)
    expect(host.textContent).toContain('Passnpm test4 min 23 s')
    expect(host.textContent).toContain('Total time · 4 min 23 s')
    dispose()
  })
  it('previews Markdown locally and never requests database, binary, large log, or remote file contents', () => {
    const detail = { files: [], tests: [], artifacts, custom_db_tables: [{ table: 'notes', rows: 4 }], session_folder: root }
    const { asked, tab } = harness({ '/api/file': () => '# Plan overview' }, { detail })
    const { host, dispose } = mount(() => <Changes {...tab} />)
    click(host, 'Inspect plan.md')
    expect(host.querySelector('h1')?.textContent).toBe('Plan overview')
    click(host, 'Source')
    expect(host.querySelector('[aria-label="File text scroll area"]')?.textContent).toBe('# Plan overview')
    click(host, 'Inspect session.db')
    expect(host.textContent).toContain('Database artifact')
    expect(host.textContent).toContain('notes · 4 rows')
    click(host, 'Inspect files/logo.png')
    expect(host.textContent).toContain('No text preview')
    click(host, 'Inspect events.jsonl')
    expect(host.textContent).toContain('2 MiB inline preview limit')
    expect(asked.every(q => q.startsWith('/api/file?') && q.endsWith('.md'))).toBe(true)
    dispose()
    const remote = harness({}, { detail, scope: 'node' })
    const second = mount(() => <Changes {...remote.tab} />)
    click(second.host, 'Inspect plan.md')
    expect(second.host.textContent).toContain('another node')
    expect(remote.asked).toEqual([])
    second.dispose()
  })
})
