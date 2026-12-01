// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { errorParts } from '../../src/ui/errorParts'
import { PanelState } from '../../src/ui/PanelState'
import { installDom, mount } from './dom'

const KUSTO = 'Could not read node health. History is not used as a substitute. Kusto view nodes.reports failed: '
  + 'KustoServiceError: (KustoServiceError) Request timed out after 00:00:15. Activity id: 1234, partial failure on '
  + 'the cluster with a long description of every step that the client tried (client request ID: aictl.nodes.reports;9f1c)'

beforeEach(() => { installDom() })

// The Health overview showed the whole Kusto client message with its request ID as the panel's text, so it ran under
// the panel's corner buttons. A store error now reads as which read failed and how; the rest is one step away.
describe('a read error in a panel', () => {
  it('is said in a few words, with the full text and the client request ID kept', () => {
    expect(errorParts(KUSTO)).toEqual({
      summary: 'Could not read node health. History is not used as a substitute. The nodes.reports read failed (timed out).',
      full: KUSTO, requestId: 'aictl.nodes.reports;9f1c',
    })
    expect(errorParts('Error: Kusto view x.y failed: HTTP 503 Service Unavailable (client request ID: r1)').summary)
      .toBe('The x.y read failed (HTTP 503).')
    expect(errorParts('Could not read the file.')).toEqual({ summary: 'Could not read the file.', full: 'Could not read the file.', requestId: undefined })
    const long = `First sentence of a long message. ${'word '.repeat(60)}`
    expect(errorParts(long).summary).toBe('First sentence of a long message…')
  })

  it('shows the summary, the full text on hover, and the request ID and full text in an expand', () => {
    const { host, dispose } = mount(() => <PanelState state="error" message={KUSTO} />)
    const alert = host.querySelector('[role="alert"]')!
    expect(alert.textContent).toBe('Could not read node health. History is not used as a substitute. The nodes.reports read failed (timed out).')
    expect(alert.getAttribute('title')).toBe(KUSTO)
    const more = host.querySelector('details')!
    expect(more.querySelector('summary')!.textContent).toBe('Full error and request ID')
    expect(more.textContent).toContain('Client request ID: aictl.nodes.reports;9f1c')
    expect(more.textContent).toContain('partial failure on the cluster')
    dispose()
    const short = mount(() => <PanelState state="error" message="Could not read the file." />)
    expect(short.host.querySelector('details')).toBeNull()
    short.dispose()
  })

  it('keeps clear of the corner buttons of its box', () => {
    const css = readFileSync(resolve(__dirname, '../../src/ui/Box.module.css'), 'utf8')
    expect(css).toMatch(/\.controls\[data-corner\] ~ \[data-status\][^{]*\{[^}]*padding-inline-end/)
  })
})
