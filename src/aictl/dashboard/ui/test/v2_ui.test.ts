// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import { createSignal, flush, untrack } from 'solid-js'
import { mergeSearch, type UrlPatch } from '../src/data/urlState'
import { fetchV2, fmtCredits, parseDrawerSessionIdentity, parseJsonMaybe, V2ReadError, v2SessionReads, v2Url } from '../src/data/v2'
import { healthPanels } from '../src/panels/health'
import { INSIGHT_VIEWS } from '../src/panels/insights/views'
import { overviewA } from '../src/panels/overview/a'
import { sessionAnswers, walk, type ExportTarget } from '../src/offline/exporter'
import { layerOfTab, tabIncluded } from '../src/offline/layers'
import { createRecorder } from '../src/offline/recorder'
import { offlineFetch } from '../src/offline/shim'
import { answerKey } from '../src/offline/urlKey'
import { harness } from './ui/drawer_harness'
import { bodyRows, installDom, layoutHeaders, mount } from './ui/dom'
import Thinking from '../src/shell/Thinking'
import ThinkingTrace from '../src/drawer/tabs/Thinking'
import V2Forensics from '../src/drawer/tabs/V2Forensics'
import { formatElapsedAxis, V2Sparkline } from '../src/panels/v2/V2Visuals'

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
    expect(fmtCredits(0)).toBe('0 AIU')
  })

  it('keeps elapsed ticks readable on both short calls and multi-day sessions', () => {
    expect([0, .125, 45, 720, 12000, 141132.882, 564531.527].map(formatElapsedAxis))
      .toEqual(['0s', '0.125s', '45s', '12m', '3h 20m', '1d 15h', '6d 12h'])
  })

  it('marks each reported sparse sample without drawing a line across missing bins', () => {
    installDom()
    const [values, setValues] = createSignal<(number | null)[]>([null, 1, 0, null, 2, 3])
    const { host, dispose } = mount(() => V2Sparkline({ get values() { return values() } }))
    try {
      expect(host.querySelectorAll('circle')).toHaveLength(4)
      expect(host.querySelector('path[stroke]')?.getAttribute('d')?.match(/M/g)).toHaveLength(2)
      setValues(Array(11).fill(1)); flush()
      expect(host.querySelectorAll('circle')).toHaveLength(1)
    } finally { dispose() }
  })

  it('counts waterfall diagnostics once per request and combines reasoning chips across models', async () => {
    installDom()
    const call = { ts: 12, request_key: 'r', websocket_fallback_reason: 'timeout', thinking_dropped_blocks: 3, thinking_dropped_reasons: ['budget'] }
    const routes: Record<string, unknown[]> = {
      waterfall: [call, call, { ...call, request_key: 'other', websocket_fallback_reason: '', thinking_dropped_blocks: 0, thinking_dropped_reasons: [] }],
      reasoning: ['m1', 'm2'].map(model => ({ provider: 'flat', block_kind: 'visible', model, tool: 'cli', blocks: 12 })),
    }
    const fetch = vi.fn(async (url: string) => Response.json({ rows: routes[url.split('?')[0].split('/').at(-1)!] ?? [] }))
    vi.stubGlobal('fetch', fetch)
    const { host, dispose } = mount(() => V2Forensics(harness({}).tab))
    try {
      await vi.waitFor(() => { flush(); expect(host.textContent).toContain('Thinking drops · 3') })
      expect(host.textContent).toContain('WS fallbacks · 1')
      expect(host.textContent).toContain('flat / visible · 24')
      expect(fetch.mock.calls.some(([url]) => url.includes('/session/thinking'))).toBe(false)
    } finally { dispose(); vi.unstubAllGlobals() }
  })

  it('initially opens only the first two readable blocks and keeps bulk and individual controls in sync', async () => {
    installDom()
    const rows = ['withheld', 'one', 'two', 'three'].map((text, i) => ({ row_type: 'block', visibility_class: 'visible',
      text_state: i ? 'kept' : 'withheld', text, ttft_ms: 1906.9395, request_duration_ms: 40312, cursor: text }))
    vi.stubGlobal('fetch', async () => Response.json({ rows }))
    const { host, dispose } = mount(() => ThinkingTrace(harness({}).tab))
    const opened = () => [...host.querySelectorAll('pre code')].map(code => code.textContent)
    const click = (name: string) => { [...host.querySelectorAll('button')].find(b => b.textContent === name)!.click(); flush() }
    try {
      await vi.waitFor(() => { flush(); expect(opened()).toEqual(['one', 'two']) })
      expect(host.textContent).toContain('TTFT 1.91 s')
      expect(host.textContent).toContain('Call 40.3 s')
      click('Expand all visible'); expect(opened()).toEqual(['one', 'two', 'three'])
      click('Collapse all'); expect(opened()).toEqual([])
      click('Show text'); expect(opened()).toEqual(['one'])
    } finally { dispose(); vi.unstubAllGlobals() }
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

  it('uses the node in a qualified drawer id and preserves opaque bare session ids', () => {
    const raw = '["host & 1","session/2"]'
    expect(parseDrawerSessionIdentity(raw)).toEqual({ nodeId: 'host & 1', sessionId: 'session/2' })
    expect(parseDrawerSessionIdentity('[not JSON')).toEqual({ sessionId: '[not JSON' })
    const reads = v2SessionReads(raw, 'wrong-node')
    expect(reads.map(r => r.part)).toEqual(['detail', 'reasoning', 'workflows', 'fusion', 'cache', 'compactions',
      'permissions', 'hooks', 'aliases', 'waterfall', 'thinking'])
    for (const { part, url } of reads) {
      const request = new URL(url, 'http://test.invalid')
      expect(request.pathname).toBe(`/api/v2/session/${part}`)
      expect(Object.fromEntries(request.searchParams)).toMatchObject({ node: 'host & 1', session_id: 'session/2' })
    }
    expect(v2SessionReads('session/2').every(r => !r.url.includes('node='))).toBe(true)
  })

  it('distinguishes an unsaved offline read from an ordinary HTTP failure', async () => {
    try {
      vi.stubGlobal('fetch', offlineFetch({}))
      const missing = await fetchV2('/api/v2/session/detail').catch(e => e)
      expect(missing).toBeInstanceOf(V2ReadError)
      expect(missing).toMatchObject({ status: 404, offline: true })
      vi.stubGlobal('fetch', async () => Response.json({ error: 'no such session' }, { status: 404 }))
      await expect(fetchV2('/api/v2/session/detail')).rejects.toMatchObject({ offline: false, message: 'no such session' })
    } finally { vi.unstubAllGlobals() }
  })

  it('includes the Thinking and Forensics drawer tabs only in their selected layers', () => {
    expect(layerOfTab('thinking')?.id).toBe('thinking')
    expect(layerOfTab('v2')?.id).toBe('forensics')
    expect(tabIncluded('thinking', ['forensics'])).toBe(false)
    expect(tabIncluded('v2', ['thinking'])).toBe(false)
  })

  it('filters search in place, opens qualified drawer targets, and only requests visible block text', () => {
    installDom(); layoutHeaders()
    const [url, setUrl] = createSignal('?screen=thinking')
    const sample = { session_id: 's', node_id: 'n', model: 'test-model', tool: 'test-tool', title: 'Session title',
      chars: 30_000, ts: 100, call_ts: 99, thinking_key: 'k', visibility_class: 'visible', provider: 'vscode-chat',
      snippet: 'visible prefix', block_title: 'Block title', duration_ms: 750, has_signature: true }
    const encrypted = { ...sample, thinking_key: 'cipher', provider: 'openai-responses', visibility_class: 'encrypted',
      text_state: 'expired', snippet: 'must not render', chars: 0, encrypted_bytes: 4200, has_signature: false }
    const fullText = 'read\n'.repeat(6000) + 'beyond inline prefix'
    const [failed, setFailed] = createSignal(true)
    const { asked, shell } = harness({
      '/api/board/thinking/search': q => {
        const blocks = [sample, encrypted].filter(b => (!q.has('visibility') || q.get('visibility') === b.visibility_class) &&
          (!q.has('provider') || q.get('provider') === b.provider))
        return { total: blocks.length * 60, text_kept: true, by_day: [], by_tool: [], by_model: [], blocks,
          search: { offset: Number(q.get('offset')), terms: [], phrases: [] },
          by_provider_kind: blocks.map(b => ({ ...b, blocks: 60, block_kind: b.visibility_class })) }
      },
      '/api/board/thinking': () => failed() ? new Error('test read failed') : { blocks: [{ ...sample, text_state: 'kept',
        content_state: 'reassembled', text: fullText }] },
    }, { scope: 'fleet' })
    shell.ctx.openAgent = vi.fn()
    shell.ctx.navigate = (patch: UrlPatch) => setUrl(s => mergeSearch(s, patch))
    const { host, dispose } = mount(() => Thinking({ ctx: shell.ctx, get search() { return url() } }))
    const button = (parent: Element, text: string) => [...parent.querySelectorAll('button')].find(b => b.textContent?.includes(text))!
    try {
      const [visible, cipher] = bodyRows(host)
      expect(cipher.textContent).toContain('Provider-encrypted · 4.2 KB · unsigned')
      expect(cipher.textContent).not.toMatch(/must not render|no longer kept/)
      expect(cipher.querySelector('[data-col="snippet"] button')).toBeNull()
      expect(asked.some(path => path.startsWith('/api/board/thinking?'))).toBe(false)
      button(visible, 'Session title').click()
      expect(shell.ctx.openAgent).toHaveBeenCalledWith('["n","s"]')
      button(visible.querySelector('[data-col="@actions"]')!, 'Thinking').click()
      button(visible, 'Open in Flow').click()
      expect(shell.ctx.openAgent).toHaveBeenCalledWith('["n","s"]', 'thinking')
      expect(shell.ctx.openAgent).toHaveBeenCalledWith('["n","s"]', 'flow', { callAt: 99 })
      button(visible, 'visible prefix').click(); flush()
      expect(host.querySelector('[role="alert"]')?.textContent).toContain('test read failed')
      setFailed(false); flush()
      expect(host.querySelector('pre code')?.textContent).toBe(fullText)
      expect(host.textContent).toContain('Full blob')
      button(host, 'Next page').click(); flush()
      const chips = host.querySelector('[aria-label="Filter by visibility"]')!
      button(chips, 'Encrypted').click(); flush()
      expect(untrack(url)).toContain('visibility=encrypted')
      expect(button(chips, 'Encrypted').getAttribute('aria-current')).toBe('true')
      expect(button(chips, 'Visible').textContent).toMatch(/Visible\s+60/)
      expect(asked.filter(path => path.includes('visibility=encrypted')).at(-1)).toContain('offset=0')
      const provider = host.querySelector('select')!
      provider.value = 'openai-responses'; provider.dispatchEvent(new Event('change', { bubbles: true })); flush()
      expect(untrack(url)).toContain('provider=openai-responses')
      expect(asked.some(path => path.includes('provider=openai-responses') && path.includes('visibility=encrypted'))).toBe(true)
    } finally { dispose() }
  })

  it.each([true, false])('captures node-specific v2 reads and every trace page (server bundle: %s)', async bundled => {
    const { shell } = harness({})
    const at: ExportTarget = { ctx: shell.ctx, scope: 'fleet', node: null, session: '["node a","s"]', sessionId: 's',
      title: 'Session', startedAt: 0, tabs: [{ id: 'v2', label: 'Forensics' }, { id: 'thinking', label: 'Thinking' }],
      tab: 'thinking', layers: ['forensics', 'thinking'] }
    const asked: string[] = []
    const rows = { rows: [] }
    const recorder = createRecorder(async input => {
      const url = new URL(String(input), 'http://test.invalid')
      asked.push(answerKey(url.href))
      if (url.pathname.endsWith('/bundle')) return bundled
        ? new Response('{"bundle":1}\n{"end":true,"tabs":{}}\n') : new Response(null, { status: 404 })
      if (url.pathname.endsWith('/session/thinking') && !url.searchParams.has('after'))
        return Response.json({ rows: Array.from({ length: 120 }, (_, i) => ({ cursor: `page ${i}` })) })
      return Response.json(rows)
    })
    const cache = v2Url('/api/v2/session/cache', { session_id: 's', node: 'node a' })
    recorder.keep(cache, 200, 'application/json', JSON.stringify(rows))
    recorder.keep('/api/v2/session/cache?session_id=other', 200, 'application/json', '{}')
    const result = await walk(at, recorder, new AbortController().signal, Date.now())
    const kept = sessionAnswers(recorder.answers, result.keys)
    expect(result.bundled).toBe(bundled)
    expect(result.tabs.every(tab => tab.complete)).toBe(true)
    expect(asked).not.toContain(answerKey(cache))
    const keys = Object.keys(kept).filter(key => key.startsWith('/api/v2/'))
    expect(keys).toHaveLength(13)
    expect(keys).toContain(answerKey(cache))
    expect(keys).toContain(answerKey('/api/v2/graph/lineage?session_id=s&node=node+a'))
    const page = '/api/v2/session/thinking?session_id=s&node=node+a&include_text=true&limit=120'
    expect(keys).toContain(answerKey(page))
    expect(keys).toContain(answerKey(`${page}&after=page+119`))
  })

  it.each([404, 500, 'network'])('marks only the failing v2 tab incomplete on %s', async failure => {
    const { shell } = harness({})
    const recorder = createRecorder(async input => {
      if (String(input).includes('/bundle')) return new Response('{"bundle":1}\n{"end":true,"tabs":{"v2":true}}\n')
      if (!String(input).includes('/hooks?')) return Response.json({ rows: [] })
      if (failure === 'network') throw new TypeError('network')
      return new Response(null, { status: Number(failure) })
    })
    const { tabs } = await walk({ session: 's', node: null, title: '', startedAt: 0, scope: 'local', tab: 'v2', ctx: shell.ctx,
      tabs: [{ id: 'v2', label: 'Forensics' }, { id: 'thinking', label: 'Thinking' }], layers: ['forensics', 'thinking'] },
    recorder, new AbortController().signal, 0)
    expect(tabs.map(t => t.complete)).toEqual([false, true])
  })
})
