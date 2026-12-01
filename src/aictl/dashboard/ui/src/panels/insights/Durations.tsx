import { For, Show, untrack } from 'solid-js'
import { fmtHours, fmtNum, fmtShare } from '../../design/format'
import { InsightCard, numberField, textField, type CardProps } from './InsightCard'
import { Bars } from './Bars'
import { Name, opening, opens, type Opens } from './charts/Open'
import { ColourBy, useColourBy, type ColourMode } from './charts/ColourBy'
import { PercentileStrip, type StripChart } from './charts/PercentileStrip'
import {
  durationLine, durationSplit, firstChangeStrip, modelToolLegend, modelRankRows, modelStrip, modelToolRows, sessionLegend,
  sessionStrip, sessionTimeRows, toolRankRows, toolStrip, type RootRow, type ToolRow,
} from './durationsModel'
import { plural, share, toolLabel } from './insightsModel'
import { RepoLegend } from './RepoLegend'
import { hasOther } from './repoSplit'
import {
  distinctRepos, durationHero, MIN_TIMED_SESSIONS, SHOWN, smallText, span, TOOLS_SHOWN, type DurationBody, type DurationRepo,
} from './workModel'
import styles from './Insights.module.css'
import own from './Work.module.css'
import view from './Durations.module.css'

const hours = (value: number | null) => value == null ? 'not reported' : fmtHours(value)

/** What one repository row opens to: every time figure the body carries for it, wall-clock length among them. */
function RepoFacts(props: { repo: DurationRepo }) {
  const facts = (repo: DurationRepo): [string, string][] => [
    ['Sessions with turn times', `${fmtNum(repo.timed)} of ${fmtNum(repo.sessions)}`],
    ['Agent working time', `${hours(repo.agent_ms)} (${share(repo.agent_share)} of all)`],
    ['Working time per session', repo.small ? `fewer than ${MIN_TIMED_SESSIONS} sessions with turn times`
      : `median ${span(repo.p50_agent_ms)}, 90th percentile ${span(repo.p90_agent_ms)}`],
    ['Longest session at work', span(repo.max_agent_ms)],
    ['Waiting for a person', `${hours(repo.wait_ms)} over ${plural(repo.waits, 'wait')}`],
    ['Model request time (summed)', `${hours(repo.model_ms)} over ${plural(repo.requests, 'request')}`],
    ['Tool-call time (summed)', `${hours(repo.tool_ms)} over ${plural(repo.calls, 'call')}`],
    ['Time to the first file change', repo.changed < MIN_TIMED_SESSIONS ? `${plural(repo.changed, 'session')} changed a file`
      : `median ${span(repo.p50_first_change_ms)}, 90th percentile ${span(repo.p90_first_change_ms)}`],
    ['Wall-clock length (open time, not work)', repo.walled < MIN_TIMED_SESSIONS ? `${plural(repo.walled, 'session')} started in the period`
      : `median ${span(repo.p50_wall_ms)}, 90th percentile ${span(repo.p90_wall_ms)}, longest ${span(repo.max_wall_ms)}`],
  ]
  return <div class={own.detail} data-repo-detail>
    <dl class={own.facts}><For each={facts(props.repo)}>{([label, value]) => <div><dt>{label}</dt><dd>{value}</dd></div>}</For></dl>
  </div>
}

/** What the names of the charts open: a repository narrows the page, a tool opens its detail, a model narrows the page. */
const links = (open: Opens) => ({
  repo: <R extends object>(rows: RootRow<R>[]) => opening(rows, row => open.repo(row.root ?? '')),
  tool: <R extends object>(rows: ToolRow<R>[]) => opening(rows, row => open.tool(row.tool ?? '')),
  model: <R extends { key: string }>(rows: R[]) => opening(rows, row => open.model(row.key)),
  /** The repository of one row of the list of every time figure. */
  root: (root: string) => open.repo(root),
})
type Links = ReturnType<typeof links>
/** A strip with its rows passed through `rows` (what their names open). */
const strip = <C extends StripChart>(chart: C, rows: (rows: C['rows']) => StripChart['rows']): StripChart => ({ ...chart, rows: rows(chart.rows) })

function Visual(props: { body: DurationBody; mode: ColourMode; setMode: (mode: ColourMode) => void; link: Links }) {
  const split = () => durationSplit(props.body)
  const mode = (): ColourMode => split() && props.mode === 'repo' ? 'repo' : 'parts'
  const repo = () => mode() === 'repo'
  const shade = ' Each bar in its repository\'s colour; the lighter part is the second.'
  return <>
    <ColourBy parts="Kind of time" value={mode()} onChange={props.setMode} split={split()} />
    <Show when={repo()}>
      <RepoLegend split={props.body} other={hasOther([...props.body.repos, ...props.body.tools, ...props.body.models])} />
    </Show>
    <div class={view.grid}>
      <Bars name="work" title="Working and waiting time per repository (hours)" legend={repo() ? undefined : sessionLegend(props.body)}
        axis={`Length: hours, one linear scale from 0 for every bar.${repo() ? `${shade} First: working; second: waiting.` : ''}`}
        rows={props.link.repo(sessionTimeRows(props.body, mode()))} />
      <Bars name="model-tool" title="Model and tool-call time per repository (hours)" legend={repo() ? undefined : modelToolLegend(props.body)}
        axis={`Length: summed hours, one linear scale from 0.${repo() ? `${shade} First: model requests; second: tool calls.` : ''}`}
        rows={props.link.repo(modelToolRows(props.body, mode()))} />
      <PercentileStrip chart={strip(sessionStrip(props.body, mode()), props.link.repo)} />
      <PercentileStrip chart={strip(firstChangeStrip(props.body, mode()), props.link.repo)} />
      <Show when={props.body.tools.length}>
        <Bars name="tools" title="Tools and programs by summed call time (hours)" rows={props.link.tool(toolRankRows(props.body, mode()))}
          axis={`Length: hours, linear from 0.${repo() ? ' A segment per repository.' : ''}`} />
        <PercentileStrip chart={strip(toolStrip(props.body), props.link.tool)} />
      </Show>
      <Show when={props.body.models.length}>
        <Bars name="models" title="Models by summed request time (hours)" rows={props.link.model(modelRankRows(props.body, mode()))}
          axis={`Length: hours, linear from 0.${repo() ? ' A segment per repository.' : ''}`} />
        <PercentileStrip chart={strip(modelStrip(props.body), props.link.model)} />
      </Show>
    </div>
    <Show when={smallText(props.body.summary.small, `fewer than ${MIN_TIMED_SESSIONS} sessions with turn times`)}>{text =>
      <p class={styles.note} data-small-list>{text()}</p>}</Show>
    <Show when={props.body.tools.length > TOOLS_SHOWN}>
      <p class={styles.note}>{fmtNum(props.body.tools.length - TOOLS_SHOWN)} more tools and programs not drawn.</p>
    </Show>
    <h3 class={styles.subhead}>Each repository: every time figure</h3>
    <ol class={own.rows} aria-label="Session times per repository">
      <For each={props.body.repos.slice(0, SHOWN)}>{repo => <li><details class={own.row} data-repo={repo.name}
        data-small={repo.small ? '' : undefined}>
        <summary>
          <span class={own.name}><Name text={repo.name} open={props.link.root(repo.repo)} /></span><span class={own.kind}>{repo.kind}</span>
          <span class={own.rowText}>worked {hours(repo.agent_ms)} · waited {hours(repo.wait_ms)} · {plural(repo.sessions, 'session')}</span>
        </summary>
        <RepoFacts repo={repo} />
      </details></li>}</For>
    </ol>
    <Show when={props.body.repos.length > SHOWN}>
      <p class={styles.note}>{fmtNum(props.body.repos.length - SHOWN)} more in the data table.</p>
    </Show>
  </>
}

type Row = Record<string, unknown>

const NOTE = 'Agent working time is the sum of a session\'s turns that start in the period, each from its first to its last ' +
  'line (at most 24 hours a turn); it is the time the agent was busy on a request. Waiting for a person is the gap from the end ' +
  'of a turn to the start of the session\'s next turn when a person (or no recorded origin) started it, at most 24 hours a ' +
  'gap; a gap before a turn a script or another agent started is not counted, and a person who walked away counts as waiting. ' +
  'Not measured: how long a person took to read or approve inside a turn, and time between sessions. Wall-clock length (start ' +
  'to end or last activity, for sessions that started in the period) includes the time a session sat open, so it is shown ' +
  'only in the detail. Time to the first change runs from the session start to its first file write. Model and tool times ' +
  'are summed durations of requests and calls; parallel calls overlap, so sums can exceed elapsed time. A call that starts ' +
  'a subagent and any duration over 24 hours are left out. A program is the first word of a command line; other calls go by ' +
  'their tool name; "most time in" names the repository where the tool or program had the most summed time. Too little ' +
  'data: medians of a repository need 5 sessions with turn times (time to the first change: 5 sessions that changed a file); ' +
  'a 95th percentile needs 20 timed calls or requests. Charts show the first 15 repositories by working time and the first ' +
  '10 tools and programs by summed time. The card "Where the time goes" sums the same model and tool times per tool and ' +
  'lists programs; this card splits them by repository and adds working, waiting and first-change times. The page\'s ' +
  'project, tool and model filters apply. Percentiles are of the whole row; they are not split by repository.'

export default function Durations(props: CardProps) {
  const ctx = untrack(() => props.ctx)
  const open = opens(ctx)
  const link = links(open)
  const [mode, setMode] = useColourBy()
  return <InsightCard<DurationBody> {...props} card="durations" tab="flow"
    hero={durationHero}
    finding={durationLine}
    visual={body => <Show when={body.repos.length} fallback={<p class={styles.note}>No session in this period.</p>}>
      <Visual body={distinctRepos(body)} mode={mode()} setMode={setMode} link={link} />
    </Show>}
    note={NOTE}
    table={{
      label: 'Where session time goes by repository',
      rows: body => distinctRepos(body).repos.map((repo): Row => ({
        id: repo.repo, root: repo.repo, name: repo.name, sessions: repo.sessions, agent_ms: repo.agent_ms ?? undefined,
        agent_share: repo.agent_share ?? undefined, wait_ms: repo.wait_ms ?? undefined, model_ms: repo.model_ms ?? undefined,
        tool_ms: repo.tool_ms ?? undefined, p50_agent_ms: repo.p50_agent_ms ?? undefined, p90_agent_ms: repo.p90_agent_ms ?? undefined,
        p50_first_change_ms: repo.p50_first_change_ms ?? undefined, p50_wall_ms: repo.p50_wall_ms ?? undefined,
        small: repo.small ? 'too few sessions' : '',
      })),
      fields: [{ ...textField('name', 'Repository or folder'), action: { label: row => open.repo(String(row.root ?? ''))?.label,
        run: row => open.repo(String(row.root ?? ''))?.run() } }, numberField('sessions', 'Sessions', fmtNum),
        numberField('agent_ms', 'Working time', fmtHours), numberField('agent_share', 'Share', fmtShare),
        numberField('wait_ms', 'Waiting for a person', fmtHours), numberField('model_ms', 'Model time', fmtHours),
        numberField('tool_ms', 'Tool-call time', fmtHours), numberField('p50_agent_ms', 'Median session at work', span),
        numberField('p90_agent_ms', '90th percentile', span), numberField('p50_first_change_ms', 'Median to first change', span),
        numberField('p50_wall_ms', 'Median wall-clock', span), textField('small', 'Evidence')],
    }}
    sessionFields={[textField('tool', 'Tool', row => toolLabel(String(row.tool ?? ''))),
      textField('repo', 'Repository', row => String(row.repo ?? '')),
      numberField('agent_ms', 'Working time', fmtHours), numberField('wait_ms', 'Waiting for a person', fmtHours),
      numberField('model_ms', 'Model time', fmtHours), numberField('tool_ms', 'Tool-call time', fmtHours),
      numberField('first_change_ms', 'To first change', span), numberField('wall_ms', 'Wall-clock', span)]} />
}
