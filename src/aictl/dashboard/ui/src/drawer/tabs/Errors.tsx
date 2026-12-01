import { createMemo, For, Show } from 'solid-js'
import { detailNoun, detailText, fmtN, fmtUsd, stampSec, toolDetailLabel } from '../../design/format'
import { ToolName } from '../NameLink'
import { Name } from '../../panels/insights/charts/Open'
import { failureKinds, failureTotals, listedFailures } from '../failureKindsModel'
import { failureRow } from '../failureModel'
import { listPages, MoreRows } from '../listPages'
import { openAgent, Resource, Rows, Section, Stats, type TabProps } from '../shared'
import drawer from '../drawer.module.css'
import styles from '../failureKinds.module.css'

/** The groups of a failure kind named in its line; the rest are counted. */
const GROUPS_SHOWN = 5

export default function Errors(props: TabProps) {
  // The server lists the 200 newest failures; the older ones are read page by page, in time order.
  const errors = listPages(props, 'errors', createMemo(() => props.detail()?.data?.errors),
    createMemo(() => props.detail()?.data?.pages?.errors))
  return <Resource read={props.detail}>{data => {
    const kinds = createMemo(() => failureKinds(errors.rows(), data().tool_totals))
    const whole = createMemo(() => failureTotals(data().totals, data().agent?.failures))
    const counts = createMemo(() => listedFailures(errors.rows().length, whole().total))
    const largest = () => Math.max(1, ...(kinds() ?? []).map(kind => kind.count))
    const scope = () => counts().partial ? `${fmtN(counts().listed)} of ${fmtN(counts().total)} listed` : undefined
    return <Section title="Failures and loops">
      <Stats items={[
        { label: 'Failures', value: counts().total, detail: scope() ?? 'Failed tool calls and failed model requests' },
        { label: 'Failed tool calls', value: whole().toolCalls, detail: 'As the header and Flow count them' },
        ...(whole().requests != null ? [{ label: 'Failed model requests', value: whole().requests }] : []),
        { label: 'Kinds', value: kinds()?.length, detail: counts().partial ? `in the ${fmtN(counts().listed)} listed` : undefined },
      ]} />
      <Show when={data().loop} fallback={<Show when={data().loop === null}><p class={drawer.muted}>No loop detected</p></Show>}>{loop => <>
        <Stats items={[{ label: 'Loop repeats', value: loop().repeats }, { label: 'Loop tokens', value: loop().tokens },
          { label: 'Loop cost', value: loop().cost_usd != null ? fmtUsd(loop().cost_usd) : undefined }]} />
        <p role="status">{loop().pattern}</p>
      </>}</Show>
      <Show when={kinds()?.length}>
        <p class={styles.legend}><span class={styles.swatch} />
          {`Failures of each kind${counts().partial ? `, among the ${fmtN(counts().listed)} listed` : ''}; one scale from 0 to ${fmtN(largest())}`}</p>
        <ol class={styles.kinds} aria-label="Failure kinds">
          <For each={kinds()} keyed={kind => kind.key}>{kind => <li class={styles.kind} data-kind={kind().key}>
            <span class={styles.message}><Name text={kind().message ?? kind().tool ?? 'Failure'} title={kind().message}
              open={{ label: `Open all failures like this one: ${kind().tool ?? 'failure'}`, run: () => props.shell.open({ type: 'error', key: kind().key }) }} /></span>
            <span class={styles.count} data-count>{fmtN(kind().count)}</span>
            <span class={styles.lane} role="img" aria-label={`${fmtN(kind().count)} failures of this kind`}>
              <span class={styles.fill} style={{ 'inline-size': `${(kind().count / largest() * 100).toFixed(2)}%` }} />
            </span>
            <span class={styles.facts}>
              <span data-tool><Show when={kind().toolName} fallback={kind().tool}>{name =>
                <Name text={kind().tool ?? name()} open={{ label: `Open tool ${kind().tool}: its calls, failures and sessions`,
                  run: () => props.shell.open({ type: 'tool', name: name() }) }} />}</Show></span>
              <span data-times title={`First ${stampSec(kind().first)}, last ${stampSec(kind().last)}`}>
                {kind().first === kind().last ? stampSec(kind().first) : `${stampSec(kind().first)} – ${stampSec(kind().last)}`}</span>
              <Show when={kind().toolCalls != null}>
                <span data-share title={`In the whole session, ${fmtN(kind().toolFailed)} of the ${fmtN(kind().toolCalls)} calls of ${kind().tool} failed`}>
                  {`${fmtN(kind().toolFailed)} of ${fmtN(kind().toolCalls)} ${kind().tool} calls failed`}</span>
              </Show>
              <Show when={kind().toolName && kind().groups.length}>
                <span data-groups>{'By '}{detailNoun(kind().groups)}{': '}<For each={kind().groups.slice(0, GROUPS_SHOWN)}>{(group, index) => <>
                  {index() ? ' · ' : ''}<ToolName name={kind().toolName!} group={group} text={detailText(group.kind, group.detail)} open={props.shell.open}
                    hover={`${toolDetailLabel(kind().toolName, group.kind, group.detail)}: ${fmtN(group.count)} of the ${fmtN(kind().count)} listed failures of this kind`} />
                  {` ${fmtN(group.count)}`}</>}</For>
                  {kind().groups.length > GROUPS_SHOWN ? ` · ${fmtN(kind().groups.length - GROUPS_SHOWN)} more` : ''}</span>
              </Show>
            </span>
          </li>}</For>
        </ol>
      </Show>
      <details class={styles.more}>
        <summary>{`Each listed failure${scope() ? ` (${scope()})` : data().errors ? ` (${fmtN(errors.rows().length)})` : ''}`}</summary>
        <Rows label="Failures" rows={errors.rows().slice().sort((a, b) => (b.ts ?? 0) - (a.ts ?? 0)).map(failureRow)} identity={['ts', 'key']}
          columns={[['ts', 'Time', 'timeSec'], 'tool', 'message']} actionColumn="ts"
          action={{ label: row => `Open the step of the failure at ${stampSec(row.ts)} in Flow`,
            run: row => openAgent(props, props.entry.id, 'flow', { failedAt: row.ts }) }}
          columnActions={{ message: { label: row => `Open all failures like this one: ${row.tool ?? row.key}`,
            run: row => props.shell.open({ type: 'error', key: row.key }) } }} />
      </details>
      <MoreRows pages={errors} noun="failures" total={counts().total} />
    </Section>
  }}</Resource>
}
