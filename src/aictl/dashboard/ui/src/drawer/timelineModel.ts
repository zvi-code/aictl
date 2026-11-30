import type { FlowEvent } from '../data/contract.gen'
import { eventIdentity } from './flowModel'

export type TokenMode = 'all' | 'fresh' | 'cached'

const words = (value: string) => value.charAt(0).toUpperCase() + value.slice(1).replace(/_/g, ' ')

/** What a row is about: the subagent's role, the model, the tool, or the kind of event in words. */
export function entityOf(event: FlowEvent) {
  if (event.type.startsWith('subagent')) return event.agent_name || (event.type === 'subagent_end' ? event.from : event.to) || 'Subagent'
  switch (event.type) {
    case 'user_message': return 'Prompt'
    case 'task_prompt': return 'Subagent prompt'
    case 'api_call': return event.model || 'Model call'
    case 'api_response': return event.model || 'Reply text'
    case 'tool_use': return event.to || event.name || 'Tool'
    case 'compaction': return 'Compaction'
    case 'error': return 'Error'
    case 'hook': return event.hook_name || 'Hook'
    case 'session_command': return event.name ? words(event.name) : 'Session command'
    default: return words(event.type)
  }
}

/** A row's own label: its entity, and for a subagent whether it started or ended. */
export function rowLabel(event: FlowEvent) {
  if (event.type === 'subagent_end') return `${entityOf(event)} ${event.outcome || 'ended'}`
  if (event.type.startsWith('subagent')) return `${entityOf(event)} started`
  return entityOf(event)
}

export function tokensFor(event: FlowEvent, mode: TokenMode) {
  if (!event.tokens) return undefined
  const { input, output, cache_read, cache_creation } = event.tokens
  const fresh = [input, output], cached = [cache_read, cache_creation]
  const values = mode === 'fresh' ? fresh : mode === 'cached' ? cached : [...fresh, ...cached]
  return values.some(value => value != null) ? values.reduce<number>((total, value) => total + (value ?? 0), 0) : undefined
}

/** The kinds of row the filter chips are grouped by, in this order. */
export const GROUPS = ['Agents', 'Models', 'Tools', 'Events'] as const
export type Group = (typeof GROUPS)[number]

export function groupOf(event: FlowEvent): Group {
  if (event.type.startsWith('subagent')) return 'Agents'
  if (event.type === 'api_call' || event.type === 'api_response') return 'Models'
  if (event.type === 'tool_use') return 'Tools'
  return 'Events'
}

/** The filter key of an event: its group and its entity, so a tool and an agent of one name are separate chips. */
export const chipKey = (event: FlowEvent) => `${groupOf(event)}\u0000${entityOf(event)}`

/** Each group's entities with their event counts, the busiest first; a group with no event is left out. */
export function chipGroups(events: readonly FlowEvent[]) {
  const groups = new Map<Group, Map<string, number>>()
  for (const event of events) {
    const group = groupOf(event)
    const names = groups.get(group) ?? new Map<string, number>()
    const name = entityOf(event)
    names.set(name, (names.get(name) ?? 0) + 1)
    groups.set(group, names)
  }
  return GROUPS.filter(group => groups.has(group)).map(group => {
    const entities = [...groups.get(group)!].map(([name, count]) => ({ name, count }))
      .map(entity => ({ ...entity, key: `${group}\u0000${entity.name}` }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
    return { group, entities, events: entities.reduce((total, entity) => total + entity.count, 0) }
  })
}

/**
 * What a row's bar measures: a tool call by its duration, every other event by its tokens (in the token mode), or by
 * its duration when it records no tokens at all. Tokens and durations are drawn on scales of their own.
 */
export type Measure = { unit: 'tokens' | 'ms'; value: number }
export function measureOf(event: FlowEvent, mode: TokenMode): Measure | undefined {
  const duration = event.duration_ms != null && event.duration_ms > 0 ? { unit: 'ms' as const, value: event.duration_ms } : undefined
  if (groupOf(event) === 'Tools') return duration
  const tokens = tokensFor(event, mode)
  return tokens != null ? { unit: 'tokens', value: tokens } : event.tokens ? undefined : duration
}

/** Per unit: how many rows it measures and its largest value, the top of that unit's scale. */
export function scales(events: readonly FlowEvent[], mode: TokenMode) {
  const top = { tokens: { count: 0, max: 0 }, ms: { count: 0, max: 0 } }
  for (const event of events) {
    const measure = measureOf(event, mode)
    if (!measure) continue
    top[measure.unit].count++
    top[measure.unit].max = Math.max(top[measure.unit].max, measure.value)
  }
  return top
}

export type Slot = { id: string; event: FlowEvent } | { id: string; gap: number }
export function slotsOf(events: readonly FlowEvent[]) {
  const slots: Slot[] = []
  for (let index = 0; index < events.length; index++) {
    const event = events[index]
    const id = eventIdentity(event)
    if (index && event.ts - events[index - 1].ts > 30) slots.push({ id: `gap:${id}`, gap: event.ts - events[index - 1].ts })
    slots.push({ id, event })
  }
  return slots
}
