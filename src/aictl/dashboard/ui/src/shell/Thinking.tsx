import { createEffect, createMemo, createSignal, For, Match, Show, Switch, untrack } from 'solid-js'
import { qualifySessionId } from '../data/v2'
import type { UrlPatch } from '../data/urlState'
import { fmtBytes, fmtMs, fmtNum, NO_MODEL, stamp, utcDayLabel } from '../design/format'
import { nodeCell, nodeNoun, nodeTitle } from '../data/nodeNames'
import { blockNote, blockVisibility, canReadText, isFullBlob, type ThinkingDetail } from '../drawer/thinkingModel'
import { offlineCopy } from '../offline/mode'
import { detailPath, detailRead } from '../panels/data'
import { insightWindow, toolLabel } from '../panels/insights/insightsModel'
import { sessionHover, shortSessionId } from '../panels/insights/sessionName'
import { States } from '../panels/kinds/States'
import {
  dayPlot, flowTarget, markParts, PAGE_SIZE, pageText, providerBreakdown, searchFilters, searchQuery, searchSummary, shareText, snippetText,
  visibilityFilters, type Needles, type SearchBlock, type SearchSort, type SearchState, type ThinkingSearch, type VisibilityFilter,
} from '../panels/thinking/thinkingSearchModel'
import type { PanelContext } from '../panels/types'
import { V2SegmentedBar, V2StateBanner, V2ThinkingBadge } from '../panels/v2/V2Visuals'
import { Chart } from '../ui/Chart'
import { CodeView } from '../ui/CodeView'
import { Icon } from '../ui/Icon'
import { Table } from '../ui/Table'
import type { Field } from '../ui/tableModel'
import { modelPatch, nodePatch, toolPatch } from './links'
import styles from './Thinking.module.css'

const rowKey = (b: SearchBlock) => JSON.stringify([b.node_id, b.session_id, b.thinking_key, b.ts, b.block_index])
// Stored tool values that name no tool: nothing to open or filter.
const NO_TOOL = new Set(['', 'any', 'unknown'])
const capital = (value: string) => value[0].toUpperCase() + value.slice(1)
const locked = (b: SearchBlock) => `Provider-encrypted · ${fmtBytes(b.encrypted_bytes)} · ${
  b.has_signature == null ? 'signature not reported' : b.has_signature ? 'signed' : 'unsigned'}`
const color = { visible: 'var(--color-success)', encrypted: 'var(--color-chart-5)', redacted: 'var(--color-warning)',
  empty: 'var(--color-muted)', unknown: 'var(--color-border)' }

/** A text with the runs that match the search marked. */
function Marked(props: { text: string; search?: Needles }) {
  return <For each={markParts(props.text, props.search)}>{part =>
    <Show when={part.match} fallback={part.text}><mark class={styles.match}>{part.text}</mark></Show>}</For>
}

/**
 * Search and browse the thinking text of model calls: whole-term search over the page's period, tools, model,
 * projects and nodes, with the count of matching blocks, their split by tool, model and day, and one page of blocks.
 * Every node, tool, model and session drawn opens what it names; the tool and model splits filter the search.
 */
export default function Thinking(props: { ctx: PanelContext; search: string }) {
  const ctx = untrack(() => props.ctx)
  const period = createMemo(() => insightWindow(props.search, ctx.startedAt))
  const filters = createMemo(() => searchFilters(props.search))
  const [draft, setDraft] = createSignal(untrack(filters).q)
  const [order, setState] = createSignal<Omit<SearchState, 'q'>>({ sort: 'ts', ascending: false, offset: 0 })
  const selection = createMemo(() => JSON.stringify([filters(), period(), ctx.scope(), ctx.nodeId(), ctx.tools(), ctx.filters()]))
  const [pageSelection, setPageSelection] = createSignal('')
  const state = () => ({ ...order(), ...filters(), offset: pageSelection() === selection() ? order().offset : 0 })
  const [openKey, setOpen] = createSignal<string>()
  createEffect(() => filters().q, q => { setDraft(q); setOpen(undefined); setState(old => ({ ...old, offset: 0 })) })
  const searchPath = (s: SearchState, summary = false) => {
    const query = searchQuery(s, period(), ctx.tools(), ctx.filters().model)
    if (summary) { query.set('offset', '0'); query.set('limit', '1') }
    return detailPath(ctx, '/api/board/thinking/search', query)
  }
  const read = ctx.detail<ThinkingSearch>(createMemo(() => searchPath(state())))
  const data = () => read()?.data
  const open = createMemo(() => openKey() ? data()?.blocks.find(b => rowKey(b) === openKey()) : undefined)
  const result = () => detailRead(read(), data(), false, 'the thinking search')
  // The backend filters before aggregating. Keep the alternative filters and their counts available.
  const facetRead = ctx.detail<ThinkingSearch>(createMemo(() => filters().visibility !== 'all'
    ? searchPath({ ...state(), visibility: 'all' }, true) : undefined))
  const facets = () => filters().visibility !== 'all' ? facetRead()?.data : data()
  const segments = createMemo(() => providerBreakdown(facets()?.by_provider_kind ?? []))
  const allProviders = ctx.detail<ThinkingSearch>(createMemo(() => filters().provider
    ? searchPath({ ...state(), provider: '', visibility: 'all' }, true) : undefined))
  const providers = createMemo(() => [...new Set([filters().provider,
    ...(allProviders()?.data ?? facets())?.by_provider_kind?.map(s => s.provider || '') ?? []].filter(Boolean))].sort())
  const covered = () => facets()?.by_provider_kind != null && segments().reduce((n, s) => n + s.blocks, 0) === facets()?.total
  // The store caps the breakdown at 100 groups. If it was capped, read exact totals instead of undercounting.
  const counts = visibilityFilters.map(visibility => {
    const exact = ctx.detail<ThinkingSearch>(createMemo(() => facets()?.by_provider_kind && !covered() && visibility !== filters().visibility
      ? searchPath({ ...state(), visibility }, true) : undefined))
    return () => visibility === filters().visibility ? data()?.total : covered()
      ? segments().reduce((n, s) => n + (visibility === 'all' || s.visibility === visibility ? s.blocks : 0), 0)
      : exact()?.data?.total
  })
  const full = ctx.detail<ThinkingDetail>(createMemo(() => {
    const block = open()
    if (!block || !canReadText(block)) return
    const session = ctx.scope() === 'local' ? block.session_id : qualifySessionId(block.session_id, block.node_id)
    return detailPath(ctx, '/api/board/thinking', new URLSearchParams({ session_id: session, key: block.thinking_key }))
  }))
  const fullResult = () => detailRead(full(), full()?.data)
  // The board's names of the tools, as every other screen shows them.
  const label = (tool: string) => ctx.board('tool_labels')?.[tool] ?? toolLabel(tool)
  const modelName = (model: string) => model || NO_MODEL
  const submit = (event: SubmitEvent) => {
    event.preventDefault()
    setOpen(undefined)
    setState(old => ({ ...old, offset: 0 }))
    ctx.navigate({ tq: draft().trim() || null })
  }
  const page = (step: number) => {
    const offset = Math.max(0, state().offset + step * PAGE_SIZE)
    setPageSelection(selection()); setOpen(undefined); setState(old => ({ ...old, offset }))
  }
  const sortBy = (sort: SearchSort) => setState(old => ({
    ...old, sort, ascending: old.sort === sort ? !old.ascending : false, offset: 0,
  }))
  const openFlow = (block: SearchBlock) => {
    // The linked call time identifies the API call even when the store used a synthetic request key.
    const target = flowTarget(block, block.call_ts == null ? block.request_key : undefined)
    ctx.openAgent(qualifySessionId(target.id, block.node_id), 'flow', target.extra)
  }
  // A split row keeps the search to that tool or model; the row of the filter in force lifts it again.
  const onlyTool = (tool: string) => ctx.tools()?.length === 1 && ctx.tools()![0] === tool
  const onlyModel = (model: string) => ctx.filters().model === model
  const filter = (patch: UrlPatch) => { setOpen(undefined); setState(old => ({ ...old, offset: 0 })); ctx.navigate(patch) }
  const filterTool = (tool: string) => filter({ tools: onlyTool(tool) ? null : tool })
  const filterModel = (model: string) => filter({ model: onlyModel(model) ? null : model })
  const byVisibility = (v: VisibilityFilter) => filter({ visibility: v === 'all' ? null : v })
  const needles = () => data()?.search
  const preview = (b: SearchBlock) => canReadText(b) && snippetText(b, needles()) || blockNote(b)
  const detail = () => <div class={styles.text} role="region" aria-label="Full block text">
    <Switch fallback={<V2StateBanner state="empty" message="This block is no longer stored." />}>
      <Match when={fullResult().state === 'loading'}><V2StateBanner state="loading" message="Reading the block text…" /></Match>
      <Match when={fullResult().state === 'error'}><V2StateBanner state={offlineCopy() ? 'offline' : 'error'}
        message={fullResult().message} onRetry={offlineCopy() ? undefined : full.retry} /></Match>
      <Match when={full()?.data?.blocks.length}><For each={full()?.data?.blocks}>{item => <>
        <Show when={isFullBlob(item)}><strong>Full blob</strong></Show>
        <Show when={blockNote(item)}>{note => <p class={styles.note}>{note()}</p>}</Show>
        <Show when={canReadText(item) && item.text}><CodeView label={item.block_title || 'Thinking block'} text={item.text} wrap copy /></Show>
      </>}</For></Match>
    </Switch>
  </div>
  const fields: Field<SearchBlock>[] = [
    { id: 'ts', label: 'Time', read: block => block.ts, format: value => stamp(Number(value), true), numeric: true },
    { id: 'node_id', label: 'Node', ...nodeCell<SearchBlock>(block => block.node_id), sortable: false,
      action: { label: block => ctx.scope() === 'fleet' && block.node_id && block.node_id !== 'legacy'
        ? `Show ${nodeNoun(block.node_id)} (${nodeTitle(block.node_id)})` : undefined,
      run: block => ctx.navigate(nodePatch(block.node_id)) } },
    { id: 'tool', label: 'Tool', read: block => label(block.tool), sortable: false,
      action: { label: block => NO_TOOL.has(block.tool) ? undefined : `Show ${label(block.tool)} on the board`,
        run: block => ctx.navigate(toolPatch(block.tool)) } },
    { id: 'model', label: 'Model', read: block => modelName(block.model), sortable: false,
      action: { label: block => block.model ? `Show ${block.model} on the board` : undefined, run: block => ctx.navigate(modelPatch(block.model)) } },
    { id: 'title', label: 'Session', read: block => block.title || shortSessionId(block.session_id), sortable: false,
      hint: block => sessionHover({ session_id: block.session_id, node_id: block.node_id, title: block.title })
        + (block.agent_id ? `\nSubagent: ${block.agent_id}` : ''),
      action: { label: block => `Open session ${block.title || shortSessionId(block.session_id)}`,
        run: block => ctx.openAgent(qualifySessionId(block.session_id, block.node_id)) } },
    { id: 'chars', label: 'Characters', read: block => block.chars, format: value => fmtNum(Number(value)), numeric: true },
    { id: 'snippet', label: 'Thinking block', read: preview, sortable: false,
      render: b => <div class={styles.block}>
        <span class={styles.badges}>
          <Show when={blockVisibility(b) === 'encrypted'} fallback={<V2ThinkingBadge visibility_class={blockVisibility(b)} />}>
            <span class={styles.lock}><svg aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor">
              <rect x="3" y="7" width="10" height="7" rx="2"/><path d="M5 7V5a3 3 0 0 1 6 0v2"/></svg>{locked(b)}</span>
          </Show>
          <Show when={b.provider}>{b.provider}</Show>
          <Show when={b.duration_ms != null}><span>{fmtMs(b.duration_ms)}</span></Show>
          <Show when={b.has_signature && blockVisibility(b) !== 'encrypted'}><span class={styles.pill}>Signed</span></Show>
        </span>
        <Show when={canReadText(b) && b.block_title}><strong>{b.block_title}</strong></Show>
        <Show when={canReadText(b)} fallback={<span>{preview(b)}</span>}>
          <button type="button" class={styles.disclose} aria-expanded={openKey() === rowKey(b) ? 'true' : 'false'}
            onClick={() => setOpen(old => old === rowKey(b) ? undefined : rowKey(b))}>
            <Marked text={preview(b)} search={needles()} />
            <small>{openKey() === rowKey(b) ? 'Collapse text' : 'Show full block'}</small>
          </button>
          <Show when={openKey() === rowKey(b)}>{detail()}</Show>
        </Show>
      </div> },
  ]
  const describe = () => period().id === 'all' ? `All stored history up to ${stamp(period().until, true)}`
    : `${stamp(period().since, true)} to ${stamp(period().until, true)}`

  return <div data-screen="thinking" class={styles.screen}>
    <header class={styles.heading}>
      <h1>Search: thinking text</h1>
      <p>{describe()}. Browse reasoning blocks or search their visible text.</p>
    </header>

    <form class={styles.search} role="search" aria-label="Search thinking text" onSubmit={submit}>
      <label class={styles.box}>
        <Icon glyph="search" small />
        <input type="search" maxlength={400} value={draft()} placeholder='Whole words, or "an exact phrase"'
          aria-label="Search thinking text" onInput={event => setDraft(event.currentTarget.value)} />
      </label>
      <button class={styles.searchButton} type="submit">Search</button>
      <label class={styles.provider}>Provider
        <select class={styles.providerSelect} value={filters().provider} onChange={e => filter({ provider: e.currentTarget.value || null })}>
          <option value="">All providers</option>
          <For each={providers()}>{p => <option value={p} selected={p === filters().provider}>{p}</option>}</For>
        </select>
      </label>
      <span class={styles.hint}>Words match whole terms, all of them; a quoted phrase matches as written. An empty search lists the newest blocks.</span>
    </form>

    <div class={styles.chips} role="group" aria-label="Filter by visibility">
      <For each={visibilityFilters}>{(v, i) => <button type="button" class={styles.chip}
        aria-current={filters().visibility === v ? 'true' : undefined} onClick={() => byVisibility(v)}>
        {capital(v)} <span>{counts[i()]() == null ? '—' : fmtNum(counts[i()]())}</span>
      </button>}</For>
    </div>
    <States result={result} retry={read.retry}>
      <Show when={data()}>{body => {
        const days = createMemo(() => dayPlot(body().by_day))
        const splits = () => [
          { title: 'By tool', items: body().by_tool, name: label, chosen: onlyTool, choose: filterTool, can: (name: string) => !NO_TOOL.has(name) },
          { title: 'By model', items: body().by_model, name: modelName, chosen: onlyModel, choose: filterModel, can: (name: string) => Boolean(name) },
        ]
        return <>
        <section class={styles.summary} aria-label="Matching blocks">
          <p class={styles.total}><strong>{fmtNum(body().total)}</strong>
            <span>{searchSummary(body().search)} · {fmtNum(body().chars)} characters
              {body().first_ts != null ? ` · ${stamp(body().first_ts!, true)} to ${stamp(body().last_ts!, true)}` : ''}</span></p>
          <Show when={!body().text_kept}>
            <p class={styles.note}>This node keeps no text: blocks are listed with their size, and text is not searched.</p>
          </Show>
          <Show when={body().excluded_hashes}><p class={styles.note}>{fmtNum(body().excluded_hashes)} large blobs
            exceeded the search budget. Only their stored prefixes were searched.</p></Show>
          <Show when={segments().length}>
            <section class={styles.breakdown} aria-label="Provider × Visibility">
              <h2>Provider × Visibility</h2>
              <V2SegmentedBar total={counts[0]()} segments={segments().map(s => ({
                id: s.id, label: `${s.provider || 'Unreported provider'} · ${capital(s.visibility)}`,
                value: s.blocks, color: color[s.visibility],
                onClick: s.visibility === 'unknown' && !s.provider ? undefined : () => filter({
                  visibility: s.visibility === 'unknown' ? null : s.visibility, provider: s.provider || null,
                }),
              }))} />
              <Show when={!covered()}><p class={styles.note}>Only the top provider and block-kind groups are shown.</p></Show>
            </section>
          </Show>
          <div class={styles.splits}>
            <For each={splits()}>{split => <div>
              <h2>{split.title}</h2>
              <ul class={styles.split}><For each={split.items}>{item =>
                <li title={`${split.name(item.name)}: ${shareText(item.blocks, body().total)}, ${fmtNum(item.chars)} characters`}>
                  <Show when={split.can(item.name)} fallback={<span class={styles.name}>{split.name(item.name)}</span>}>
                    <button type="button" class={styles.filter} aria-pressed={split.chosen(item.name) ? 'true' : 'false'}
                      aria-label={split.chosen(item.name) ? `${split.name(item.name)}: show every ${split.title === 'By tool' ? 'tool' : 'model'} again`
                        : `${split.name(item.name)}: search only its blocks`}
                      onClick={() => split.choose(item.name)}>{split.name(item.name)}</button>
                  </Show>
                  <span class={styles.bar} style={{ 'inline-size': `${body().total ? item.blocks / body().total * 100 : 0}%` }} />
                  <span class={styles.value}>{shareText(item.blocks, body().total)}</span>
                </li>
              }</For></ul>
            </div>}</For>
          </div>
          <Show when={body().by_day.length > 1}>
            <div class={styles.days}>
              <Chart label="Matching blocks per day" description="Matching blocks per UTC day." xAxis="time" bars step={86400}
                series={[{ label: 'Blocks', color: 0 }]} points={days().points} yRange={days().yRange}
                ticks={values => values.map(value => fmtNum(value))}
                tooltip={at => <Show when={days().tip(at().index)}>{tip => <div class={styles.tip} data-day-tip>
                  <strong>{utcDayLabel(tip().day)}</strong><span>{tip().blocks}</span><span>{tip().chars}</span>
                </div>}</Show>} />
            </div>
          </Show>
        </section>

        <section class={styles.results} aria-label="Blocks">
          <div class={styles.pager}>
            <span>{pageText(body().search.offset, body().blocks.length, body().total)}</span>
            <button class={styles.smallButton} type="button" disabled={body().search.offset === 0} onClick={() => page(-1)}>Newer page</button>
            <button class={styles.smallButton} type="button" disabled={body().search.offset + body().blocks.length >= body().total} onClick={() => page(1)}>Next page</button>
          </div>
          <Table label="Thinking blocks" tableId="thinking-blocks" fields={fields} rows={body().blocks} rowId={rowKey} pageSize={PAGE_SIZE}
            sorted={{ sort: { id: state().sort, desc: !state().ascending },
              onSort: field => { if (field.id === 'ts' || field.id === 'chars') sortBy(field.id) } }}
            action={[{ label: () => 'Thinking', run: b => ctx.openAgent(qualifySessionId(b.session_id, b.node_id), 'thinking') },
              { label: () => 'Open in Flow', run: openFlow }]} />
        </section>

      </>}}</Show>
    </States>
  </div>
}
