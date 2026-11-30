import type { SessionEvidenceRow } from '../data/contract.gen'
import { fmtNum } from '../design/format'

/** The text of a step is shown only when the source kept it. */
export const retained = (row: Pick<SessionEvidenceRow, 'text_status'>) => row.text_status === 'captured' || row.text_status === 'truncated'

/** A step named by its kind and phase: "message · final answer". */
export const stepLabel = (row: Pick<SessionEvidenceRow, 'kind' | 'phase'>) =>
  [row.kind, row.phase].filter((part): part is string => !!part).map(part => part.replaceAll('_', ' ')).join(' · ')

/** Input and output tokens together; undefined when the step records neither. */
export function stepTokens(row: Pick<SessionEvidenceRow, 'input_tokens' | 'output_tokens'>) {
  const input = row.input_tokens ?? undefined
  const output = row.output_tokens ?? undefined
  return input == null && output == null ? undefined : (input ?? 0) + (output ?? 0)
}

/** The exact token counts of a step, for the hover text of its Tokens cell. */
export function tokenDetail(row: Pick<SessionEvidenceRow, 'input_tokens' | 'output_tokens'>) {
  if (stepTokens(row) == null) return undefined
  return `Input ${row.input_tokens == null ? 'not reported' : fmtNum(row.input_tokens)} · output ${row.output_tokens == null ? 'not reported' : fmtNum(row.output_tokens)} tokens`
}

export type StepRow = SessionEvidenceRow & { step: string; tokens?: number; preview: string }

/** Steps as table rows: kind and phase merged into one Step, the source left for its hover. */
export const stepRows = (rows: readonly SessionEvidenceRow[]): StepRow[] => rows.map(row => ({
  ...row, step: stepLabel(row), tokens: stepTokens(row), preview: retained(row) ? (row.text_preview || '—') : '—',
}))
