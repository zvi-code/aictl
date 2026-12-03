import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { drawerStack } from '../src/drawer/navigation'
import { drawerPatch } from '../src/shell/viewState'
import { mergeSearch } from '../src/data/urlState'
import { configDrawerNode, configDrawerPatch, configTab, shellRedirect } from '../src/settings/config/navigation'

// A fresh load of "/" opened the running session's Flow without writing ?agent= to the URL, so the
// address did not say what was on screen and a reload or a shared link showed something else.
describe('SHL-URL-10 · the URL is the one record of an open drawer', () => {
  const shell = readFileSync(join(__dirname, '../src/shell/Shell.tsx'), 'utf8')

  it('opens, changes and closes drawers only through the function that writes the URL', () => {
    const calls = [...shell.matchAll(/setStack\(([^\n]*)\)\n/g)].map(match => match[1])
    // showDrawers sets the stack and writes the URL; the other calls clear the drawers with the
    // drawer parameters, or read the stack back from the URL.
    expect(calls.sort()).toEqual([
      '[]', '[]', 'drawerStack(location.search, history.state)', 'entry ? [entry] : []', 'next',
    ])
    const writer = shell.match(/const showDrawers = [^\n]*\n {4}setStack\(next\)\n {4}go\(nextAddress\(configDrawerPatch\(search\(\), next\.at\(-1\)\)\), replace, next\)/)
    expect(writer).not.toBeNull()
  })

  it('preserves the configuration tab across drawer navigation and scopes published records to their node', () => {
    const from = '?screen=settings&scope=local&tab=agents'
    const agent = { type: 'agent' as const, id: '["node-b","run"]', tab: 'thinking' }
    const url = mergeSearch(from, configDrawerPatch(from, agent))
    expect(configTab(url)).toBe('agents')
    expect(configDrawerNode(url, [agent])).toBe('node-b')
    expect(drawerStack(url, null)[0]).toMatchObject(agent)
    expect(mergeSearch(url, configDrawerPatch(url))).toBe(from)
    expect(shellRedirect(from)).toBeNull()
    expect(configTab('?screen=settings&pivot=findings')).toBe('editor')
  })

  it('reads back the landing drawer from the address it writes', () => {
    const landing = { type: 'agent' as const, id: 'b9ab60d9-fc0b-43af-80d8-7f447a913e92', tab: 'flow' }
    const search = mergeSearch('', drawerPatch(landing))
    expect(new URLSearchParams(search).get('agent')).toBe(landing.id)
    expect(drawerStack(search, null)).toEqual([{ ...landing, initialPrompts: false, initialSkills: false }])
    expect(mergeSearch(search, drawerPatch(undefined))).toBe('')
  })

  it('keeps a tool drawer to one group of its calls in the address, an empty detail included', () => {
    for (const group of [{ kind: 'program', detail: 'git' }, { kind: 'program', detail: '' }, { kind: '*', detail: 'a:b' }]) {
      const search = mergeSearch('', drawerPatch({ type: 'tool', name: 'Bash', group }))
      expect(drawerStack(search, null)).toEqual([{ type: 'tool', name: 'Bash', group }])
    }
    expect(drawerStack(mergeSearch('', drawerPatch({ type: 'tool', name: 'Bash' })), null)).toEqual([{ type: 'tool', name: 'Bash' }])
  })
})
