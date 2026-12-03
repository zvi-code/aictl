// @vitest-environment jsdom
import { createSignal, flush } from 'solid-js'
import { beforeEach, expect, it } from 'vitest'
import { VendorIcon } from '../../src/ui/VendorIcon'
import { installDom, mount } from './dom'

beforeEach(installDom)

it('updates the silhouette when a model, tool or explicit vendor changes', () => {
  const [identity, setIdentity] = createSignal<Parameters<typeof VendorIcon>[0]>({ tool: 'copilot-cli' })
  const { host, dispose } = mount(() => <VendorIcon {...identity()} />)
  const icon = () => host.querySelector('svg')!
  expect(icon().getAttribute('aria-hidden')).toBe('true')
  expect(icon().querySelectorAll('rect, circle')).toHaveLength(3)
  for (const [model, vendor] of [['gpt-example', 'openai'], ['o1', 'openai'], ['o3-mini', 'openai'],
    ['o4-mini', 'openai'], ['codex-example', 'openai'], ['claude-example', 'anthropic'], ['gemini-example', 'google'], ['mai-example', 'microsoft']]) {
    setIdentity({ tool: 'copilot-cli', model }); flush()
    expect(icon().dataset.vendor).toBe(vendor)
  }
  for (const [tool, vendor] of [['copilot-vscode', 'github'], ['copilot-desktop', 'github'], ['cursor', 'cursor-inc'],
    ['windsurf', 'codeium'], ['openclaw', 'community'], ['codex-cli', 'openai'], ['gemini-cli', 'google'], ['claude-code', 'anthropic']]) {
    setIdentity({ tool }); flush()
    expect(icon().dataset.vendor).toBe(vendor)
  }
  setIdentity({ vendor: 'Anthropic', model: 'gpt-example' }); flush()
  expect(icon().querySelectorAll('path')).toHaveLength(4)
  setIdentity({ tool: 'unknown' }); flush()
  expect(icon().querySelector('circle')?.getAttribute('r')).toBe('4.5')
  dispose()
})
