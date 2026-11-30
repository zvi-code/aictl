// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest'
import { NoSession, Resource, SessionReading } from '../../src/drawer/shared'
import type { DetailResource } from '../../src/panels/types'
import { installDom, mount } from './dom'

// A read that has not started: the tab needs the session's id and none is known yet.
const none = Object.assign(() => undefined, { retry() {} }) as unknown as DetailResource<{ n: number }>

beforeEach(() => installDom())

describe('DRW-READING · a tab waiting for the session says it is loading, not that the data is missing', () => {
  it('shows loading while the session is read, and the reason it is unavailable once it is known to have none', () => {
    const reading = mount(() => <SessionReading value={() => true}>
      <Resource read={none} unavailable="This agent has no recorded session to check.">{() => <p>data</p>}</Resource>
      <NoSession message="A native session ID is not available from this source." />
    </SessionReading>)
    expect(reading.host.textContent).toContain('Loading…')
    expect(reading.host.textContent).not.toContain('no recorded session')
    expect(reading.host.textContent).not.toContain('not available')
    reading.dispose()

    const known = mount(() => <SessionReading value={() => false}>
      <Resource read={none} unavailable="This agent has no recorded session to check.">{() => <p>data</p>}</Resource>
      <NoSession message="A native session ID is not available from this source." />
    </SessionReading>)
    expect(known.host.textContent).toContain('This agent has no recorded session to check.')
    expect(known.host.textContent).toContain('A native session ID is not available from this source.')
    known.dispose()
  })
})
