// @vitest-environment jsdom
import { createSignal, flush } from 'solid-js'
import { beforeEach, expect, it, vi } from 'vitest'
import { overviewA } from '../../src/panels/overview/a'
import { FieldRail } from '../../src/panels/kinds/Stats'
import Memory from '../../src/panels/overview/Memory'
import { Inventory } from '../../src/panels/overview/b/Context'
import { MemoryFiles } from '../../src/panels/overview/b/History'
import Sessions from '../../src/panels/overview/Sessions'
import { installDom, layoutHeaders, mount } from './dom'
import { panel } from './overviewPanel'

beforeEach(() => { installDom(); layoutHeaders() })
const def = (id: string) => overviewA.find(item => item.id === id)!

it('preserves exact numbers and distinguishes zero from unavailable on focus as a report changes', () => {
  const { props } = panel('loops', {})
  const [values, set] = createSignal({ tokens: 2_126_659_052, calls: 0, cost_usd: null as number | null })
  const columns = ['tokens', 'calls', 'cost_usd'].map(path => ({ path, label: path }))
  const { host, dispose } = mount(() => <FieldRail ctx={props.ctx} columns={columns} value={values()} />)
  expect(host.querySelector('dd')?.textContent).toBe('2.13 B')
  expect(host.textContent).toContain('1 field unavailable · 1 at zero')
  const metric = host.querySelector<HTMLElement>('[aria-label="tokens"]')!
  metric.focus(); flush()
  expect(host.querySelector('[role="tooltip"][data-open]')?.textContent).toContain('2,126,659,052')
  set({ tokens: 1, calls: 3, cost_usd: .75 }); flush()
  expect(host.textContent).not.toContain('at zero')
  expect(host.textContent).toContain('$0.75')
  dispose()
})

it('shows only one pending state while both memory views await their shared response', () => {
  const { props } = panel('inventory', { detail: () => ({ status: 'loading', data: undefined, error: null }) })
  const { host, dispose } = mount(() => <Memory {...props} def={def('memory')} />)
  expect(host.querySelectorAll('[data-status="loading"]')).toHaveLength(1)
  dispose()
})

it('distinguishes skill and repository instruction rows without changing the file that opens', async () => {
  const paths = ['D:\\one\\.github\\copilot-instructions.md', '/two/.github/copilot-instructions.md', '/tools/skills/review/SKILL.md']
  const files = paths.map(path => ({ path, file: path, name: path.split(/[\\/]/).at(-1), tokens: 10, source: 'repo', profile: 'default' }))
  const data = { files: [{ tool: 'cli', files, count: 3 }], memory: { entries: files, growth: [] } }
  const { props, opened } = panel('inventory', { detail: () => ({ status: 'ready', data, error: null }) })
  const inventory = mount(() => <Inventory {...props} />)
  const memory = mount(() => <Memory {...props} def={def('memory')} />)
  const listed = panel('memfiles', { reads: [{ state: 'ready', value: files.map(f => ({ ...f, declared_for: 'cli' })) }] })
  const records = mount(() => <MemoryFiles {...listed.props} />)
  try {
    await vi.dynamicImportSettled(); flush()
    for (const label of ['one/.github/copilot-instructions.md', 'two/.github/copilot-instructions.md', 'review/SKILL.md']) {
      expect(inventory.host.textContent).toContain(label)
      expect(memory.host.textContent).toContain(label)
      expect(records.host.querySelector('table')?.textContent).toContain(label)
    }
    ;[...inventory.host.querySelectorAll<HTMLButtonElement>('td button')].find(b => b.textContent === 'Open review/SKILL.md')!.click()
    expect(opened).toEqual([{ type: 'file', path: paths[2], line: 1 }])
  } finally { inventory.dispose(); memory.dispose(); records.dispose() }
})

it('shows eight finder columns, preserves full session evidence and opens Flow using the full key', () => {
  const project = 'C:\\work\\repositories\\example', source = 'C:\\data\\sessions\\entry.json'
  const row = { id: 'full-open-key', session_id: '1234567890123456', title: 'Review retries', title_source: 'prompt',
    tool: 'CLI', project, model: 'long-model-name', tokens: 2_009_123_456, cost_usd: 2,
    status: 'inferred', status_evidence: 'Ended after inactivity', started_at: 100, last_activity_at: 199, ended_at: 200,
    duration: 100, tool_calls: 8, prompts: 2, import: { source_file: source }, openable: true }
  const { props } = panel('loops', { detail: () => ({ status: 'ready', error: null, data: { rows: [row], total: 1 } }) })
  const openAgent = vi.fn()
  const { host, dispose } = mount(() => <Sessions {...props} def={def('sessionsT')} params={{}} ctx={{ ...props.ctx, openAgent }} />)
  expect(Array.from(host.querySelectorAll('thead th')).map(th => th.getAttribute('data-col'))).toEqual([
    'title', 'status', 'project', 'model', 'tokens', 'cost_usd', 'tool_calls', 'last_activity_at',
  ])
  expect(host.querySelector('[data-col="project"] [role="group"]')?.textContent).toBe('example')
  expect(host.querySelector('[data-col="tokens"] [role="group"]')?.textContent).toBe('2.01 B')
  const button = host.querySelector<HTMLButtonElement>('[aria-label="Open Review retries"]')!
  button.focus(); flush()
  const hover = host.querySelector('[role="tooltip"][data-open]')?.textContent
  for (const fact of [project, source, 'First prompt', '2,009,123,456', '1970-01-01T00:01:40.000Z', 'Ended after inactivity']) expect(hover).toContain(fact)
  button.click(); expect(openAgent).toHaveBeenCalledWith(row.id, 'flow')
  dispose()
})
