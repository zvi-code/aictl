import { expect, it } from 'vitest'
import { sectionSummary } from '../src/shell/railSummary'
import type { BoardFields } from '../src/data/contract.gen'

type Files = BoardFields['memory_files']

const row = (path: string, category?: string) =>
  ({ path, category, declared_for: 'claude-code', scope: 'project', tokens: 1, lines_added: null, lines_removed: null, changed_by: null, changed_ts: null })
const summary = (files: Files | undefined) =>
  sectionSummary('context', ((field: string) => (field === 'memory_files' ? files : undefined)) as never)
const board = (fields: Record<string, unknown>) => ((key: string) => fields[key]) as Parameters<typeof sectionSummary>[1]

it('counts memory files and instruction files as two numbers, each under its own label', () => {
  const files = [row('/m/a.md', 'memory'), row('/m/b.md', 'memory'), row('/p/CLAUDE.md', 'instructions'),
    row('/p/AGENTS.md', 'instructions'), row('/p/.github/copilot-instructions.md', 'instructions')]
  expect(summary(files)).toBe('2 mem · 3 inst')
})

it('keeps zeroes under their own labels', () => {
  expect(summary([row('/m/a.md', 'memory')])).toBe('1 mem · 0 inst')
  expect(summary([row('/p/CLAUDE.md', 'instructions')])).toBe('0 mem · 1 inst')
})

it('uses the selected session count and distinguishes attention from an idle board', () => {
  const idle = board({ kpis: { running: 0, idle: 0 }, scope: { shown_sessions: 0 }, attention: [] })
  expect(sectionSummary('agents', idle)).toBe('Idle')
  expect(sectionSummary('agents', board({ kpis: { running: 3 } }))).toBe('3 active')
  expect(sectionSummary('agents', board({ kpis: { running: 0 }, attention: [{}] }))).toBe('1 needs attention')
  expect(sectionSummary('sessions', idle)).toBe('0 sessions')
  expect(sectionSummary('sessions', board({}))).toBe('Browse history')
})

it('keeps compact metrics and never counts missing runs or process readings as zero', () => {
  const data = board({ kpis: { tokens: 2_000_000, messages: 4000, cost_usd: 2.5, cached_share: .85 },
    sources: [{ last_data_ts: 50 }, { last_data_ts: null }], changes: { totals: { lines_added: 4, lines_removed: 3 } },
    processes: [{ cpu_percent: null, mem_mb: 256 }] })
  expect(sectionSummary('top', data)).toBe('2.00 M · 4.0 k msgs')
  expect(sectionSummary('usage', data)).toBe('$2.50 · 85%')
  expect(sectionSummary('sources', data)).toBe('1/2 tools active')
  expect(sectionSummary('resources', data)).toBe('n/a · 256 MB')
  expect(sectionSummary('resources', data, 3)).toBe('3 nodes')
  expect(sectionSummary('changes', data)).toBe('+4 −3')
  expect(sectionSummary('changes', board({ changes: { totals: { lines_added: 12, lines_removed: 4 } },
    tests: [{ runs: 15, failed: 2 }] }))).toBe('+12 −4 · 13/15 tests')
})

it('shows nothing until the board has delivered the field', () => {
  expect(summary(undefined)).toBe('')
})
