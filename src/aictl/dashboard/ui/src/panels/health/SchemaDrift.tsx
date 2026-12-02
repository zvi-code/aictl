import { createMemo, createSignal, For, Show } from 'solid-js'
import { parseJsonMaybe, type V2MvHealthRow, type V2SchemaDriftRow } from '../../data/v2'
import { ago, fmtNum, stampSec } from '../../design/format'
import { createTelemetryRead } from '../insights/views'
import { V2HoverCard, V2StateBanner } from '../v2/V2Visuals'
import s from '../v2/v2Panels.module.css'

const tuple = (...values: string[]) => JSON.stringify(values)
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })
function versions(a: string, b: string) {
  if (!a || !b) return a ? -1 : b ? 1 : 0
  const parts = (v: string) => v.replace(/^v(?=\d)/i, '').split('+', 1)[0].split(/-(.*)/s)
  const [av, ap] = parts(a), [bv, bp] = parts(b)
  return collator.compare(bv, av) || (ap && !bp ? 1 : !ap && bp ? -1 : collator.compare(bp || '', ap || ''))
}
function keys(row: V2SchemaDriftRow) {
  const value = parseJsonMaybe(row.unknown_keys)
  return Array.isArray(value) ? value.filter((k): k is string => typeof k === 'string') : []
}
const epoch = (v: number | string | null | undefined) => {
  const n = typeof v === 'string' ? Date.parse(v) / 1000 : v
  return n != null && Number.isFinite(n) ? n : null
}
const groups = <T,>(rows: readonly T[], group: (row: T) => string) => {
  const result = new Map<string, T[]>()
  for (const row of rows) {
    const key = group(row), existing = result.get(key)
    if (existing) existing.push(row)
    else result.set(key, [row])
  }
  return result
}
function cellData(rows: V2SchemaDriftRow[]) {
  const names = new Set(rows.flatMap(keys)), complete = rows.every(r => Array.isArray(parseJsonMaybe(r.unknown_keys)) || r.unknown_count === 0)
  const first = rows.flatMap(r => epoch(r.first_seen_at) ?? []), last = rows.flatMap(r => epoch(r.last_seen_at) ?? [])
  return {
    rows, id: tuple(rows[0].tool || '', rows[0].source_kind || '', rows[0].cli_version || ''),
    count: complete ? names.size : null, samples: rows.every(r => r.sample_count != null) ? rows.reduce((a, r) => a + r.sample_count!, 0) : null,
    entities: [...new Set(rows.map(r => r.entity_type || 'Unspecified entity'))].sort(),
    first: first.length ? Math.min(...first) : null, last: last.length ? Math.max(...last) : null,
  }
}
type Cell = ReturnType<typeof cellData>
function DriftMatrix(props: { rows: V2SchemaDriftRow[] }) {
  const [picked, pick] = createSignal<string | null>(null)
  const columns = createMemo(() => [...new Set(props.rows.map(r => r.cli_version || ''))].sort(versions))
  const matrix = createMemo(() => [...groups(props.rows, r => tuple(r.tool || '', r.source_kind || '')).values()]
    .map(g => ({ tool: g[0].tool || 'Unspecified tool', source: g[0].source_kind || 'Unspecified source',
      cells: new Map([...groups(g, r => r.cli_version || '')].map(([version, rows]) => [version, cellData(rows)])) }))
    .sort((a, b) => collator.compare(a.tool, b.tool) || collator.compare(a.source, b.source)))
  const active = createMemo(() => {
    for (const row of matrix()) for (const cell of row.cells.values()) if (cell.id === picked()) return cell
  })
  const color = (c: Cell) => c.count == null ? 'var(--color-muted)' : c.count >= 5 ? 'var(--color-danger)' :
    c.count ? 'var(--color-warning)' : 'var(--color-success)'
  const [focus, setFocus] = createSignal({ row: 0, col: 0 })
  const moveFocus = (e: KeyboardEvent & { currentTarget: HTMLDivElement }) => {
    const { row, col } = focus(), lastRow = matrix().length - 1, lastCol = columns().length - 1
    const next = { ArrowUp: [row - 1, col], ArrowDown: [row + 1, col], ArrowLeft: [row, col - 1], ArrowRight: [row, col + 1],
      Home: [e.ctrlKey ? 0 : row, 0], End: [e.ctrlKey ? lastRow : row, lastCol] }[e.key]
    if (!next) return
    e.preventDefault()
    const cell = e.currentTarget.querySelectorAll('[role="row"]')[1 + Math.max(0, Math.min(lastRow, next[0]))]
      ?.querySelectorAll<HTMLElement>('[role="gridcell"]')[Math.max(0, Math.min(lastCol, next[1]))]
    ;(cell?.querySelector<HTMLElement>('[role="button"]') ?? cell)?.focus()
  }
  return <>
    <div class={s.pills}><span class={s.ok}>0 · known</span><span class={s.warn}>1–4 · review</span><span class={s.bad}>5+ · high drift</span>
      <span class={s.muted}>· no returned observation</span></div>
    <div class={s.tableWrap}><div role="grid" class={s.v2DriftMatrix} aria-label="Distinct unknown keys by tool, source and CLI version"
      style={{ '--versions': columns().length }} onKeyDown={moveFocus}>
      <div role="row"><div role="columnheader">Tool / source</div><For each={columns()}>{v => <div role="columnheader">{v || 'No version'}</div>}</For></div>
      <For each={matrix()}>{(row, i) => <div role="row"><div role="rowheader">{row.tool}<br /><small class={s.muted}>{row.source}</small></div>
        <For each={columns()}>{(v, j) => {
          const tab = () => focus().row === i() && focus().col === j() ? 0 : -1
          return <div role="gridcell" tabindex={row.cells.has(v) ? undefined : tab()} onFocusIn={() => setFocus({ row: i(), col: j() })}>
          <Show when={row.cells.get(v)} fallback={<span class={s.muted} aria-label="No returned observation">·</span>}>{cell =>
          <V2HoverCard class={s.v2DriftCell} title={`${row.tool} · ${row.source} · ${v || 'No version'}`}
            tabIndex={tab()}
            label={`Inspect ${row.tool} ${row.source} ${v}, ${fmtNum(cell().count)} distinct unknown keys`}
            style={{ color: color(cell()), background: `color-mix(in srgb, ${color(cell())} 13%, var(--color-surface))`,
              'border-color': active()?.id === cell().id ? 'var(--color-focus)' : color(cell()), 'text-align': 'center', 'font-weight': '600' }}
            onClick={() => pick(cell().id)} detail={<dl class={s.v2Facts}><dt>Samples</dt><dd>{fmtNum(cell().samples)}</dd>
              <dt>Entities</dt><dd>{cell().entities.join(', ')}</dd><dt>First seen</dt><dd>{stampSec(cell().first)}</dd>
              <dt>Last seen</dt><dd>{stampSec(cell().last)}</dd></dl>}>{fmtNum(cell().count)}</V2HoverCard>
        }</Show></div>}}</For>
      </div>}</For>
    </div></div>
    <Show when={active()}>{cell => <aside class={`${s.v2Glass} ${s.section}`} aria-label="Pinned schema drift">
      <header class={s.sectionHead}><div><div class={s.v2Eyebrow}>Pinned observation</div>
        <strong>{cell().rows[0].tool} · {cell().rows[0].source_kind} · {cell().rows[0].cli_version || 'No version'}</strong></div>
        <button type="button" class={s.v2Button} onClick={() => pick(null)}>Unpin</button></header>
      <For each={[...groups(cell().rows, r => tuple(r.entity_type || '', r.node_id || '')).values()]}>{g => <div class={s.pills}>
        <strong>{g[0].entity_type || 'Unspecified entity'}</strong><span class={s.v2ClientChip}>{g[0].node_id || 'No machine ID'}</span>
        <For each={[...new Set(g.flatMap(keys))].sort()} fallback={<span class={s.muted}>{g.every(r => r.unknown_count === 0) ? 'No unknown keys' : 'Key names not reported'}</span>}>{k =>
          <code class={s.v2KeyChip}>{k}</code>}</For>
      </div>}</For>
    </aside>}</Show>
  </>
}

const flag = (v: boolean | string | undefined) => v == null ? null : String(v).toLowerCase() === 'true' ? true :
  String(v).toLowerCase() === 'false' ? false : null
function mvStatus(r: V2MvHealthRow) {
  if (flag(r.IsEnabled) === false) return 'Disabled'
  if (flag(r.IsHealthy) === false) return 'Unhealthy'
  return flag(r.IsHealthy) && flag(r.IsEnabled) ? 'Healthy' : 'Unknown'
}
const mvRank = (r: V2MvHealthRow) => mvStatus(r) === 'Healthy' ? 2 : mvStatus(r) === 'Unknown' ? 1 : 0
function Views(props: { rows: V2MvHealthRow[] }) {
  const [selected, select] = createSignal<string>()
  const name = (r: V2MvHealthRow) => tuple(r.SourceTable || '', r.Name || '')
  const active = createMemo(() => props.rows.find(r => name(r) === selected()))
  const ordered = createMemo(() => [...groups(props.rows, r => r.SourceTable || 'No source table').entries()].map(([source, rows]) => ({
    source, rows: rows.sort((a, b) => mvRank(a) - mvRank(b) || collator.compare(a.Name || '', b.Name || '')),
  })).sort((a, b) => mvRank(a.rows[0]) - mvRank(b.rows[0]) || collator.compare(a.source, b.source)))
  return <><div class={s.v2PatternGrid}><For each={ordered()}>{group => <article class={s.v2NodeCard}
    data-status={mvRank(group.rows[0]) === 0 ? 'error' : mvRank(group.rows[0]) === 1 ? 'stale' : 'healthy'}>
    <div class={s.v2Eyebrow}>Source table</div><strong>{group.source}</strong>
    <For each={group.rows}>{r => <button type="button" class={s.v2NodePill} style={{ 'text-align': 'start', 'border-radius': 'var(--radius-control)' }}
      aria-pressed={name(r) === selected() ? 'true' : 'false'} onClick={() => select(name(r))}>
      <span><b class={s.mono}>{r.Name || 'Unnamed view'}</b> <span class={mvRank(r) === 0 ? s.bad : mvRank(r) === 1 ? s.warn : s.ok}>{mvStatus(r)}</span>
        <br /><small>Materialized {epoch(r.MaterializedTo) == null ? 'time unknown' : ago(epoch(r.MaterializedTo))} · {r.LastRunResult || 'No run result'}</small></span>
    </button>}</For>
  </article>}</For></div>
    <Show when={active()}>{r => <aside class={`${s.v2Glass} ${s.section}`} aria-label="Materialized view metadata">
      <header class={s.sectionHead}><strong>{r().Name}</strong><button class={s.v2Button} type="button" onClick={() => select(undefined)}>Close metadata</button></header>
      <dl class={s.v2Facts}><For each={Object.entries(r())}>{([k, v]) => <><dt>{k}</dt><dd>{v == null ? 'Not reported' :
        ['LastRun', 'MaterializedTo', 'EffectiveDateTime'].includes(k) && typeof v === 'number' ? stampSec(v) : String(v)}</dd></>}</For></dl>
    </aside>}</Show>
  </>
}

type Truth = Record<string, number | null | undefined>
function Hygiene(props: { row: Truth }) {
  const checks = createMemo(() => {
    const r = props.row
    const fields = (keys: string[]) => keys.map(k => `${k.replaceAll('_', ' ')}: ${fmtNum(r[k])}`).join(' · ')
    const compare = (name: string, keys: string[], assess: (values: number[]) => boolean, extra: string[] = []) => {
      const values = keys.map(k => r[k])
      return { name, pass: values.every((v): v is number => v != null && Number.isFinite(v)) ? assess(values) : null, info: fields([...keys, ...extra]) }
    }
    const zero = (vs: number[]) => vs.every(n => n === 0)
    return [
      compare('Zero sentinels', ['zero_http_sentinels', 'zero_thinking_ms', 'epoch0_req_ts', 'epoch0_sess_ts', 'epoch0_last_ts', 'mv_null_hour_rows'], zero),
      compare('Canonical model names', ['unknown_models', 'non_canonical_claude', 'non_canonical_sess_model'], zero),
      compare('Anthropic thinking', ['anth_encrypted_only_bug', 'legacy_anth_signature'], zero, ['anth_visible', 'anth_redacted']),
      compare('Skill kinds', ['total_skills', 'invoked_skills', 'ref_skills', 'delivered_ref_skills', 'embedding_skills'],
        ([total, ...kinds]) => total === kinds.reduce((a, n) => a + n, 0)),
      compare('Alias counts', ['total_aliases', 'ahp_chats', 'ahp_spawns'], ([total, chats, spawns]) => chats + spawns <= total),
    ]
  })
  return <div class={s.pills}><For each={checks()}>{c => <V2HoverCard class={`${s.pill} ${c.pass == null ? s.muted : c.pass ? s.ok : s.warn}`}
    title={c.name} detail={c.info}><strong>{c.pass == null ? 'N/A' : c.pass ? '✓ Pass' : '⚠ Warn'}</strong> {c.name}
    <Show when={c.name === 'Alias counts'}> · {fmtNum(props.row.total_aliases)}</Show></V2HoverCard>}</For></div>
}

export default function SchemaDrift() {
  const [all, setAll] = createSignal(false)
  const drift = createTelemetryRead<V2SchemaDriftRow>('/api/v2/schema-drift', () => ({ all: all() ? 1 : 0 }))
  const mvs = createTelemetryRead<V2MvHealthRow>('/api/v2/mv-health', () => ({}))
  const verify = createTelemetryRead<Truth>('/api/v2/verify', () => ({}))
  return <div class={s.wrap}>
    <section class={s.section}><header class={s.sectionHead}><div><div class={s.v2Eyebrow}>Store-wide · independent of board filters</div>
      <h2 class={s.sectionTitle}>Tool × CLI version drift matrix</h2></div>
      <label class={s.v2NodePill}><input type="checkbox" checked={all()} onChange={e => setAll(e.currentTarget.checked)} />Show known entities too</label></header>
      <span class={s.muted}>Distinct unknown key names per tool, source and version. Select a cell to inspect keys by entity and machine.</span>
      <Show when={drift.rows().length} fallback={<V2StateBanner {...drift.banner(all() ? 'Schema observations' : 'Unmapped upstream keys')} />}>
        <DriftMatrix rows={drift.rows()} /></Show>
    </section>
    <section class={s.section}><header class={s.sectionHead}><div><div class={s.v2Eyebrow}>Store-wide · materialization</div>
      <h2 class={s.sectionTitle}>Materialized view health</h2></div><Show when={mvs.ready()}><span class={s.pill}>
        {mvs.rows().filter(r => mvStatus(r) === 'Healthy').length} / {mvs.rows().length} enabled and healthy</span></Show></header>
      <Show when={mvs.rows().length} fallback={<V2StateBanner {...mvs.banner('Materialized views')} />}><Views rows={mvs.rows()} /></Show>
    </section>
    <section class={`${s.v2Glass} ${s.section}`}><div class={s.v2Eyebrow}>Store-wide · data checks</div><h2 class={s.sectionTitle}>Ground-truth hygiene</h2>
      <Show when={verify.rows()[0]} fallback={<V2StateBanner {...verify.banner('Ground-truth checks')} />}>{row => <Hygiene row={row()} />}</Show>
    </section>
  </div>
}
