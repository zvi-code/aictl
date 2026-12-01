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

const TEXT_STATUS: Record<string, string> = {
  captured: 'kept', truncated: 'kept, cut short', expired: 'expired: older than the text retention',
  withheld: 'not kept: the capture mode keeps no text', not_reported: 'not reported by the source',
}

/** What became of a step's text, in words: the stored value ("not_reported") is a code. */
export const textStatus = (status?: string | null) => status ? TEXT_STATUS[status] ?? status.replaceAll('_', ' ') : 'not reported'

/** The tool a step called: its name when the step is a tool call or its result, none for a message, a round or a
 * context step (whose name is a kind of step, not a tool). */
export const stepTool = (row: Pick<SessionEvidenceRow, 'kind' | 'name'>) => /tool/i.test(row.kind) && row.name ? row.name : undefined

export type StepRow = SessionEvidenceRow & { step: string; tokens?: number; preview: string; called_tool?: string; text_words: string }

/** Steps as table rows: kind and phase merged into one Step, the source left for its hover. */
export const stepRows = (rows: readonly SessionEvidenceRow[]): StepRow[] => rows.map(row => ({
  ...row, step: stepLabel(row), tokens: stepTokens(row), preview: retained(row) ? (row.text_preview || '—') : '—',
  called_tool: stepTool(row), text_words: textStatus(row.text_status),
}))
