import { createMemo, createSignal, For, Show, untrack } from 'solid-js'
import type { FlowEvent } from '../../data/contract.gen'
import { fmtDur, fmtMs, fmtN, stamp, toolDisplayName } from '../../design/format'
import { Icon } from '../../ui/Icon'
import { BoardLink } from '../NameLink'
import { modelPatch } from '../../shell/links'
import { PanelState } from '../../ui/PanelState'
import { Segmented } from '../../ui/Segmented'
import { Tooltip } from '../../ui/Tooltip'
import { describe, flowModel } from '../flowModel'
import { DroppedNotice, loadProgressText, OlderButtons } from '../FlowParts'
import { FLOW_PAGE, flowPages } from '../flowPages'
import { watchedDetail } from '../liveAgent'
import { sessionSpan, spanLabel } from '../sessionSpan'
import { agentPath, useFirstAnswer, openAgent, Resource, Section, Stats, type TabProps } from '../shared'
import { chipGroups, chipKey, measureOf, rowLabel, scales, slotsOf, tokensFor, type Measure, type TokenMode } from '../timelineModel'
import { VirtualList } from '../VirtualList'
import styles from '../drawer.module.css'

/**
 * The session's events by time. A long session is read as Flow reads it: the newest events first, then older ones on
 * demand (Load older, Load all); it kept only the newest 500 and said "Omitted earlier events 4,228".
 */
export default function Timeline(props: TabProps) {
  const read = watchedDetail(untrack(() => props.shell.ctx), 'flow', createMemo(() => props.entry.id),
    createMemo(() => agentPath(props, '/flow', { limit: FLOW_PAGE })), () => true, untrack(() => props.ended))
  const pages = flowPages(createMemo(() => read()?.data), createMemo(() => agentPath(props, '/flow')),
    (offset, limit, all) => untrack(() => agentPath(props, '/flow', { offset, limit, load: all ? 'all' : undefined })),
    () => read.retry())
  useFirstAnswer(props, () => read())
  const [mode, setMode] = createSignal<TokenMode>('all')
  const [hidden, setHidden] = createSignal<ReadonlySet<string>>(new Set())
  const toggle = (id: string) => setHidden(previous => {
    const next = new Set(previous)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    return next
  })
  return <Resource read={read}>{data => {
    const events = createMemo(() => flowModel(pages.events(), data().summary && { ...data().summary,
      omitted_events: pages.more() ? Math.max(1, pages.unloaded()) : 0 }).events)
    const span = () => sessionSpan(props.agent())
    const entities = createMemo(() => [...new Set(events().map(chipKey))])
    const shown = createMemo(() => events().filter(event => !hidden().has(chipKey(event))))
    const rows = createMemo(() => slotsOf(shown()))
    const groups = createMemo(() => chipGroups(events()))
    const top = createMemo(() => scales(shown(), mode()))
    const show = (measure: Measure | undefined) => measure == null ? 'Not available' : measure.unit === 'ms' ? fmtMs(measure.value) : fmtN(measure.value)
    const length = (measure: Measure | undefined) => measure == null ? 0 : Math.log1p(measure.value) / Math.log1p(Math.max(1, top()[measure.unit].max)) * 100
    return <Section title="Timeline">
      <Stats items={[
        { label: 'Session span', value: span().seconds != null ? spanLabel(span()) : undefined,
          detail: 'First to last recorded activity, as the header' },
        { label: 'Shown', value: shown().length },
        { label: 'Events loaded', value: events().length, detail: pages.more() ? 'Older events are read on demand' : 'Every event of the session' },
      ]} />
      <div class={styles.bar}>
        <OlderButtons pages={pages} />
        <Show when={pages.loading()}><span class={styles.muted} role="status">{pages.progress() ? loadProgressText(pages.progress()!) : 'Loading older events…'}</span></Show>
        <Show when={pages.problem()}><span class={styles.muted} role="alert">Could not load older events: {pages.problem()}</span></Show>
      </div>
      <DroppedNotice dropped={pages.dropped} retry={() => { pages.retry(); read.retry() }} />
      <div class={styles.bar}>
        <Segmented label="Timeline tokens" value={mode()} onChange={value => setMode(value as TokenMode)} options={[
          { id: 'all', label: 'All tokens' }, { id: 'fresh', label: 'Not cached' }, { id: 'cached', label: 'Cached only' },
        ]} />
        <button type="button" class={styles.button} onClick={() => setHidden(new Set<string>())}>All entities</button>
        <button type="button" class={styles.button} onClick={() => setHidden(new Set(entities()))}>No entities</button>
      </div>
      <For each={groups()} keyed={group => group.group}>{group =>
        <div class={styles.timeGroup} role="group" aria-label={`Show or hide ${group().group.toLowerCase()}`} data-group={group().group}>
          <strong>{`${group().group} · ${fmtN(group().events)}`}</strong>
          <For each={group().entities} keyed={entity => entity.key}>{entity => {
            // A tool reads by its display name ("server › tool"), its id on hover; a tool or a model also opens what it names.
            const tool = () => group().group === 'Tools'
            const name = () => tool() ? toolDisplayName(entity().name) : entity().name
            return <span class={styles.timeChip}>
              <button type="button" class={styles.button} aria-pressed={hidden().has(entity().key) ? 'false' : 'true'}
                title={`${fmtN(entity().count)} ${entity().count === 1 ? 'event' : 'events'} of ${entity().name}\nClick: show or hide them`}
                onClick={() => toggle(entity().key)}>{`${name()} ${fmtN(entity().count)}`}</button>
              <Show when={tool()}>
                <button type="button" class={styles.iconButton} data-open-tool aria-label={`Open tool ${name()}`}
                  title={`Open tool ${name()}: its calls, failures and sessions`}
                  onClick={() => props.shell.open({ type: 'tool', name: entity().name })}><Icon glyph="detail" small /></button>
              </Show>
              <Show when={group().group === 'Models'}><BoardLink patch={modelPatch(entity().name)} class={styles.iconButton} data="model"
                title={`Model ${entity().name}: opens the board filtered to it in a new browser tab`}><Icon glyph="detail" small /></BoardLink></Show>
            </span>
          }}</For>
        </div>
      }</For>
      <Show when={rows().length} fallback={<PanelState state="empty" message="No event matches these filters." />}>
        <p class={styles.muted} aria-label="Timeline legend" data-legend>
          <Show when={top().tokens.count}><span data-unit="tokens"><span class={styles.timeSwatch} />
            {`Tokens: ${fmtN(top().tokens.count)} rows, largest ${fmtN(top().tokens.max)}`}</span>{' '}</Show>
          <Show when={top().tokens.count && mode() === 'all'}><span data-unit="cached"><span class={styles.timeSwatch} data-unit="cached" />
            Cached part of the tokens</span>{' '}</Show>
          <Show when={top().ms.count}><span data-unit="ms"><span class={styles.timeSwatch} data-unit="ms" />
            {`Duration (tool calls, and events without tokens): ${fmtN(top().ms.count)} rows, longest ${fmtMs(top().ms.max)}`}</span>{' '}</Show>
          <span>Each measure on a logarithmic scale of its own. Pauses over 30 s are folded.</span>
        </p>
        <VirtualList label="Events by time" rows={rows()} identity={row => row.id} estimate={42}>{slot =>
          <Show when={(slot() as { event?: FlowEvent }).event}
            fallback={<div class={styles.gap}>{'gap' in slot() && fmtDur((slot() as { gap: number }).gap)} without events</div>}>{event => {
            const measure = () => measureOf(event(), mode())
            const cached = () => mode() === 'all' && measure()?.unit === 'tokens' ? tokensFor(event(), 'cached') : undefined
            const label = () => `${rowLabel(event())} at ${stamp(event().ts, true)}`
            return <div class={styles.timeRow}><Tooltip text={describe(event())} class={styles.timeBar}
              label={`${label()}, ${measure() == null ? 'not measured' : measure()!.unit === 'ms' ? `took ${show(measure())}` : `${show(measure())} tokens`}`}
              onClick={() => openAgent(props, props.entry.id, 'flow', event().step_key
                ? { flowRef: { field: 'step_key', id: event().step_key! } } : undefined)}>
                <span>{label()}</span>
                <span class={styles.timeTrack} data-unit={measure()?.unit}>
                  <span class={styles.timeValue} style={{ width: `${length(measure())}%` }}>
                    <span style={{ width: `${measure() && cached() ? cached()! / measure()!.value * 100 : 0}%` }} />
                  </span>
                </span>
                <span>{show(measure())}</span>
            </Tooltip></div>
          }}</Show>
        }</VirtualList>
      </Show>
    </Section>
  }}</Resource>
}
