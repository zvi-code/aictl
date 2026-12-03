import { Match, Switch } from 'solid-js'
import styles from './VendorIcon.module.css'

const tools: Readonly<Record<string, string>> = {
  'claude-code': 'anthropic', 'claude-desktop': 'anthropic', 'claude-mcp-memory': 'anthropic',
  copilot: 'github', 'copilot-cli': 'github', 'copilot-vscode': 'github', 'copilot-desktop': 'github',
  'copilot-jetbrains': 'github', 'copilot-vs': 'github', copilot365: 'microsoft', vscode: 'microsoft',
  'codex-cli': 'openai', 'chatgpt-desktop': 'openai', 'chatgpt-lencx': 'openai',
  gemini: 'google', 'gemini-cli': 'google', cursor: 'cursor-inc', windsurf: 'codeium', openclaw: 'community',
}
const vendors = new Set(Object.values(tools))
type Identity = { vendor?: string | null; tool?: string | null; model?: string | null }

function vendorOf(identity: Identity) {
  const vendor = identity.vendor?.trim().toLowerCase()
  if (vendor && vendors.has(vendor)) return vendor
  const model = identity.model?.trim().toLowerCase().split('/').at(-1) ?? ''
  if (/^claude(?:[- .]|$)/.test(model)) return 'anthropic'
  if (/^(?:gpt(?:[- .]|$)|o[134](?:[- .]|$)|codex|chatgpt)/.test(model)) return 'openai'
  if (/^gemini(?:[- .]|$)/.test(model)) return 'google'
  if (/^(?:mai|phi)(?:[- .]|$)/.test(model)) return 'microsoft'
  const tool = identity.tool?.trim().toLowerCase() ?? ''
  return Object.hasOwn(tools, tool) ? tools[tool] : '_fallback'
}

export function VendorIcon(props: Identity) {
  const vendor = () => vendorOf(props)
  return <svg class={styles.icon} data-vendor={vendor()} viewBox="0 0 24 24" fill="none" stroke="currentColor"
    stroke-width="2" stroke-linecap="round" aria-hidden="true">
    <Switch fallback={<circle cx="12" cy="12" r="4.5" stroke="none" fill="currentColor" />}>
      <Match when={vendor() === 'anthropic'}><path d="M12 4.5V19.5"/><path d="M4.5 12H19.5"/><path d="M6.7 6.7 17.3 17.3"/><path d="M17.3 6.7 6.7 17.3"/></Match>
      <Match when={vendor() === 'github' || vendor() === 'microsoft'}><rect x="3.5" y="6.5" width="17" height="11" rx="5.5"/>
        <circle cx="9.2" cy="12" r="1.6" stroke="none" fill="currentColor"/><circle cx="14.8" cy="12" r="1.6" stroke="none" fill="currentColor"/></Match>
      <Match when={vendor() === 'openai'}><path d="M12 3.2 19.6 7.6V16.4L12 20.8 4.4 16.4V7.6Z"/></Match>
      <Match when={vendor() === 'google'}><path d="M12 3.2C12 8 16 12 20.8 12C16 12 12 16 12 20.8C12 16 8 12 3.2 12C8 12 12 8 12 3.2Z" stroke="none" fill="currentColor"/></Match>
      <Match when={vendor() === 'cursor-inc'}><path d="M6 3.5 6 18 10 14 12.6 19.5 15 18.4 12.4 13 18 13Z" stroke-linejoin="round"/></Match>
      <Match when={vendor() === 'codeium'}><path d="M11.5 4 16 12.5H11.5Z" stroke="none" fill="currentColor"/><path d="M4 16C7 12.5 9.5 12.5 12 16 14.5 19.5 17 19.5 20 16"/></Match>
      <Match when={vendor() === 'community'}><path d="M17 4.5C10 5.5 5.5 9.5 5.5 13.5 5.5 17 8 19.5 11.5 19.5"/><path d="M17 4.5 13.5 6M17 4.5 18.8 7.8"/></Match>
    </Switch>
  </svg>
}
