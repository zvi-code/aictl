import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { callDetail, detailText, toolDetailLabel, type StoredCall } from '../src/design/format'
import { programOf, SHELL_TOOLS } from '../src/drawer/shellCommand'

// The cases the Python rule (test_tool_detail.py), the KQL function call_detail and this module all pass.
const cases = JSON.parse(readFileSync(new URL('../../../../../test/tool_detail_cases.json', import.meta.url), 'utf8')) as {
  commands: { command: string; program: string | null }[]
  calls: { row: StoredCall; kind: string; detail: string; label: string }[]
}

describe('the detail of a tool call', () => {
  it.each(cases.commands)('a command names the program it ran: $command', ({ command, program }) => {
    expect(programOf(command)?.program ?? null).toBe(program)
  })

  it.each(cases.calls)('a stored call reads $label', ({ row, kind, detail, label }) => {
    expect(callDetail(row)).toEqual({ kind, detail })
    expect(toolDetailLabel(row.tool_name, kind, detail)).toBe(label)
  })

  it('names a group with no detail by what is missing', () => {
    expect(detailText('program', '')).toBe('no command recorded')
    expect(detailText('', '')).toBe('other calls')
    expect(detailText('agent', 'explore')).toBe('explore')
  })

  it('reads the shell tools by the same list as the store', () => {
    const python = readFileSync(new URL('../../../tool_targets.py', import.meta.url), 'utf8')
    const listed = /SHELL_TOOLS = frozenset\(\{([^}]*)\}\)/.exec(python)?.[1] ?? ''
    expect(new Set([...listed.matchAll(/"([^"]+)"/g)].map(match => match[1]))).toEqual(SHELL_TOOLS)
  })
})
