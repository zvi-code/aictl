import type { BoardFields } from '../data/contract.gen'
import { fmtCpu, fmtLines, fmtMem, fmtN, fmtRate, fmtShare, fmtUsd, stamp } from '../design/format'

type Board = <K extends keyof BoardFields>(field: K) => BoardFields[K] | undefined

const sum = (values: readonly (number | null)[]) =>
  values.every(value => value != null) ? values.reduce<number>((total, value) => total + value!, 0) : null
const compact = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 0 })

/** What the rail says while a figure of the line is still being read. */
export const READING = 'Reading'

// One line of current values under each Overview section in the rail. An empty
// string hides the line while the selected board has not delivered the field.
// Outside "This node" the KPIs arrive section by section: a figure not there yet
// (undefined, unlike null, which the source reports as missing) reads as being read, never as n/a.
export function sectionSummary(id: string, board: Board, nodes?: number): string {
  const kpis = board('kpis')
  const arrived = (...keys: (keyof NonNullable<typeof kpis>)[]) => kpis != null && keys.every(key => kpis[key] !== undefined)
  switch (id) {
    case 'top': return !kpis ? '' : !arrived('messages', 'tokens') ? READING : `${fmtN(kpis.tokens)} · ${fmtN(kpis.messages)} msgs`
    case 'usage': return !kpis ? '' : !arrived('cost_usd', 'cached_share') ? READING : `${fmtUsd(kpis.cost_usd)} · ${fmtShare(kpis.cached_share)}`
    case 'agents': {
      if (!kpis) return ''
      const attention = board('attention')?.length
      if (attention) return `${fmtN(attention)} ${attention === 1 ? 'needs' : 'need'} attention`
      if (!arrived('running')) return READING
      if (kpis.running > 0) return `${fmtN(kpis.running)} active`
      if (!arrived('idle')) return READING
      return kpis.idle ? `${fmtN(kpis.idle)} idle` : 'Idle'
    }
    case 'sessions': {
      const count = board('scope')?.shown_sessions
      return count == null ? 'Browse history' : `${fmtN(count)} sessions`
    }
    case 'prompts': {
      const total = board('prompts_total'), skills = board('skills')
      if (total == null && !skills) return ''
      const line = [total != null && `${fmtN(total)} prompts`, skills && `${fmtN(skills.length)} skills`].filter(Boolean).join(' · ')
      if (line.length <= 22 || total == null || !skills) return line
      const short = `${compact.format(total)} prompts · ${compact.format(skills.length)} skills`
      return short.length > 22 ? short.replace(' prompts', ' prm') : short
    }
    case 'context': {
      const files = board('memory_files')
      if (!files) return ''
      const memory = files.filter(file => file.category === 'memory').length
      return `${fmtN(memory)} mem · ${fmtN(files.length - memory)} inst`
    }
    case 'tools': return !kpis ? '' : !arrived('tool_calls', 'fail_rate') ? READING : `${fmtN(kpis.tool_calls)} · ${fmtRate(kpis.fail_rate)} err`
    case 'changes': {
      const changes = board('changes'), tests = board('tests')
      if (!changes) return ''
      const { lines_added: added, lines_removed: removed } = changes.totals
      const lines = fmtLines(added, removed)
      if (!tests) return lines
      const runs = tests.reduce((n, t) => n + t.runs, 0), passed = tests.reduce((n, t) => n + t.runs - t.failed, 0)
      const line = `${lines} · ${fmtN(passed)}/${fmtN(runs)} tests`
      if (line.length <= 22) return line
      const short = (n: number | null) => n == null ? 'n/a' : compact.format(n)
      const diff = `+${short(added)} −${short(removed)}`, result = `${short(passed)}/${short(runs)}`
      const compactLine = `${diff} · ${result} tests`
      if (compactLine.length <= 22) return compactLine
      const tight = `${diff.replace(' ', '')} · ✓${result}`
      return tight.length > 22 ? tight.replace(' · ', '·') : tight
    }
    case 'resources': {
      if (nodes != null) return `${fmtN(nodes)} ${nodes === 1 ? 'node' : 'nodes'}`
      const processes = board('processes')
      return processes ? `${fmtCpu(sum(processes.map(row => row.cpu_percent)))} · ${fmtMem(sum(processes.map(row => row.mem_mb)))}` : 'Node health'
    }
    case 'effect': {
      const updated = board('settings_at')
      return updated == null ? 'Configuration sources' : `Updated ${stamp(updated)}`
    }
    case 'sources': {
      const sources = board('sources')
      return sources ? `${sources.filter(source => source.last_data_ts != null).length}/${sources.length} tools active` : 'Collection coverage'
    }
    default: return ''
  }
}
