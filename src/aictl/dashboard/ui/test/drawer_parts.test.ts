import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// The OTel tab showed "Not available from this source" for every session after the drawer began reading one part of
// the detail per tab: a tab whose component reads the detail but has no part in DETAIL_PART reads nothing at all.
const drawer = join(dirname(fileURLToPath(import.meta.url)), '../src/drawer')
const source = readFileSync(join(drawer, 'DrawerView.tsx'), 'utf8')
const tabs = [...source.matchAll(/\['(\w+)', '[^']*', lazy\(\(\) => import\('\.\/tabs\/(\w+)'\)\)\]/g)]
  .map(([, id, file]) => ({ id, file }))
const block = /export const DETAIL_PART[^=]*= \{([^}]*)\}/.exec(source)?.[1] ?? ''
const mapped = new Set([...block.matchAll(/(\w+): '\w+'/g)].map(match => match[1]))

describe('DRW-PART-01 · Every tab that shows the session detail reads a part of it', () => {
  it('finds the tabs and the part map', () => {
    expect(tabs.length).toBeGreaterThan(15)
    expect(mapped.size).toBeGreaterThan(10)
  })

  it.each(tabs)('$id', ({ id, file }) => {
    const code = readFileSync(join(drawer, 'tabs', `${file}.tsx`), 'utf8')
    if (/\bprops\.detail\b/.test(code)) expect(mapped.has(id), `${id} reads props.detail but has no DETAIL_PART`).toBe(true)
  })
})
