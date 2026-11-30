import { describe, expect, it } from 'vitest'
import type { DetailAgent } from '../src/data/contract.gen'
import { instructionFiles, kindOf, loadMoments, nameOf, placeOf } from '../src/drawer/instructionFiles'
import { filesLead } from '../src/drawer/tabs/Instructions'

const root = '/Users/me/repo'
const detail = {
  agent: { started_at: 1000, ended_at: 2000 },
  skills: [{ name: 'work-list', uses: 3, agents: 1, started_by: null, first_ts: 1100, last_ts: 1900 }],
  context_files: {
    git_root: root, read: true, source: 'kusto', total: 4,
    files: [
      { name: 'copilot-instructions.md', path: `${root}/.github/copilot-instructions.md`, loaded: true },
      { name: 'docs-lead.agent.md', path: `${root}/.github/agents/docs-lead.agent.md`, loaded: true },
      { name: 'docs-writer.agent.md', path: `${root}/.github/agents/docs-writer.agent.md`, loaded: false },
      { name: 'SKILL.md', path: `${root}/.github/skills/work-list/SKILL.md`, loaded: true },
    ],
    loaded: [
      { how: 'custom_agent', name: 'docs-lead.agent.md', path: `${root}/.github/agents/docs-lead.agent.md`, ts: 1500, detail: '' },
      { how: 'system_prompt', name: 'docs-lead.agent.md', path: `${root}/.github/agents/docs-lead.agent.md`, ts: 1500, detail: '40 of 40 lines' },
      { how: 'system_prompt', name: 'copilot-instructions.md', path: `${root}/.github/copilot-instructions.md`, ts: 1000, detail: '12 of 12 lines' },
      { how: 'skill', name: 'SKILL.md', path: `${root}/.github/skills/work-list/SKILL.md`, ts: 1200, detail: '' },
    ],
  },
  context: { breakdown: { parts: [{ key: 'system_prompt', tokens: 11035, items: [
    { name: 'copilot-instructions.md', path: `${root}/.github/copilot-instructions.md`, tokens: 1143, estimated: true },
    { name: 'docs-lead.agent.md', path: `${root}\\.github\\agents\\docs-lead.agent.md`.replaceAll('\\', '/'), tokens: 991, estimated: true },
    { name: 'tools', tokens: 3016, estimated: true },
  ] }] } },
} as unknown as DetailAgent

describe('INSTR · the files that steer an agent', () => {
  it('knows a file by what it is and by the name a reader uses for it', () => {
    expect(kindOf('C:\\r\\.github\\skills\\bond-tester\\SKILL.md')).toBe('skill')
    expect(nameOf('C:\\r\\.github\\skills\\bond-tester\\SKILL.md')).toBe('bond-tester')
    expect(kindOf('/r/.github/agents/kusto-contract-reviewer.agent.md')).toBe('agent')
    expect(nameOf('/r/.github/agents/kusto-contract-reviewer.agent.md')).toBe('kusto-contract-reviewer')
    expect(kindOf('/r/.github/instructions/search-tooling.instructions.md')).toBe('instructions')
    expect(kindOf('/r/CLAUDE.md')).toBe('instructions')
    expect(kindOf('/r/.github/prompts/review.prompt.md')).toBe('prompt')
    expect(placeOf('/Users/me/repo/.github/x.md', root)).toEqual({ scope: 'repository', folder: '.github/' })
    expect(placeOf('/Users/me/.copilot/copilot-instructions.md', root)).toEqual({ scope: 'user', folder: '~/.copilot/' })
    expect(placeOf('C:\\Users\\me\\.agents\\skills\\x\\SKILL.md')).toEqual({ scope: 'user', folder: '~/.agents/skills/x/' })
  })

  it('lists each file once, with its loads, lines, uses and tokens in the last request', () => {
    const { files, span, systemTokens } = instructionFiles(detail)
    expect(files.map(file => `${file.kind}:${file.name}`)).toEqual(['instructions:copilot-instructions.md', 'agent:docs-lead',
      'agent:docs-writer', 'skill:work-list'])
    const lead = files.find(file => file.name === 'docs-lead')!
    // One file loaded two ways is one row with two loads, not two rows.
    expect(lead.loads.map(load => load.how)).toEqual(['custom_agent', 'system_prompt'])
    // ...at one moment: one load to the reader, with both ways marked.
    expect(loadMoments(lead.loads)).toEqual([1500])
    expect(lead).toMatchObject({ tokens: 991, estimated: true, lines: 40, scope: 'repository', folder: '.github/agents/' })
    expect(files.find(file => file.name === 'docs-writer')!.loads).toEqual([])
    expect(files.find(file => file.name === 'work-list')!.uses).toBe(3)
    expect(span).toEqual([1000, 2000])
    expect(systemTokens).toBe(11035)
    expect(filesLead(files, systemTokens)).toEqual({
      kinds: '1 instruction file, 2 custom agents, 1 skill',
      loaded: '3 of 4 loaded, 4 loads in all',
      tokens: "2,134 of the 11,035 tokens of the last request's system prompt",
    })
  })
})
