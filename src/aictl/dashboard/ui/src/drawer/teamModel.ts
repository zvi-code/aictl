import type { BoardAgentRow } from '../data/contract.gen'
import { median } from './overviewModel'

export const NO_ROLE = 'No role recorded'

/** The role a subagent ran as: its agent type, else the role the record carries. */
export const roleOf = (agent: Pick<BoardAgentRow, 'agent_type' | 'role'>) => agent.agent_type || agent.role || NO_ROLE
export const modelOf = (agent: Pick<BoardAgentRow, 'primary_model' | 'resolved_model' | 'models'>) =>
  agent.primary_model ?? agent.resolved_model ?? agent.models?.[0] ?? undefined
/** Seconds from start to end, when both are recorded and in order. */
export const durationOf = (agent: Pick<BoardAgentRow, 'started_at' | 'ended_at'>) =>
  agent.started_at != null && agent.ended_at != null && agent.ended_at >= agent.started_at ? agent.ended_at - agent.started_at : undefined

const known = (value: number | null | undefined): value is number => value != null && Number.isFinite(value)
/** A sum of what is recorded; null when no row records the value, so a missing measure never reads as zero. */
export function sumOf(values: readonly (number | null | undefined)[]): number | null {
  const present = values.filter(known)
  return present.length ? present.reduce((total, value) => total + value, 0) : null
}

/** Costliest first; a subagent with no cost after every one that has one. */
export const byCost = (a: Pick<BoardAgentRow, 'cost_usd'>, b: Pick<BoardAgentRow, 'cost_usd'>) =>
  (known(b.cost_usd) ? b.cost_usd : -Infinity) - (known(a.cost_usd) ? a.cost_usd : -Infinity)

export type RoleGroup = {
  role: string
  /** The role's subagents, costliest first. */
  agents: BoardAgentRow[]
  /** The models the role's subagents ran, the most used first. */
  models: string[]
  cost: number | null
  toolCalls: number | null
  failures: number | null
  /** Seconds each subagent ran, for those with a start and an end. */
  durations: number[]
  median?: number
  max?: number
}

/** The subagents grouped by role, the costliest role first. */
export function roleGroups(subagents: readonly BoardAgentRow[]): RoleGroup[] {
  const groups = new Map<string, BoardAgentRow[]>()
  for (const agent of subagents) {
    const role = roleOf(agent)
    groups.set(role, [...(groups.get(role) ?? []), agent])
  }
  return [...groups].map(([role, agents]): RoleGroup => {
    const uses = new Map<string, number>()
    for (const agent of agents) {
      const model = modelOf(agent)
      if (model) uses.set(model, (uses.get(model) ?? 0) + 1)
    }
    const durations = agents.map(durationOf).filter(known)
    return {
      role, agents: agents.slice().sort(byCost),
      models: [...uses].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([model]) => model),
      cost: sumOf(agents.map(agent => agent.cost_usd)),
      toolCalls: sumOf(agents.map(agent => agent.tool_calls)),
      failures: sumOf(agents.map(agent => agent.failures)),
      durations, median: median(durations), max: durations.length ? Math.max(...durations) : undefined,
    }
  }).sort((a, b) => byCost({ cost_usd: a.cost }, { cost_usd: b.cost }) || b.agents.length - a.agents.length || a.role.localeCompare(b.role))
}

/**
 * The session's whole cost, which the role bars are measured against: the session record's cost when it includes its
 * subagents, else that cost and the subagents' together.
 */
export function sessionCost(agent: Pick<BoardAgentRow, 'cost_usd' | 'includes_subagents'> | undefined, subagents: readonly BoardAgentRow[]) {
  const own = agent?.cost_usd
  if (agent?.includes_subagents !== false && known(own)) return own
  return sumOf([own, ...subagents.map(row => row.cost_usd)])
}
