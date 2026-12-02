import { describe, expect, it } from 'vitest'
import { fmtCredits, parseJsonMaybe, v2Url } from '../src/data/v2'
import { healthPanels } from '../src/panels/health'
import { INSIGHT_VIEWS } from '../src/panels/insights/views'
import { overviewA } from '../src/panels/overview/a'

describe('Layout 15 v2 UI helpers and panel wiring', () => {
  it('builds clean query URLs omitting null/empty params', () => {
    expect(v2Url('/api/v2/overview', { since: 100, until: 200, node: '', tool: undefined })).toBe(
      '/api/v2/overview?since=100&until=200',
    )
    expect(v2Url('/api/v2/mv-health')).toBe('/api/v2/mv-health')
  })

  it('formats AIU credits from ai_credits or nano_aiu', () => {
    expect(fmtCredits(12.345)).toBe('12.35 AIU')
    expect(fmtCredits(null, 2_500_000_000)).toBe('2.50 AIU')
    expect(fmtCredits(null, null)).toBe('—')
  })

  it('parses JSON-encoded dynamic columns safely', () => {
    expect(parseJsonMaybe('["a","b"]')).toEqual(['a', 'b'])
    expect(parseJsonMaybe('{"ok":true}')).toEqual({ ok: true })
    expect(parseJsonMaybe('plain')).toBe('plain')
  })

  it('registers v2 panels in Overview, Insights, and Health', () => {
    expect(overviewA.some(p => p.id === 'v2Telemetry')).toBe(true)
    expect(INSIGHT_VIEWS.some(v => v.id === 'v2')).toBe(true)
    expect(healthPanels.some(p => p.id === 'schemaDrift')).toBe(true)
  })
})
