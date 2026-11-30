// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest'
import { flush } from 'solid-js'
import type { DetailAgent } from '../../src/data/contract.gen'
import Commits, { commitFiles } from '../../src/drawer/tabs/Commits'
import { cell, harness, headers } from './drawer_harness'
import { bodyRows, installDom, layoutHeaders, mount } from './dom'

beforeEach(() => { installDom(); layoutHeaders() })

const commit = (sha: string, extra: object = {}) => ({ sha, short_sha: sha.slice(0, 7), subject: `Change ${sha}`, author_name: 'Ada', ts: 1000, prs: [], ...extra })
const detail = (extra: object) => ({ git: { branch: 'main', commit: null, commits_in_session: 0 }, prs_note: null, files: [], ...extra }) as unknown as Partial<DetailAgent>

describe('CMT-UI · Commits tab', () => {
  it('says in one line that nothing was committed and how many files changed, which opens the Changes tab', () => {
    const { tab, opened } = harness({}, { detail: detail({ commits: [], files: [{ path: '/a' }, { path: '/b' }],
      prs_note: 'Pull request links are not stored in queryable history' }) })
    const { host, dispose } = mount(() => <Commits {...tab} />)
    expect(host.querySelector('p')?.textContent).toBe('No commits during this session; 2 files changed, not committed.')
    expect(host.querySelectorAll('dl').length).toBe(0)
    expect(host.textContent).not.toContain('Pull request links')
    ;(host.querySelector('p button') as HTMLElement).click()
    expect(opened).toEqual([{ type: 'agent', id: 'sess-1', tab: 'changes' }])
    dispose()
  })

  it('opens a commit from its short SHA, drops the author every commit shares, and lists its files, each opening the file drawer', () => {
    const { tab, opened } = harness({}, { detail: detail({ commits: [commit('1234567890', { files: ['/repo/a.py', { path: '/repo/b.py' }] }), commit('abcdef0123', { ts: 2000 })] }) })
    const { host, dispose } = mount(() => <Commits {...tab} />)
    expect(headers(host)).toEqual(['short_sha', 'ts', 'subject'])
    expect(host.textContent).toContain('Every commit: Author Ada')
    const [first] = bodyRows(host)
    expect(cell(first, 'short_sha')?.getAttribute('title')).toBe('1234567890')
    ;(cell(first, 'short_sha')?.querySelector('button') as HTMLElement).click()
    flush()
    const files = Array.from(host.querySelectorAll('[aria-label="Files of this commit"] button')) as HTMLElement[]
    expect(files.map(file => file.textContent)).toEqual(['/repo/a.py', '/repo/b.py'])
    files[1].click()
    expect(opened).toEqual([{ type: 'file', path: '/repo/b.py' }])
    dispose()
  })

  it('says when the source does not name a commit\'s files', () => {
    const { tab } = harness({}, { detail: detail({ commits: [commit('1234567890')] }) })
    const { host, dispose } = mount(() => <Commits {...tab} />)
    ;(cell(bodyRows(host)[0], 'short_sha')?.querySelector('button') as HTMLElement).click()
    flush()
    expect(host.textContent).toContain('The files of this commit are not available from this source.')
    expect(commitFiles(undefined)).toEqual([])
    dispose()
  })
})
