import { createMemo, createSignal, For, Show } from 'solid-js'
import type { BoardProjects } from '../../data/contract.gen'
import { fmtMs, fmtN, fmtNum, fmtRate, fmtUsd } from '../../design/format'
import { InfoBadge, InfoFacts, InfoFooter } from '../../ui/InfoCard'
import { colourSlots, seriesToken } from '../../ui/seriesColours'
import { pathLabels } from '../../ui/Table'
import { RowTable } from '../kinds/Rows'
import { keyedRows, rowAction } from '../kinds/model'
import { States } from '../kinds/States'
import type { PanelProps } from '../types'
import { V2HoverCard } from '../v2/V2Visuals'
import { Choice } from './aControls'
import { isActive } from './agentTree'
import s from './Overview.module.css'

const views = [['cards', 'Cards'], ['table', 'Full table']] as const
const positive = (n: number | null | undefined) => n != null && n > 0
const basis = (p: BoardProjects[number]) => ({ billed: 'Billed', mixed: 'Billed + list estimate', estimate: 'List estimate' })[p.cost_basis ?? 'estimate']

export default function ProjectsPortfolio(props: PanelProps) {
  const [view, setView] = createSignal<typeof views[number][0]>('cards')
  const read = createMemo(() => props.ctx.read({ field: 'projects' }))
  const rows = createMemo(() => keyedRows(read(), ['project']))
  const projects = createMemo(() => rows().map(r => ({ id: r.id, p: r.row as BoardProjects[number] }))
    .sort((a, b) => b.p.tokens - a.p.tokens || a.p.project.localeCompare(b.p.project)))
  const total = createMemo(() => projects().reduce((n, r) => n + r.p.tokens, 0))
  const names = createMemo(() => pathLabels(projects().map(r => r.p.project)))
  const colors = createMemo(() => colourSlots('project', projects().map(r => r.p.project)))
  // A paged agent list cannot establish how many of a project's unlisted agents are active.
  const activity = createMemo(() => {
    const map = new Map<string, { seen: number; active: number }>()
    for (const a of props.ctx.board('agents') ?? []) {
      if (a.placeholder) continue
      const item = map.get(a.project) ?? { seen: 0, active: 0 }
      item.seen++
      if (isActive(a.status)) item.active++
      map.set(a.project, item)
    }
    return map
  })
  return <div class={s.portfolioFrame}><div class={s.controls}><span class={s.note}>{read().state === 'loading' ? 'Loading projects…' :
    Array.isArray(read().value) ? `${fmtN(projects().length)} projects · ranked by tokens` : ''}</span>
    <Choice label="Project portfolio view" items={views} value={view} change={setView} /></div>
    <States result={read} retry={props.ctx.refresh} empty={props.def.empty}>
      <Show when={view() === 'cards'} fallback={<RowTable panel={props} rows={rows()} tableId="projects" label="Project portfolio"
        legacyKeys={{ hidden: 'aictl-panel-columns-projects' }} />}>
        <div class={s.portfolio}><For each={projects()} keyed={r => r.id}>{(record, i) => {
          const p = () => record().p
          const path = () => p().project.replaceAll('\\', '/')
          const name = () => {
            const project = p().project
            return /^[a-z]:[\\/]*$/i.test(project) ? `${project.slice(0, 2)}\\` : names().get(project) || 'No project'
          }
          const active = () => activity().get(p().project)
          const share = () => total() ? p().tokens / total() : 0
          const selected = () => props.ctx.filters().projects.includes(p().project)
          const toggle = () => rowAction(props.def, props.ctx, p())?.run()
          return <article class={`${s.projectCard} ${selected() ? s.selected : ''}`} data-project-card={record().id}>
            <V2HoverCard class={s.projectBody} title={name()} label={`${selected() ? 'Remove' : 'Filter by'} project ${name()}`}
              onClick={p().project ? toggle : undefined} detail={<><InfoFacts rows={[
                { label: 'Project path', value: path(), mono: true }, { label: 'Tokens', value: fmtNum(p().tokens) },
                { label: 'Prompts', value: fmtNum(p().prompts) }, { label: 'Prompt tokens', value: fmtNum(p().prompt_tokens) },
                { label: 'Tokens per prompt', value: fmtNum(p().prompt_tokens_mean) }, { label: 'Tool calls', value: fmtNum(p().tool_calls) },
                { label: 'API errors', value: fmtNum(p().api_errors) }, { label: 'Cost basis', value: p().cost_basis ? basis(p()) : 'Not reported' },
              ]} /><InfoFooter>Board project totals · {fmtRate(share())} of listed project tokens.</InfoFooter></>}>
              <div class={s.cardHead}><strong>{name()}</strong><InfoBadge tone={active()?.active ? 'accent' : 'neutral'}>
                {active()?.seen === p().agents ? `${fmtN(active()!.active)}/${fmtN(p().agents)} active` : countAgents(p().agents)}</InfoBadge></div>
              <div class={s.cardVolume}><b>{fmtN(p().tokens)}</b> tokens <Show when={p().cost_usd != null}>· {fmtUsd(p().cost_usd)}</Show>
                <span>{fmtRate(share())}</span></div>
              <span class={s.track}><i style={{ width: `${share() * 100}%`, '--bar-color': `var(${seriesToken(colors()[i()], i())})` }} /></span>
              <div class={s.pills}>
                <Show when={positive(p().cached_share)}><InfoBadge tone={p().cached_share! >= .8 ? 'ok' : 'warn'}>Cache {fmtRate(p().cached_share)}</InfoBadge></Show>
                <Show when={positive(p().lines_added) || positive(p().lines_removed)}><InfoBadge>
                  <span class={s.add}>{positive(p().lines_added) ? `+${fmtN(p().lines_added)}` : ''}</span>{' '}
                  <span class={s.remove}>{positive(p().lines_removed) ? `−${fmtN(p().lines_removed)}` : ''}</span></InfoBadge></Show>
                <Show when={positive(p().test_runs)}><InfoBadge tone={p().test_passed == null ? 'neutral' : p().test_passed === p().test_runs ? 'ok' : 'bad'}>
                  Tests {p().test_passed == null ? '' : `${fmtN(p().test_passed)}/`}{fmtN(p().test_runs)}</InfoBadge></Show>
                <Show when={positive(p().fail_rate)}><InfoBadge tone={p().fail_rate! >= .05 ? 'bad' : 'warn'}>Err {fmtRate(p().fail_rate)}</InfoBadge></Show>
                <Show when={positive(p().p95_ms)}><InfoBadge>p95 {fmtMs(p().p95_ms)}</InfoBadge></Show>
                <Show when={positive(p().loops)}><InfoBadge tone="warn">Loops {fmtN(p().loops)}</InfoBadge></Show>
              </div>
            </V2HoverCard>
            <button type="button" class={s.sessionLink} onClick={() => {
              props.ctx.navigate({ project: [p().project], repo: null }); props.ctx.jump('sessions')
            }}>Sessions →</button>
          </article>
        }}</For></div>
      </Show>
    </States></div>
}

const countAgents = (n: number) => `${fmtN(n)} ${n === 1 ? 'agent' : 'agents'}`
