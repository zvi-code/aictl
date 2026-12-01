import { describe, expect, it } from 'vitest'
import { requestTotal } from '../src/panels/overview/usageOptions'

describe('BRD-10 · the requests chart and its ratios count one measure', () => {
  it('takes the ratios from the model requests the groups draw, not from the messages of every role', () => {
    // The chart summed 129,983 model requests while its ratios divided by 307 k messages.
    const split = { model: { requests: [
      { key: 'claude-opus-5-5', values: [100, 200, null] },
      { key: null, other: 3, values: [5, null, 7] },
    ] } }
    expect(requestTotal(split)).toBe(312)
    expect(requestTotal({ model: { requests: [] } })).toBeUndefined()
    expect(requestTotal(undefined)).toBeUndefined()
  })
})
