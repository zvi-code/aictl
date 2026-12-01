import type { DetailAgent } from '../data/contract.gen'

type File = { lines_added?: number | null; lines_removed?: number | null }

/**
 * The Changes tab's figures: every file the session changed and the lines it added and removed, from the server's
 * whole-session totals. The list holds the 200 most recently changed files; a figure summed from it said "Files 200"
 * of a session that changed 513. Without totals (an older server), the list's own figures.
 */
export function changeFigures(files: readonly File[] | null | undefined, totals?: DetailAgent['totals']) {
  const listed = files?.length ?? 0
  const sum = (key: keyof File) => files?.some(row => row[key] != null)
    ? files.reduce((total, row) => total + (row[key] ?? 0), 0) : undefined
  const whole = totals?.changed_files
  return {
    files: whole ?? (files ? listed : undefined),
    listed,
    partial: whole != null && listed < whole,
    added: whole != null ? totals?.lines_added ?? undefined : sum('lines_added'),
    removed: whole != null ? totals?.lines_removed ?? undefined : sum('lines_removed'),
  }
}

type TestRun = { passed?: boolean | null }

/**
 * The Changes tab's test figures: every test run of the agent and how many passed and failed, from the server's
 * count of all runs. The list holds the newest 200 runs; counting it said "Tests 200" of a session with 3,527 runs.
 * Without the count (an older server), the list's own figures.
 */
export function testFigures(tests: readonly TestRun[] | null | undefined, totals?: DetailAgent['test_totals']) {
  const listed = tests?.length ?? 0
  if (totals) return { runs: totals.runs, listed, partial: listed < totals.runs, passed: totals.passed, failed: totals.failed }
  return {
    runs: tests ? listed : undefined, listed, partial: false,
    passed: tests ? tests.filter(run => run.passed === true).length : undefined,
    failed: tests ? tests.filter(run => run.passed === false).length : undefined,
  }
}
