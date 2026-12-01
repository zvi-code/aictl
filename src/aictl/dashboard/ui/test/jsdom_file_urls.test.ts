import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// offline_drawer_keys.test.ts read its fixture with readFileSync(new URL(..., import.meta.url)): under jsdom the global
// URL is jsdom's, and node:fs refused it ("The URL must be of scheme file"), so the suite failed to load at all.
const root = dirname(fileURLToPath(import.meta.url))
const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true })
  .flatMap(entry => entry.isDirectory() ? files(join(dir, entry.name)) : /\.test\.tsx?$/.test(entry.name) ? [join(dir, entry.name)] : [])

describe('jsdom tests read files by path', () => {
  it('no jsdom test builds a file URL from import.meta.url', () => {
    const offending = files(root).filter(file => {
      const text = readFileSync(file, 'utf8')
      return /^\/\/ @vitest-environment jsdom$/m.test(text) &&/new URL\([^)]*import\.meta\.url\)/.test(text)
    })
    expect(offending).toEqual([])
  })
})
