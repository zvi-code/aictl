import { describe, expect, it } from 'vitest'
import { FINDER_FRESH_S, readAtOf } from '../src/panels/overview/sessionFinder'

// The fleet finder's answer is reused while fresh and stands in, older, while it is read again (scoped_history
// reused_search). A list the reader cannot date would read as now.
describe('FND-AGE · the Sessions panel says when an older answer was read', () => {
  it('says nothing of a fresh answer, and the time of one older than the server keeps fresh', () => {
    expect(readAtOf(1000, 1000 + FINDER_FRESH_S)).toBeUndefined()
    expect(readAtOf(1000, 1000 + FINDER_FRESH_S + 1)).toBe(1000)
    expect(readAtOf(undefined, 5000)).toBeUndefined()
  })
})
