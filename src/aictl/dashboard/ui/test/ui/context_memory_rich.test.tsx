// @vitest-environment jsdom
import { createSignal, flush } from 'solid-js'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { setNodes } from '../../src/data/nodeNames'
import { overviewA } from '../../src/panels/overview/a'
import ContextMap from '../../src/panels/overview/ContextMap'
import Memory from '../../src/panels/overview/Memory'
import { installDom, key, mount } from './dom'
import { panel } from './overviewPanel'

beforeEach(installDom)
afterEach(() => { setNodes(null, []); flush() })
function harness(id: string, data: unknown, initial: string[] = [], scope: 'local' | 'fleet' = 'local') {
  const [projects, setProjects] = createSignal(initial)
  const { props, opened } = panel('inventory', { detail: () => ({ data, status: 'ready', error: null }), scope })
  return { props: { ...props, def: overviewA.find(p => p.id === id)!, ctx: { ...props.ctx,
    filters: () => ({ ...props.ctx.filters(), projects: projects() }) } }, opened, setProjects }
}
const button = (root: Element, start: string) => [...root.querySelectorAll('button')].find(b => b.textContent!.trim().startsWith(start))!
const click = (element: HTMLElement) => { expect(element).toBeTruthy(); element.click(); flush() }
const anchors = (root: Element) => [...root.querySelectorAll<HTMLElement>('[role="button"]')]
const search = (root: Element, value: string) => {
  const input = root.querySelector<HTMLInputElement>('input[type=search]')!
  input.value = value; input.dispatchEvent(new Event('input', { bubbles: true })); flush()
}

describe('Memory, rules & effective directives', () => {
  it('uses the reported scope, not the physical file location, for project and inheritance badges', () => {
    const inherited = { global: 'Global', user: 'User', managed: 'Managed', env: 'Env', 'parent-dir': 'Parent dir' }
    const local = { project: 'Project', 'repo-local': 'Repo local' }
    const directives = Object.keys({ ...inherited, ...local }).map(scope =>
      ({ scope, kind: 'config', name: scope, path: `/repo/${scope}`, in_project: scope !== 'user' }))
    const { props, setProjects } = harness('memory', { memory: { directives } })
    const { host, dispose } = mount(() => <Memory {...props} />)
    const badges = (scope: string) => {
      const row = anchors(host).find(a => a.getAttribute('aria-label') === `${scope === 'env' ? 'Inspect' : 'Open'} ${scope}`)!
      return [...row.children[2].children].map(el => el.textContent)
    }
    try {
      for (const [scope, label] of Object.entries({ ...inherited, ...local })) expect(badges(scope)).toEqual([label])
      setProjects(['/repo']); flush()
      for (const [scope, label] of Object.entries(inherited)) expect(badges(scope)).toEqual(['Inherited', label])
      for (const [scope, label] of Object.entries(local)) expect(badges(scope)).toEqual(['In project', label])
    } finally { dispose() }
  })

  it('audits a scoped rule and inherited file and environment settings; filters compose without losing file identity', () => {
    const now = Math.floor(Date.now() / 1000), rule = '/src/atlas/.github/rules/review.md', settings = '/profiles/settings.json'
    const directives = [
      { kind: 'rule', name: 'review.md', path: rule, project: 'atlas', scope: 'project', in_project: true,
        why: 'Project instruction directory.', summary: 'Check the review evidence.', tokens: 1234, lines: 27, mtime: now - 60 },
      { kind: 'model_pin', path: settings, scope: 'user', in_project: false, setting: 'model', value: 'sample-model',
        summary: 'model = sample-model', why: 'User configuration.', mtime: now - 9 * 86400 },
      { kind: 'restriction', scope: 'env', setting: 'EXAMPLE_ACCESS', value: 'read-only', in_project: false,
        why: 'Inherited from the launch environment.' },
      { kind: 'memory', project: 'birch', scope: 'project', path: '/src/birch/memory.md', in_project: false },
    ].map(row => ({ ...row, tool: 'test-cli' }))
    const { props, opened } = harness('memory', { memory: { directives, entries: [{ file: '/legacy.md' }], growth: [] } }, ['/src/atlas'])
    const { host, dispose } = mount(() => <Memory {...props} />)
    try {
      expect(button(host, 'All').textContent).toBe('All 3')
      expect(host.textContent).not.toMatch(/birch|legacy/)
      const ruleRow = anchors(host).find(a => a.textContent?.includes('Check the review evidence.'))!
      expect(ruleRow.textContent).toMatch(/In project.*Recent/)
      ruleRow.focus(); flush()
      const tip = host.querySelector<HTMLElement>('[role=tooltip][data-open]')!
      for (const detail of [rule, 'Project instruction directory.', '1,234', '27', 'test-cli']) expect(tip.textContent).toContain(detail)
      click(button(tip, 'Open file'))
      expect(opened).toEqual([{ type: 'file', path: rule, line: 1 }])
      click(button(host, 'Config & Model Pins'))
      expect(anchors(host)).toHaveLength(1)
      expect(anchors(host)[0].textContent).toMatch(/model = sample-model.*Inherited.*User.*—/)
      click(anchors(host)[0])
      expect(opened.at(-1)).toEqual({ type: 'file', path: settings, line: 1 })
      click(button(host, 'Recently changed'))
      expect(host.textContent).toContain('No directives match')
      expect(button(host, 'All').textContent).toBe('All 1')
      click(button(host, 'Recently changed')); click(button(host, 'All'))
      search(host, 'EXAMPLE_ACCESS')
      click(anchors(host)[0])
      expect(host.textContent).toContain('Environment variable')
      expect(host.textContent).toContain('read-only')
      expect(opened).toHaveLength(2)
    } finally { dispose() }
  })

  it('uses fallback per node, enriches matching entries once, and names nodes even after the shell numbers them', () => {
    setNodes('sample-a', ['sample-a', 'sample-b']); flush()
    const path = '/repo/AGENTS.md'
    const data = { node_scope: { kind: 'fleet' }, nodes: [
      { node_id: 'sample-a', memory: { directives: [{ kind: 'memory', path: '/repo/memory.md', summary: 'Keep build notes.' }],
        growth: [{ ts: 1, mem_tokens: 72 }] } },
      { node_id: 'sample-b', memory: { entries: [{ file: path, lines: 11, source_label: 'Instructions' }], growth: [{ ts: 1, mem_tokens: 33 }] },
        files: [{ tool: 'test-cli', files: [{ path, kind: 'instructions', tokens: 12 }, { path: '/repo/config.json', kind: 'other' },
          { path: '/repo/guide.txt' }, { path: '/repo/rules/check.md', kind: 'rules' }] }] },
    ] }
    const { props } = harness('memory', data, [], 'fleet'), { host, dispose } = mount(() => <Memory {...props} />)
    try {
      expect(button(host, 'All').textContent).toBe('All 5')
      expect(anchors(host).filter(a => a.textContent?.includes('AGENTS.md'))).toHaveLength(1)
      expect(button(host, 'Config & Model Pins').textContent).toContain('2')
      expect(button(host, 'Instructions & Rules').textContent).toContain('2')
      const growth = button(host, '▸ Growth trend')
      expect(growth.getAttribute('aria-expanded')).toBe('false')
      expect(growth.textContent).toMatch(/sample-a, sample-b/)
      expect(host.textContent).not.toMatch(/node \[\d/); expect(host.textContent).not.toContain('No profile')
      const row = anchors(host).find(a => a.textContent?.includes('AGENTS.md'))!
      row.focus(); flush()
      expect(host.querySelector('[data-open]')!.textContent).toMatch(/test-cli.*sample-b.*12.*11/)
    } finally { dispose() }
  })

  it('only opens a masked path when the same tool on the same node reported one matching file address', () => {
    const masked = '/home/<user>/settings.json', exact = '/home/example-a/settings.json'
    const data = { memory: { directives: [
      { kind: 'config', path: masked, tool: 'single' }, { kind: 'config', path: masked, tool: 'ambiguous' },
    ] }, files: [
      { tool: 'single', files: [{ path: exact }] },
      { tool: 'ambiguous', files: [{ path: exact }, { path: '/home/example-b/settings.json' }] },
    ] }
    const { props, opened } = harness('memory', data), { host, dispose } = mount(() => <Memory {...props} />)
    try {
      click(anchors(host).find(a => a.getAttribute('aria-label') === 'Open settings.json')!)
      expect(opened).toEqual([{ type: 'file', path: exact, line: 1 }])
      click(anchors(host).find(a => a.getAttribute('aria-label') === 'Inspect settings.json')!)
      expect(host.textContent).toContain('does not identify a unique file address')
      expect(host.textContent).not.toContain('example-a'); expect(opened).toHaveLength(1)
    } finally { dispose() }
  })
})

const file = (name: string, project: string, tokens: number, kind = 'instructions', policy = 'yes') => ({
  path: `/src/${project}/${name}`, name, project, tokens, kind, policy, scope: 'project', tool: 'test-cli',
})
describe('Context window map', () => {
  it('selects the largest project on arrival, keeps file segments proportional, and opens actual paths from segments, cards and chips', () => {
    const files = [file('skills/review/SKILL.md', 'atlas', 7000, 'skills', 'on-demand'), file('skills/test/SKILL.md', 'atlas', 3000, 'skills', 'on-demand'),
      file('AGENTS.md', 'birch', 110)]
    const rows = [{ ...files[0], files: 2, tokens: 10000 }, { ...files[2], files: 1 }]
    const data = { map: { rows, items: [{ kind: 'skills', project: 'atlas', name: 'review', tokens: 7000 }],
      policy: { yes: 110, 'on-demand': 10000, conditional: 0 } }, files: [{ tool: 'test-cli', files }] }
    const { props, opened, setProjects } = harness('ctxMap', data)
    const { host, dispose } = mount(() => <ContextMap {...props} />)
    try {
      expect(button(host, 'atlas').getAttribute('aria-pressed')).toBe('true')
      const track = host.querySelector('[aria-label="Skills token shares"]')!
      const [a, b] = anchors(track)
      expect(a.style.flexGrow).toBe('7000'); expect(b.style.flexGrow).toBe('3000')
      expect(a.style.background).not.toBe(b.style.background); expect(a.hasAttribute('title')).toBe(false)
      key(a, 'Enter')
      expect(opened.at(-1)).toEqual({ type: 'file', path: files[0].path, line: 1 })
      b.focus(); flush()
      const tip = host.querySelector<HTMLElement>('[role=tooltip][data-open]')!
      for (const detail of ['test/SKILL.md', files[1].path, 'On demand', '3,000', '30%']) expect(tip.textContent).toContain(detail)
      click(button(tip, 'Open file')); expect(opened.at(-1)).toEqual({ type: 'file', path: files[1].path, line: 1 })
      click(button(host, 'review/SKILL.md')); expect(opened.at(-1)).toEqual({ type: 'file', path: files[0].path, line: 1 })
      click(button(host, 'All projects'))
      expect(host.querySelectorAll('section')).toHaveLength(2)
      click(button(host, 'When loaded'))
      expect(host.querySelector('[aria-label="On demand token shares"]')).toBeTruthy()
      setProjects(['/src/birch']); flush()
      expect(button(host, 'birch').getAttribute('aria-pressed')).toBe('true')
      expect(host.textContent).not.toContain('review/SKILL.md')
      expect(host.textContent).toContain('AGENTS.md')
    } finally { dispose() }
  })

  it('uses the full file list when supplied, keeps less common projects reachable and labels missing legacy paths', () => {
    const files = [...Array.from({ length: 10 }, (_, i) => file(`r${i}.md`, 'large', 100 - i)),
      ...Array.from({ length: 11 }, (_, i) => file('notes.txt', `other-${i}`, 12 - i))]
    const rows = [{ ...files[0], tokens: 975, files: 11 }, ...files.slice(10).map(f => ({ ...f, files: 1 }))]
    const data = { map: { rows, files, items: [] }, files: [{ tool: 'test-cli', files: [files[0]] }] }
    const { props, opened } = harness('ctxMap', data), { host, dispose } = mount(() => <ContextMap {...props} />)
    try {
      const group = host.querySelector('section')!
      expect(anchors(group)).toHaveLength(10)
      expect(group.textContent).toContain('1 file without individual paths in this report · 20 tokens')
      expect(group.textContent).not.toContain('r9.md ·')
      click(button(group, '+2 more')); click(button(group, 'r9.md'))
      expect(opened.at(-1)).toEqual({ type: 'file', path: files[9].path, line: 1 })
      const select = host.querySelector('select')!
      expect(select.options).toHaveLength(3)
      select.value = select.options[2].value; select.dispatchEvent(new Event('change', { bubbles: true })); flush()
      expect(anchors(host)).toHaveLength(1); expect(host.textContent).toContain('notes.txt')
    } finally { dispose() }
  })

  it('joins path-bearing items to inventory without mistaking missing metadata or a non-sent setting for zero tokens', () => {
    const first = file('AGENTS.md', 'atlas', 260)
    const setting = file('model.json', 'atlas', 90, 'config', 'no')
    const data = { map: { rows: [{ ...first, files: 1 }],
      items: [{ path: first.path, project: first.project, kind: first.kind, tokens: first.tokens }, { ...setting }] },
      files: [{ tool: 'test-cli', files: [first] }] }
    const { props } = harness('ctxMap', data), { host, dispose } = mount(() => <ContextMap {...props} />)
    try {
      expect(button(host, 'atlas').textContent).toContain('350')
      expect(host.querySelector('[aria-label="Estimated tokens by load policy"]')?.textContent).toContain('Not sent90')
      const segment = anchors(host.querySelector('[aria-label="Instructions token shares"]')!)[0]
      segment.focus(); flush()
      expect(host.querySelector('[data-open]')!.textContent).toContain('Always loaded')
      expect(anchors(host.querySelector('[aria-label="Config token shares"]')!)).toHaveLength(1)
    } finally { dispose() }
  })

  it('resolves a selected project from its actual paths when an older map labels them all (root)', () => {
    const files = [file('AGENTS.md', 'atlas', 36), file('notes.md', 'atlas-extra', 81)].map(f => ({ ...f, project: '(root)' }))
    const { props } = harness('ctxMap', { map: { rows: [{ ...files[0], files: 2, tokens: 117 }] },
      files: [{ tool: 'test-cli', files }] }, ['/src/atlas'])
    const { host, dispose } = mount(() => <ContextMap {...props} />)
    try {
      expect(button(host, 'atlas').getAttribute('aria-pressed')).toBe('true')
      expect(anchors(host)).toHaveLength(1); expect(anchors(host)[0].getAttribute('aria-label')).toBe('Open AGENTS.md · 36 tokens')
      expect(host.textContent).not.toContain('notes.md')
    } finally { dispose() }
  })
})
