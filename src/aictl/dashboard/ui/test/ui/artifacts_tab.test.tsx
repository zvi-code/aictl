// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest'
import { flush } from 'solid-js'
import type { DetailAgent } from '../../src/data/contract.gen'
import Artifacts from '../../src/drawer/tabs/Artifacts'
import { cell, failure, harness, headers } from './drawer_harness'
import { bodyRows, installDom, layoutHeaders, mount } from './dom'

beforeEach(() => { installDom(); layoutHeaders() })

const row = (extra: object) => ({ path: '/home/u/.copilot/session-state/s1/plan.md', name: 'plan.md', ext: 'md', kind: 'session-folder',
  folder: '', size_bytes: 2048, mtime: 1000, exists: null, writes: 0, first_ts: null, last_ts: null, viewable: true, source: 'kusto.queryable', ...extra })
const detail = (artifacts: object[], total = artifacts.length) => ({ artifacts, artifacts_total: total, artifacts_bytes: 4096 }) as unknown as Partial<DetailAgent>
const button = (host: Element, name: string) => Array.from(host.querySelectorAll('button')).find(b => b.textContent === name) as HTMLElement | undefined
const nameButton = (host: Element, name: string) => Array.from(host.querySelectorAll('td[data-col="name"] button')).find(b => b.textContent === name) as HTMLElement

const two = () => [row({}), row({ path: '/home/u/s1/policies/a.json', name: 'a.json', ext: 'json', folder: 'policies', size_bytes: 6144, mtime: 2000 })]

describe('ART-UI · Artifacts tab', () => {
  it('opens a file from its name, with the path on hover, and has no Actions column', () => {
    const { tab } = harness({}, { detail: detail(two()) })
    const { host, dispose } = mount(() => <Artifacts {...tab} />)
    const [first] = bodyRows(host)
    expect(cell(first, 'name')?.getAttribute('title')).toBe('/home/u/.copilot/session-state/s1/plan.md')
    expect(cell(first, 'name')?.querySelector('button')?.getAttribute('aria-label')).toBe('Inspect plan.md')
    expect(headers(host)).not.toContain('@actions')
    expect(headers(host)).not.toContain('path')
    expect(cell(first, 'size_bytes')?.textContent).toBe('2.05 KB')
    dispose()
  })

  it('states a value every row holds once, instead of a column, and drops Missing while nothing was checked', () => {
    const { tab } = harness({}, { detail: detail(two()) })
    const { host, dispose } = mount(() => <Artifacts {...tab} />)
    for (const column of ['kind', 'exists_label', 'source', 'viewable_label', 'writes', 'first_ts']) expect(headers(host)).not.toContain(column)
    expect(headers(host)).toEqual(expect.arrayContaining(['name', 'folder_label', 'ext', 'size_bytes', 'mtime']))
    const shared = host.textContent ?? ''
    expect(shared).toContain('Every listed artifact: Kind session-folder')
    expect(shared).toContain('Exists not checked')
    expect(shared).toContain('Viewable yes')
    expect(Array.from(host.querySelectorAll('dt')).map(dt => dt.textContent)).not.toContain('Missing')
    dispose()
  })

  it('groups the listed rows by folder, says how many of the index are listed, and filters the list to a folder', () => {
    const { tab } = harness({}, { detail: detail(two(), 4789) })
    const { host, dispose } = mount(() => <Artifacts {...tab} />)
    expect(host.textContent).toContain('Folders · 2 listed of 4,789')
    expect(host.querySelector('label')?.textContent).toBe('Filter the 2 listed')
    const folders = Array.from(host.querySelectorAll('[aria-label="Listed artifacts by folder"] tbody tr'))
      .map(tr => Array.from(tr.querySelectorAll('td')).slice(0, 3).map(td => td.textContent))
    expect(folders).toEqual([['policies', '1', '6.14 KB · 75%'], ['Top level', '1', '2.05 KB · 25%']])
    button(host, 'policies')!.click()
    flush()
    expect(bodyRows(host).map(tr => cell(tr, 'name')?.textContent)).toEqual(['a.json'])
    dispose()
  })

  it('reads a file the index calls viewable, on this machine, and shows the error when it cannot', () => {
    const { tab, asked } = harness({ '/api/file': failure('File not readable') }, { detail: detail([row({})]) })
    const { host, dispose } = mount(() => <Artifacts {...tab} />)
    nameButton(host, 'plan.md').click()
    flush()
    expect(asked).toEqual([`/api/file?path=${encodeURIComponent('/home/u/.copilot/session-state/s1/plan.md')}`])
    expect(host.textContent).toContain('Could not load this: File not readable')
    dispose()
  })

  it('does not offer Inspect for a file the index calls not viewable or missing: its name opens the file drawer', () => {
    const { tab, asked, opened } = harness({}, { detail: detail([row({ viewable: false }), row({ path: '/x/gone.txt', name: 'gone.txt', exists: false })]) })
    const { host, dispose } = mount(() => <Artifacts {...tab} />)
    expect(host.querySelector('button[aria-label^="Inspect"]')).toBeNull()
    nameButton(host, 'plan.md').click()
    nameButton(host, 'gone.txt').click()
    flush()
    expect(asked).toEqual([])
    expect(opened).toEqual([{ type: 'file', path: '/home/u/.copilot/session-state/s1/plan.md' }, { type: 'file', path: '/x/gone.txt' }])
    expect(Array.from(host.querySelectorAll('dt')).map(dt => dt.textContent)).toContain('Missing')
    dispose()
  })
})
