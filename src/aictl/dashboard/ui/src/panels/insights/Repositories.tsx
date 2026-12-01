import { For, Show, untrack } from 'solid-js'
import { BYTES_PER_TOKEN, fmtN, fmtNum, fmtShare, fmtUsd } from '../../design/format'
import { InsightCard, numberField, textField, type CardProps } from './InsightCard'
import { plural, share, toolLabel } from './insightsModel'
import { BarGrid } from './charts/BarGrid'
import { Name, opens, type Opens } from './charts/Open'
import { repoColumns, repoFill, repoGridFoot, repoGridRows, repoPeriodChart, repoRowColour, REPOS_LINE } from './reposModel'
import { RepoLegend } from './RepoLegend'
import { Bars, Columns } from './WorkCharts'
import { sessionBranch, sessionHover, sessionName } from './sessionName'
import {
  distinctRepos, agentTime, promptTokensHover, promptTokensText, repoBinChart, repoHero, repoLines, repoModelChart, repoName, SHOWN, smallText,
  startedText, type Repo, type RepoBody,
} from './workModel'
import styles from './Insights.module.css'
import mine from './Repositories.module.css'
import own from './Work.module.css'

const money = (value: number | null) => value == null ? 'not reported' : fmtUsd(value)

/** What one repository row opens to: its figures, its models, its spend per bin and its costliest sessions. A model's name
 * narrows the page to the model, a session's opens its flow, a coding tool's narrows the page to the tool. */
function RepoDetail(props: { repo: Repo; range: RepoBody['range']; open: Opens }) {
  const repo = () => props.repo
  // Each fact: its label, its value, and the hover that says what was counted where the value needs one.
  const facts = (): [string, string, string?][] => [
    ['Folders in it', fmtNum(repo().projects)],
    ['Machines', fmtNum(repo().nodes)],
    ['Model requests', `${fmtNum(repo().requests)} (${fmtNum(repo().unpriced)} unpriced)`],
    ['Agent working time', `${agentTime(repo().agent_ms)} in ${fmtNum(repo().timed_sessions)} timed sessions`],
    ['Sessions started', startedText(repo())],
    ['Prompt tokens', repo().prompts ? `${fmtN(repo().prompt_tokens)} estimated in ${plural(repo().prompts, 'prompt')}; per prompt median ` +
      `${promptTokensText(repo().prompt_tokens_p50)}, mean ${promptTokensText(repo().prompt_tokens_mean)}, largest ` +
      promptTokensText(repo().prompt_tokens_max) : 'no prompt to the main agent', promptTokensHover(repoName(repo()), repo(), props.range)],
    ['Sessions that changed nothing', `${fmtNum(repo().idle_sessions)} of ${fmtNum(repo().sessions)}`],
    ['Tool calls failed', `${fmtNum(repo().failed)} of ${fmtNum(repo().calls)} (${share(repo().failed_share)})`],
    ['Test runs', fmtNum(repo().test_runs)],
    ['Files changed', `${fmtNum(repo().files)} (${fmtNum(repo().writes)} writes)`],
    ['Lines', repoLines(repo()) + (repo().lines_unknown ? ` (${fmtNum(repo().lines_unknown)} writes without a count)` : '')],
    ['Commits', `${fmtNum(repo().commits)} in ${plural(repo().commit_sessions, 'session')}`],
    ['Spend per commit', repo().cost_per_commit == null ? 'fewer than 3 commits' : fmtUsd(repo().cost_per_commit)],
    ['Spend per changed file', repo().cost_per_file == null ? 'fewer than 5 files' : fmtUsd(repo().cost_per_file)],
  ]
  const models = () => {
    const chart = repoModelChart(repo()), open = props.open
    return { ...chart, rows: chart.rows.map((row, i) => ({ ...row, open: open.model(repo().models[i]?.model ?? '') })) }
  }
  return <div class={mine.detail} data-repo-detail>
    <dl class={`${own.facts} ${mine.wide}`}><For each={facts()}>{([label, value, hover]) =>
      <div title={hover} data-fact={label}><dt>{label}</dt><dd>{value}</dd></div>}</For></dl>
    <Bars chart={models()} />
    <Show when={repo().bins.length} fallback={<p class={styles.note}>No spend or commit in a bin of this period.</p>}>
      <Columns chart={repoBinChart(repo(), props.range)} />
    </Show>
    <Show when={repo().top_sessions.length}>
      <div class={mine.wide}>
      <h4 class={own.title}>Sessions by spend</h4>
      <ol class={own.sessions} data-sessions>
        <For each={repo().top_sessions}>{session => <li>
          <button type="button" title={sessionHover(session)} onClick={() => props.open.session(session.session_id, sessionName(session))?.run()}>
            {sessionName(session)}<Show when={sessionBranch(session)}> · on {sessionBranch(session)}</Show></button>
          <span><Name text={toolLabel(String(session.tool ?? ''))} open={props.open.product(String(session.tool ?? ''), toolLabel(String(session.tool ?? '')))} /></span>
          <span>{money(session.cost_usd)} · {plural(session.requests, 'request')}</span>
          <span>{plural(session.commits, 'commit')} · {plural(session.files, 'file')} · {agentTime(session.agent_ms)} working</span>
          <span>{fmtNum(session.failed)} of {fmtNum(session.calls)} calls failed</span>
          <Show when={session.scripted != null}><span>{session.scripted ? 'started by a script' : 'started by a person'}</span></Show>
        </li>}</For>
      </ol>
      </div>
    </Show>
  </div>
}

/** The grid of every repository's measures, its totals, then one fold per repository with its detail. */
function Visual(props: { body: RepoBody; open: Opens }) {
  // Row i of the grid is the answer's repository i; its name narrows the page to the repository (by its root).
  const rows = () => {
    const open = props.open, repos = props.body.repos
    return repoGridRows(props.body).map((row, i) => ({ ...row, open: open.repo(repos[i]?.repo ?? '') }))
  }
  const period = () => repoPeriodChart(props.body)
  return <div class={mine.visual}>
    <BarGrid name="repos" label="Work by repository: spend, sessions, agent working time, commits, changed files, spend per commit"
      head="Repository or folder" columns={repoColumns(props.body)} rows={rows()} foot={repoGridFoot(props.body)} />
    <Show when={props.body.repos.length > SHOWN}>
      <p class={styles.note} data-more-repos>{fmtNum(props.body.repos.length - SHOWN)} more in the data table.</p>
    </Show>
    <Show when={smallText(props.body.summary.small)}>{text => <p class={styles.note} data-small-list>{text()}</p>}</Show>
    <Show when={period().chart.columns.length}>
      <div data-repo-weeks>
        <RepoLegend items={period().legend} />
        <Columns chart={period().chart} wide />
      </div>
    </Show>
    <h3 class={styles.subhead}>Each repository: figures, models, spend per week, sessions</h3>
    <ol class={own.rows} aria-label="Repositories and folders by spend">
      <For each={props.body.repos.slice(0, SHOWN)}>{repo => <li><details class={own.row} data-repo={repo.name} data-small={repo.small ? '' : undefined}>
        <summary>
          <Show when={repoRowColour(props.body.repo_order, repo.repo) != null}>
            <span class={mine.swatch} style={{ background: repoFill(repoRowColour(props.body.repo_order, repo.repo)) }} />
          </Show>
          <span class={own.name}><Name text={repo.name} open={props.open.repo(repo.repo)} /></span><span class={own.kind}>{repo.kind}</span>
          <span class={own.rowText}>{money(repo.cost_usd)} · {plural(repo.sessions, 'session')} · {plural(repo.commits, 'commit')}</span>
        </summary>
        <RepoDetail repo={repo} range={props.body.range} open={props.open} />
      </details></li>}</For>
    </ol>
  </div>
}

type Row = Record<string, unknown>

const NOTE = 'A session counts when it made a model request or a tool call in the period; its figures are those of the ' +
  'period. A repository holds its folders, worktrees and sub-folders: a folder belongs to the repository its node\'s Index ' +
  'found on disk for it (git), else to the root a commit made there was filed under, else to the session folder whose agent ' +
  'worked in it as a worktree, else to the folder above .claude/worktrees/<name> or .worktrees/<name>. A folder with no such ' +
  'evidence and no git branch recorded is shown as a folder. Spend is list price, not a bill; a request stored at $0 with ' +
  'tokens is unpriced and not counted. Agent working time is the sum of each turn from its first to its last line (at most ' +
  '24 hours per turn): a session left open between turns adds nothing. Files changed are distinct paths the agents wrote ' +
  '(file write events; a change made outside the session is left out); lines as the tool reported them. A commit is a ' +
  'successful shell call that runs git commit (not a dry run, not printed by echo or searched for by grep); commits made ' +
  'outside an agent\'s shell are not seen. A session changed nothing when it wrote no file and made no commit. Started by a ' +
  'script: the first prompt to the main agent starts with <scheduled-task, or its first 100 characters (at least 20, not a ' +
  'slash command) or its first 40 (digits made equal) open 3 or more sessions of the same node and tool in the period; or ' +
  'the first turn did not come from a person (its origin, where the tool records one, is not human). There is no launch-mode ' +
  'record, so a loop that types a new prompt each time reads as a person. Spend per commit is the repository\'s spend divided ' +
  'by its commits. Prompt tokens: each prompt a person gave the main agent of a session in the period, estimated as its ' +
  `UTF-8 size in bytes over ${BYTES_PER_TOKEN}, rounded up (the estimate the drawer uses), summed per repository; the ` +
  'median and mean are per prompt. The size is the whole prompt as the tool gave it; a prompt stored before whole sizes ' +
  'were kept is sized by its stored text, cut at 8,000 characters, and the hover counts those. Subagent prompts are not ' +
  'counted. Bins are weeks, or whole weeks so the period has at most 8 (all history: a year). Too little data: a ' +
  'repository with fewer than 50 model requests is listed and drawn grey; spend per commit needs 3 commits, per file 5 ' +
  'files. The grid shows the first 15 repositories by spend; each column has its own linear scale from 0 to its largest ' +
  'value among them. A row is drawn in the colour its repository has on every Insights view (each of the 8 repositories ' +
  'with the highest list-price cost has one of its own, which it keeps across periods); any other row is grey. The spend ' +
  'per week stacks those 8 in their colours and every other repository summed as "Other repositories" (how many in ' +
  'brackets), so each column is the spend of every repository in that week. In the sessions bar, solid is started by a person, ' +
  'striped by a script, grey not known. The page\'s project, tool and model filters apply (a model: the ' +
  'sessions that used it, all their figures).'

export default function Repositories(props: CardProps) {
  const open = opens(untrack(() => props.ctx))
  const repo = { label: (row: Row) => open.repo(String(row.id ?? ''))?.label, run: (row: Row) => open.repo(String(row.id ?? ''))?.run() }
  return <InsightCard<RepoBody> {...props} card="repos" tab="flow"
    hero={repoHero}
    finding={body => body.summary.sessions ? REPOS_LINE : 'No agent session made a model request or a tool call in this period.'}
    visual={body => <Show when={body.repos.length} fallback={<p class={styles.note}>No session in this period.</p>}>
      <Visual body={distinctRepos(body)} open={open} />
    </Show>}
    note={NOTE}
    table={{
      label: 'Work by repository',
      rows: body => distinctRepos(body).repos.map((repo): Row => ({
        id: repo.repo, name: repoName(repo), path: repo.repo, sessions: repo.sessions, scripted: repo.scripted, person: repo.person,
        cost_usd: repo.cost_usd ?? undefined, cost_share: repo.cost_share ?? undefined, requests: repo.requests,
        prompts: repo.prompts, prompt_tokens: repo.prompt_tokens, prompt_tokens_p50: repo.prompt_tokens_p50 ?? undefined,
        prompt_tokens_mean: repo.prompt_tokens_mean ?? undefined, prompt_tokens_max: repo.prompt_tokens_max ?? undefined,
        agent_ms: repo.agent_ms ?? undefined, files: repo.files, lines_added: repo.lines_added, lines_removed: repo.lines_removed,
        commits: repo.commits, idle_sessions: repo.idle_sessions, failed_share: repo.failed_share ?? undefined,
        test_runs: repo.test_runs, cost_per_commit: repo.cost_per_commit ?? undefined,
        models: repo.models.map(model => model.model ?? 'not reported').join(', '), small: repo.small ? 'too small' : '',
      })),
      fields: [{ ...textField('name', 'Repository or folder'), action: repo }, { ...textField('path', 'Path'), action: repo },
        numberField('sessions', 'Sessions', fmtNum), numberField('scripted', 'By a script', fmtNum), numberField('person', 'By a person', fmtNum),
        numberField('cost_usd', 'Spend', fmtUsd), numberField('cost_share', 'Share of spend', fmtShare),
        numberField('requests', 'Requests', fmtNum), numberField('prompts', 'Prompts', fmtNum),
        numberField('prompt_tokens', 'Prompt tokens', fmtN), numberField('prompt_tokens_p50', 'Median tokens per prompt', fmtN),
        numberField('prompt_tokens_mean', 'Mean tokens per prompt', fmtN), numberField('prompt_tokens_max', 'Largest prompt', fmtN),
        numberField('agent_ms', 'Agent working time', value => agentTime(value)),
        numberField('files', 'Files changed', fmtNum), numberField('lines_added', 'Lines added', fmtNum),
        numberField('lines_removed', 'Lines removed', fmtNum), numberField('commits', 'Commits', fmtNum),
        numberField('idle_sessions', 'Changed nothing', fmtNum), numberField('failed_share', 'Failed calls', fmtShare),
        numberField('test_runs', 'Test runs', fmtNum), numberField('cost_per_commit', 'Spend per commit', fmtUsd),
        textField('models', 'Models'), textField('small', 'Evidence')],
    }}
    sessionFields={[textField('tool', 'Tool', row => toolLabel(String(row.tool ?? ''))),
      textField('repo', 'Repository', row => String(row.repo ?? '')),
      numberField('cost_usd', 'Spend', fmtUsd), numberField('commits', 'Commits', fmtNum),
      numberField('files', 'Files changed', fmtNum), numberField('agent_ms', 'Agent working time', value => agentTime(value))]} />
}
