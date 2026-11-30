import { createMemo, createSignal, For, Show, untrack } from 'solid-js'
import type { FlowEvent } from '../../data/contract.gen'
import { fmtDur, fmtMs, fmtN, stamp } from '../../design/format'
import { PanelState } from '../../ui/PanelState'
import { Segmented } from '../../ui/Segmented'
import { Tooltip } from '../../ui/Tooltip'
import { describe, flowModel } from '../flowModel'
import { watchedDetail } from '../liveAgent'
import { agentPath, openAgent, Resource, Section, Stats, type TabProps } from '../shared'
import { chipGroups, entityOf, measureOf, scales, slotsOf, tokensFor, type Measure, type TokenMode } from '../timelineModel'
import { VirtualList } from '../VirtualList'
import styles from '../drawer.module.css'

export default function Timeline(props: TabProps) {
  const read = watchedDetail(untrack(() => props.shell.ctx), 'flow', createMemo(() => props.entry.id),
    createMemo(() => agentPath(props, '/flow')), () => true, untrack(() => props.ended))
  const [mode, setMode] = createSignal<TokenMode>('all')
  const [hidden, setHidden] = createSignal<ReadonlySet<string>>(new Set())
  const toggle = (id: string) => setHidden(previous => {
    const next = new Set(previous)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    return next
  })
  return <Resource read={read}>{data => {
    const events = createMemo(() => flowModel(data().turns, data().summary).events)
    const entities = createMemo(() => [...new Set(events().map(entityOf))].sort())
    const shown = createMemo(() => events().filter(event => !hidden().has(entityOf(event))))
    const rows = createMemo(() => slotsOf(shown()))
    const groups = createMemo(() => chipGroups(events()))
    const top = createMemo(() => scales(shown(), mode()))
    const show = (measure: Measure | undefined) => measure == null ? 'Not available' : measure.unit === 'ms' ? fmtMs(measure.value) : fmtN(measure.value)
    const length = (measure: Measure | undefined) => measure == null ? 0 : Math.log1p(measure.value) / Math.log1p(Math.max(1, top()[measure.unit].max)) * 100
    return <Section title="Timeline">
      <Stats items={[
        { label: 'Duration', value: data().summary?.duration_s == null ? undefined : fmtDur(data().summary.duration_s) },
        { label: 'Shown', value: shown().length }, { label: 'Retained events', value: events().length },
        { label: 'Omitted earlier events', value: data().summary?.omitted_events },
      ]} />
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
          <For each={group().entities} keyed={entity => entity.name}>{entity =>
            <button type="button" class={styles.button} aria-pressed={hidden().has(entity().name) ? 'false' : 'true'}
              title={`${fmtN(entity().count)} ${entity().count === 1 ? 'event' : 'events'} of ${entity().name}`}
              onClick={() => toggle(entity().name)}>{`${entity().name} ${fmtN(entity().count)}`}</button>
          }</For>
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
            const label = () => `${entityOf(event())} at ${stamp(event().ts, true)}`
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
