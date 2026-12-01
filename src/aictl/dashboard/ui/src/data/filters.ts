// ─── Board filters — time and filters live in the URL ─────────────
// Keys: range (with since and until for custom), tools (shared with every other
// screen), project, model, status, q, and sel (a selected time, "since-until").
// `project` and `repo` are the project filter of the whole interface: one `project` key per chosen
// project, its exact stored value, and one `repo` key per chosen repository, its root folder
// (`?project=/src/a&project=/src/b&repo=/src/aictl`). The server resolves a repository to its worktrees and
// folders. Every per-project request carries both (withProjects).
import { dateLabel } from '../design/format';
import { parseUrlState, rangeToParams, type Range, type TimeWindow, type UrlPatch } from './urlState';

export type Screen = 'board' | 'health' | 'insights' | 'investigations' | 'thinking' | 'index' | 'settings';
export type Filters = ReturnType<typeof parseFilters>;
type Tools = readonly string[] | null;

/** Id, buckets, seconds per bucket, label. */
export const RANGES = [
  { id: '15m', buckets: 15, bucket_s: 60, label: '15 min' },
  { id: '1h', buckets: 12, bucket_s: 300, label: '1 h' },
  { id: '6h', buckets: 12, bucket_s: 1800, label: '6 h' },
  { id: '24h', buckets: 24, bucket_s: 3600, label: '24 h' },
  { id: '7d', buckets: 14, bucket_s: 43200, label: '7 d' },
  { id: '30d', buckets: 30, bucket_s: 86400, label: '30 d' },
  { id: '90d', buckets: 30, bucket_s: 259200, label: '90 d' },
];
/** All stored history: the server resolves the window, from the earliest stored session in scope to now
 * (full_history.py), and the board's answer carries it (`range`). The same words as Insights and the finder. */
export const ALL_HISTORY = { id: 'all', label: 'All history' };
/** The choices of a period picker, in order: the presets, then all history (Custom follows where it is offered). */
export const PERIODS = [...RANGES.map(({ id, label }) => ({ id, label })), ALL_HISTORY];
/** A period's name; all history with the start the board's answer resolved: "All history · since Jul 9, 2026". */
export function periodLabel(range: { id: string; label?: string }, resolved?: { since: number } | null): string {
  const label = PERIODS.find(period => period.id === range.id)?.label ?? range.label ?? range.id;
  return range.id === ALL_HISTORY.id && resolved && resolved.since > 0 ? `${label} · since ${dateLabel(resolved.since)}` : label;
}
const RANGE_BY_ID = Object.fromEntries(RANGES.map(r => [r.id, r]));
const DEFAULT_RANGE = '24h';
export function readScreen(search: string): Screen {
  const screen = new URLSearchParams(search).get('screen');
  return screen === 'settings' || screen === 'health' || screen === 'insights' || screen === 'investigations' || screen === 'thinking'
    || screen === 'index' ? screen : 'board';
}

export function boardLiveRequest(filters: Filters, tools: Tools, screen: Screen, now: number) {
  return {
    query: screen !== 'board' ? '' : boardQuery(filters, tools, filters.sel
      ? { since: Math.floor(filters.sel.since), until: Math.floor(filters.sel.until) }
      : windowOf(filters.range, now)),
    history: screen === 'board',
    requiredTopics: screen === 'health' ? ['runtime.health'] : screen === 'insights' || screen === 'investigations' || screen === 'thinking' || screen === 'index' ? ['runtime.machine'] : screen === 'settings'
      ? ['configuration.file'] : ['history.board', 'runtime.machine'],
  };
}
export const STATUSES = [
  ['all', 'All'], ['active', 'Active now'], ['running', 'Running'], ['looping', 'Looping'],
  ['waiting', 'Waiting for you'], ['idle', 'Idle'], ['ended', 'Ended'], ['failed', 'Failed'],
];
const STATUS_IDS = new Set(STATUSES.map(s => s[0]));

export function parseFilters(search: string) {
  const base = parseUrlState(search);
  const q = new URLSearchParams(search || '');
  let range: Range = { id: DEFAULT_RANGE };
  if (base.range?.id === 'custom') range = base.range;
  else if (base.range && (RANGE_BY_ID[base.range.id] || base.range.id === ALL_HISTORY.id)) range = { id: base.range.id };
  let sel: TimeWindow | null = null;
  const m = /^(\d+(?:\.\d+)?)-(\d+(?:\.\d+)?)$/.exec(q.get('sel') || '');
  if (m && Number(m[2]) > Number(m[1])) sel = { since: Number(m[1]), until: Number(m[2]) };
  const status = q.get('status');
  return {
    range,
    projects: readProjects(q),
    repos: readProjects(q, 'repo'),
    model: q.get('model') || 'all',
    status: status && STATUS_IDS.has(status) ? status : 'all',
    q: q.get('q') || '',
    sel,
  };
}

/** The URL keys that make the board's address say the range it shows: a range it cannot show (an unknown id, a
 * custom range without its times) is replaced by its default, so the address and the picker say that default too. */
export function boardRangePatch(search: string): UrlPatch | undefined {
  const asked = new URLSearchParams(search || '').get('range');
  if (asked == null || asked === parseFilters(search).range.id) return undefined;
  return { range: null, since: null, until: null, sel: null };
}

export function filtersToParams(f: Filters) {
  return {
    ...rangeToParams(f.range.id === DEFAULT_RANGE ? { id: 'live' } : f.range),
    project: f.projects.length ? f.projects : null,
    repo: f.repos.length ? f.repos : null,
    model: f.model && f.model !== 'all' ? f.model : null,
    status: f.status && f.status !== 'all' ? f.status : null,
    q: f.q ? f.q : null,
    sel: f.sel ? Math.floor(f.sel.since) + '-' + Math.floor(f.sel.until) : null,
  };
}

const HOUR_S = 3600;

/** The time window for the API. A preset ends now, rounded up to its bucket or to the next whole hour, whichever is
 * sooner, so repeat calls can match and the window never ends more than an hour after now (a 90 d window rounded to
 * its 3-day bucket ended two days in the future); it starts the range's length before that. All history ends at the
 * next hour; its start (`since` 0 here) is resolved by the server, which the window's `all` asks for. */
export function windowOf(range: Range, nowS = Date.now() / 1000): TimeWindow {
  if (range.id === ALL_HISTORY.id) return { since: 0, until: Math.ceil(nowS / HOUR_S) * HOUR_S, all: true };
  if (range.id === 'custom' && range.since != null && range.until != null) {
    const buckets = 24;
    return { since: Math.floor(range.since), until: Math.floor(range.until), buckets };
  }
  const r = RANGE_BY_ID[range.id] || RANGE_BY_ID[DEFAULT_RANGE];
  const step = Math.min(r.bucket_s, HOUR_S);
  const until = Math.ceil(nowS / step) * step;
  return { since: until - r.buckets * r.bucket_s, until, buckets: r.buckets };
}

/** Board history parameters shared by live and detail reads. Tools null means all, [] means none. */
export function boardQuery(filters: Filters, tools: Tools, win: TimeWindow) {
  const p = new URLSearchParams();
  p.set('since', win.all ? 'all' : String(win.since));
  p.set('until', String(win.until));
  if (win.buckets && !win.all) p.set('buckets', String(win.buckets));
  if (tools) p.set('tool', tools.length ? tools.join(',') : '-');
  for (const project of filters.projects) p.append('project', project);
  for (const repo of filters.repos) p.append('repo', repo);
  if (filters.model !== 'all') p.set('model', filters.model);
  if (filters.status !== 'all') p.set('status', filters.status);
  if (filters.q.trim()) p.set('q', filters.q.trim());
  return p.toString().replace(/%2C/g, ',');
}

export function canClear(f: Filters, tools: Tools) {
  return !!(tools || chosenCount(f) || f.model !== 'all' || f.status !== 'all' || f.sel || f.q);
}
export const clearedFilters = (f: Filters): Filters => ({ ...f, projects: [], repos: [], model: 'all', status: 'all', sel: null, q: '' });

/** The chosen projects (or repositories, `key` repo) of an address: each once, in a stable order; none means every project. */
export function readProjects(q: URLSearchParams, key: 'project' | 'repo' = 'project'): string[] {
  return [...new Set(q.getAll(key).map(value => value.trim()).filter(value => value && value !== 'all'))].sort();
}

/** What the project filter holds: exact projects and repositories. */
export type ProjectChoice = { projects: readonly string[]; repos: readonly string[] };
export const chosenCount = (choice: ProjectChoice) => choice.projects.length + choice.repos.length;

// Routes whose data is not per project: the picker's own list, node reports, actions.
const UNFILTERED = ['/api/board/projects', '/api/board/nodes', '/api/board/action'];

/** *path* with the chosen projects and repositories, for a route of per-project data. Other routes, and a path
 * that already names projects, are returned as they are. */
export function withProjects(path: string, choice: ProjectChoice): string {
  if (!chosenCount(choice) || !(path.startsWith('/api/board/') || path.startsWith('/api/history/')) ||
      UNFILTERED.some(route => path === route || path.startsWith(route + '?'))) return path;
  const [route, search = ''] = path.split('?', 2);
  const query = new URLSearchParams(search);
  if (query.has('project') || query.has('repo')) return path;
  for (const project of choice.projects) query.append('project', project);
  for (const repo of choice.repos) query.append('repo', repo);
  return `${route}?${query}`;
}

/** The hover of a Model menu entry: the spellings the tools stored under this canonical id,
 * or undefined when every tool stored the id itself. */
export function modelReportedAs(
  row: { id: string; reported_as?: readonly { id: string; tools: readonly string[] }[] },
  toolLabel: (id: string) => string,
): string | undefined {
  const spellings = row.reported_as ?? [];
  if (!spellings.some(spelling => spelling.id !== row.id)) return undefined;
  return 'Reported as ' + spellings.map(spelling =>
    spelling.id + (spelling.tools.length ? ` by ${spelling.tools.map(toolLabel).join(', ')}` : '')).join('; ');
}

/** The one id a model is grouped, filtered and shown under, whichever tool spelled it.
 *
 * The same rule as ``canonical_model_id`` in aictl/data/model_pricing.py (test/model_id_cases.json holds
 * the cases both tests read): a Claude id in any letter case, or with a dot instead of a dash in its
 * version, is one id; any other id is returned unchanged. */
export function canonicalModelId(model: string | null | undefined): string {
  if (!model) return '';
  const id = model.trim().toLowerCase();
  return id.startsWith('claude-') ? id.replaceAll('.', '-') : model;
}
