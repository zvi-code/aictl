import { createMemo, createSignal, For, Show, untrack } from 'solid-js'
import type { DetailThinking, DetailThinkingSearch } from '../data/contract.gen'
import { fmtNum, NO_MODEL, stamp, utcDayLabel } from '../design/format'
import { nodeCell, nodeNoun, nodeTitle } from '../data/nodeNames'
import { blockNote } from '../drawer/thinkingModel'
import { detailPath, detailRead } from '../panels/data'
import { insightWindow, toolLabel } from '../panels/insights/insightsModel'
import { sessionHover, shortSessionId } from '../panels/insights/sessionName'
import { States } from '../panels/kinds/States'
import {
  dayPlot, flowTarget, markParts, PAGE_SIZE, pageText, searchQuery, searchSummary, shareText, snippetText,
  type Needles, type SearchBlock, type SearchSort, type SearchState,
} from '../panels/thinking/thinkingSearchModel'
import type { PanelContext } from '../panels/types'
import { Chart } from '../ui/Chart'
import { CodeView } from '../ui/CodeView'
import { Icon } from '../ui/Icon'
import { Table } from '../ui/Table'
import type { Field } from '../ui/tableModel'
import { modelPatch, nodePatch, toolPatch } from './links'
import styles from './Thinking.module.css'

const rowKey = (block: SearchBlock) => JSON.stringify([block.node_id, block.session_id, block.thinking_key])
// Stored tool values that name no tool: nothing to open or filter.
const NO_TOOL = new Set(['', 'any', 'unknown'])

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
  const [draft, setDraft] = createSignal('')
  const [state, setState] = createSignal<SearchState>({ q: '', sort: 'ts', ascending: false, offset: 0 })
  const [open, setOpen] = createSignal<SearchBlock>()
  const read = ctx.detail<DetailThinkingSearch>(createMemo(() => detailPath(ctx, '/api/board/thinking/search',
    searchQuery(state(), period(), ctx.tools(), ctx.filters().model))))
  const data = () => read()?.data
  const result = () => detailRead(read(), data(), false, 'the thinking search')
  const full = ctx.detail<DetailThinking>(createMemo(() => {
    const block = open()
    return block && detailPath(ctx, '/api/board/thinking', new URLSearchParams({ session_id: block.session_id, key: block.thinking_key }))
  }))
  // The board's names of the tools, as every other screen shows them.
  const label = (tool: string) => ctx.board('tool_labels')?.[tool] ?? toolLabel(tool)
  const modelName = (model: string) => model || NO_MODEL
  const submit = (event: SubmitEvent) => {
    event.preventDefault()
    setOpen(undefined)
    setState(old => ({ ...old, q: draft(), offset: 0 }))
  }
  const page = (step: number) => setState(old => ({ ...old, offset: Math.max(0, old.offset + step * PAGE_SIZE) }))
  const sortBy = (sort: SearchSort) => setState(old => ({
    ...old, sort, ascending: old.sort === sort ? !old.ascending : false, offset: 0,
  }))
  const openFlow = (block: SearchBlock) => {
    const target = flowTarget(block)
    ctx.openAgent(target.id, 'flow', target.extra)
  }
  // A split row keeps the search to that tool or model; the row of the filter in force lifts it again.
  const onlyTool = (tool: string) => ctx.tools()?.length === 1 && ctx.tools()![0] === tool
  const onlyModel = (model: string) => ctx.filters().model === model
  const filterTool = (tool: string) => { setOpen(undefined); ctx.navigate({ tools: onlyTool(tool) ? null : tool }) }
  const filterModel = (model: string) => { setOpen(undefined); ctx.navigate({ model: onlyModel(model) ? null : model }) }
  const needles = () => data()?.search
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
      action: { label: block => `Open session ${block.title || shortSessionId(block.session_id)}`, run: block => ctx.openAgent(block.session_id) } },
    { id: 'chars', label: 'Characters', read: block => block.chars, format: value => fmtNum(Number(value)), numeric: true },
    { id: 'snippet', label: 'Text', read: block => snippetText(block, needles()) || (data()?.text_kept ? 'Text no longer kept' : 'Text not kept on this node'),
      sortable: false, title: 'The text around the first match, the match marked; select it for the whole block.',
      render: block => <Show when={snippetText(block, needles())} fallback={data()?.text_kept ? 'Text no longer kept' : 'Text not kept on this node'}>
        {text => <Marked text={text()} search={needles()} />}</Show>,
      action: { label: () => 'Show text', run: block => setOpen(block) } },
  ]
  const describe = () => period().id === 'all' ? `All stored history up to ${stamp(period().until, true)}`
    : `${stamp(period().since, true)} to ${stamp(period().until, true)}`

  return <div data-screen="thinking" class={styles.screen}>
    <header class={styles.heading}>
      <h1>Search: thinking text</h1>
      <p>{describe()}. The visible thinking text of model calls, for the chosen tools, model, projects and nodes.</p>
    </header>

    <form class={styles.search} role="search" aria-label="Search thinking text" onSubmit={submit}>
      <label class={styles.box}>
        <Icon glyph="search" small />
        <input type="search" maxlength={400} value={draft()} placeholder='Whole words, or "an exact phrase"'
          aria-label="Search thinking text" onInput={event => setDraft(event.currentTarget.value)} />
      </label>
      <button class={styles.searchButton} type="submit">Search</button>
      <span class={styles.hint}>Words match whole terms, all of them; a quoted phrase matches as written. An empty search lists the newest blocks.</span>
    </form>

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
          <Table label="Thinking blocks" tableId="thinking-blocks" fields={fields} rows={body().blocks} rowId={rowKey}
            sorted={{ sort: { id: state().sort, desc: !state().ascending },
              onSort: field => { if (field.id === 'ts' || field.id === 'chars') sortBy(field.id) } }}
            action={{ label: block => block.call_ts != null ? 'Open call in flow' : 'Open session flow', run: openFlow }} />
        </section>

        <Show when={open()}>{block => <section class={styles.text} aria-label="Block text">
          <header>
            <h2>{label(block().tool)} · {modelName(block().model)} · {stamp(block().ts, true)} · {fmtNum(block().chars)} characters</h2>
            <button class={styles.smallButton} type="button" onClick={() => openFlow(block())}>{block().call_ts != null ? 'Open call in flow' : 'Open session flow'}</button>
            <button class={styles.smallButton} type="button" aria-label="Close block text" onClick={() => setOpen(undefined)}><Icon glyph="close" small /></button>
          </header>
          <Show when={full()?.data} fallback={<p class={styles.note}>Loading the text…</p>}>{detail =>
            <For each={detail().blocks} fallback={<p class={styles.note}>This block is no longer stored.</p>}>{item =>
              <Show when={item.text} fallback={<p class={styles.note}>{blockNote(item)}</p>}>
                <CodeView label="Thinking block" text={item.text} wrap copy />
              </Show>
            }</For>
          }</Show>
        </section>}</Show>
      </>}}</Show>
    </States>
  </div>
}
