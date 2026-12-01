import { createMemo, createSignal, For, Show, untrack } from 'solid-js'
import type { DetailSessionEvidence, SessionEvidenceRow } from '../../data/contract.gen'
import { fmtNum } from '../../design/format'
import { CodeView } from '../../ui/CodeView'
import { PanelState } from '../../ui/PanelState'
import { varyingColumns } from '../columnModel'
import { retained, stepRows, textStatus, tokenDetail, type StepRow } from '../evidenceModel'
import { NoSession, openAgent, Resource, Rows, Section, sessionPath, Stats, type Reference, type TabProps } from '../shared'
import styles from '../drawer.module.css'
import summary from '../summary.module.css'

const refs: readonly Reference['field'][] = ['turn_id', 'round_id', 'request_id', 'message_id', 'tool_call_id', 'span_id', 'trace_id']
type Column = readonly [string, string, ('timeSec' | 'number' | 'ms')?]
const stepColumns: readonly Column[] = [['ts', 'Time', 'timeSec'], ['step', 'Step'], ['agent_name', 'Agent'], ['called_tool', 'Tool'], ['model', 'Model'],
  ['tokens', 'Tokens', 'number'], ['duration_ms', 'Duration', 'ms'], ['preview', 'Preview'], ['text_words', 'Text']]
const contextColumns: readonly Column[] = [['ts', 'Time', 'timeSec'], ['step', 'Step'], ['model', 'Model'], ['context_tokens', 'Context tokens', 'number'],
  ['before_tokens', 'Before tokens', 'number'], ['after_tokens', 'After tokens', 'number'], ['input_tokens', 'Input tokens', 'number'],
  ['output_tokens', 'Output tokens', 'number'], ['cache_read_tokens', 'Cache read tokens', 'number'], ['reasoning_tokens', 'Reasoning tokens', 'number']]

export function EvidenceBrowser(props: { tab: TabProps; contextGroup?: string; contextOnly?: boolean }) {
  const [offset, setOffset] = createSignal(0)
  const [draft, setDraft] = createSignal('')
  const [query, setQuery] = createSignal('')
  const [kind, setKind] = createSignal('')
  const ctx = untrack(() => props.tab.shell.ctx)
  const [step, setStep] = createSignal(untrack(() => props.tab.entry.flowRef?.field === 'step_key' ? props.tab.entry.flowRef.id : undefined))
  const ref = () => props.tab.entry.flowRef
  const request = () => {
    const reference = ref()
    return sessionPath(props.tab, '/api/session-evidence', {
      q: query(), kind: props.contextOnly ? 'context' : kind(), context_group: props.contextGroup, offset: offset(), limit: 100,
      ...(reference && reference.field !== 'step_key' && { [reference.field]: reference.id, trace_id: reference.traceId }),
    })
  }
  const read = ctx.detail<DetailSessionEvidence>(createMemo(request))
  // What the session holds, to count the steps and to offer only the kinds that occur in it.
  const counted = () => !props.contextOnly && !props.contextGroup
  const counts = ctx.detail<DetailSessionEvidence>(createMemo(() => counted() ? sessionPath(props.tab, '/api/session-evidence', { counts: 1 }) : undefined))
  const total = () => counts()?.data?.total
  const kinds = () => {
    const present = counts()?.data?.kinds?.map(item => ({ kind: item.kind, steps: item.steps, calls: item.calls }))
      ?? [...new Set((read()?.data?.rows ?? []).map(row => row.kind))].map(kind => ({ kind, steps: undefined as number | undefined, calls: undefined }))
    return kind() && !present.some(item => item.kind === kind()) ? [...present, { kind: kind(), steps: 0, calls: undefined }] : present
  }
  const detail = ctx.detail<DetailSessionEvidence>(createMemo(() =>
    step() ? sessionPath(props.tab, '/api/session-evidence', { step_key: step(), offset: 0, limit: 100 }) : undefined))
  const link = (row: SessionEvidenceRow, field: Reference['field'], id: string) =>
    openAgent(props.tab, props.tab.entry.id, 'evidence', { flowRef: { field, id, traceId: field === 'span_id' ? row.trace_id ?? undefined : undefined } })
  // How many steps the list holds as filtered, when the counts say: every step, or every step of the chosen kind.
  const of = () => query() ? undefined : kind() ? counts()?.data?.kinds?.find(item => item.kind === kind())?.steps : total()
  const choose = (value: string) => { setKind(old => old === value ? '' : value); setOffset(0) }
  return <Section title={props.contextOnly ? 'Context measurements' : total() == null ? 'Source steps' : `Source steps · ${fmtNum(total())}`}>
    <Show when={props.tab.session()} fallback={<NoSession message="A native session ID is not available from this source." />}>
      <Show when={step()} fallback={<>
        <form class={styles.bar} role="search" aria-label="Source steps filters" onSubmit={event => {
          event.preventDefault(); setQuery(draft().trim()); setOffset(0)
        }}>
          <label class={styles.field}>Search retained text<input type="search" value={draft()} onInput={event => setDraft(event.currentTarget.value)} /></label>
          <button type="submit" class={styles.button}>Search</button>
        </form>
        <Show when={!props.contextOnly}>
          <div class={summary.chips} role="group" aria-label="Steps by kind">
            <button type="button" class={summary.chip} aria-pressed={kind() ? 'false' : 'true'} onClick={() => choose('')}>
              All kinds<Show when={total() != null}> <span>{fmtNum(total())}</span></Show></button>
            {/* A tool call is two steps (the model's request of it and the tool's start): its chip counts the calls, once each. */}
            <For each={kinds()}>{item => <button type="button" class={summary.chip} aria-pressed={kind() === item.kind ? 'true' : 'false'}
              title={item.calls != null && item.steps != null ? `${fmtNum(item.calls)} calls in ${fmtNum(item.steps)} source steps: a call's request and its start` : undefined}
              onClick={() => choose(item.kind)}>{item.kind.replaceAll('_', ' ')}<Show when={(item.calls ?? item.steps) != null}>
                {' '}<span>{fmtNum((item.calls ?? item.steps)!)}{item.calls != null ? ' calls' : ''}</span></Show></button>}</For>
          </div>
        </Show>
        <Resource read={read}>{data => <>
          <Show when={stepRows(data().rows)}>{rows => <Rows label="Source steps" rows={rows()} identity={['step_key']}
            columns={varyingColumns(props.contextGroup ? contextColumns : stepColumns, rows(), ['ts', 'step'])}
            hints={{ step: (row: StepRow) => `Source: ${row.source}`, tokens: tokenDetail }}
            empty={total() === 0 && !query() && !kind() ? 'Source steps are not imported for this session.' : 'No matching source steps.'}
            actionColumn="step" action={{ label: row => `Inspect step ${row.step_key}`, run: row => setStep(row.step_key) }} />}</Show>
          <div class={styles.bar}>
            <span class={styles.muted}>{data().rows.length ? `Rows ${fmtNum(data().offset + 1)}–${fmtNum(data().offset + data().rows.length)}${of() != null ? ` of ${fmtNum(of())}` : ''}, earliest first` : '0 rows'}</span>
            {/* The rows run from the session's first step: the page before is earlier, the page after later. */}
            <button type="button" class={styles.button} disabled={!offset()} title="The page of steps before these"
              onClick={() => setOffset(old => Math.max(0, old - data().limit))}>Earlier</button>
            <button type="button" class={styles.button} disabled={!data().has_more} title="The page of steps after these"
              onClick={() => setOffset(old => old + data().limit)}>Later</button>
            <Show when={data().has_more || data().offset > 0}><span class={styles.muted}>Sorting a column orders only the rows of this page.</span></Show>
          </div>
        </>}</Resource>
      </>}>
        <button type="button" class={styles.button} onClick={() => setStep(undefined)}>Back to source steps</button>
        <Resource read={detail} part>{data => <Show when={data().rows.find(row => row.step_key === step())}
          fallback={<PanelState state="empty" message="The selected step is not available." />}>{row => <>
          <Stats items={[{ label: 'Input', value: row().input_tokens, unit: 'tokens' },
            { label: 'Output', value: row().output_tokens, unit: 'tokens' }, { label: 'Duration', value: row().duration_ms, unit: 'ms' }]} />
          <p>{[row().kind.replaceAll('_', ' '), row().source, row().phase?.replaceAll('_', ' '), `text ${textStatus(row().text_status)}`]
            .filter(Boolean).join(' · ')}</p>
          <Show when={retained(row()) && (row().text || row().text_preview)} fallback={<PanelState state="unavailable" message="Text not retained." />}>{value =>
            <CodeView label="Source step" text={value()} wrap />
          }</Show>
          <Show when={row().reported_skills?.length}><p>Reported skills: {row().reported_skills?.join(', ')}</p></Show>
          <Show when={row().reported_mcp_servers?.length}><p>Reported MCP servers: {row().reported_mcp_servers?.join(', ')}</p></Show>
          <div class={styles.bar}>
            <button type="button" class={styles.button} onClick={() => openAgent(props.tab, props.tab.entry.id, 'flow',
              { flowRef: { field: 'step_key', id: row().step_key } })}>Open in Flow</button>
            <Show when={row().turn_id}><button type="button" class={styles.button} onClick={() =>
              openAgent(props.tab, props.tab.entry.id, 'turns', { turnId: row().turn_id! })}>Open turn</button></Show>
            <For each={refs}>{field => <Show when={row()[field]}>{id =>
              <button type="button" class={styles.button} title={id()} onClick={() => link(row(), field, id())}>Related {field.replaceAll('_', ' ')}</button>
            }</Show>}</For>
          </div>
        </>}</Show>}</Resource>
      </Show>
    </Show>
  </Section>
}

export default function Evidence(props: TabProps) { return <EvidenceBrowser tab={props} /> }
