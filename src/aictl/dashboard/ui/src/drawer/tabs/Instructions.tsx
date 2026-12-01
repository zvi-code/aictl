import { createMemo, createSignal, For, Show } from 'solid-js'
import { fmtN, fmtNum, stamp } from '../../design/format'
import { PanelState } from '../../ui/PanelState'
import { FILE_KINDS, howText, instructionFiles, KIND_LABEL, KIND_WHEN, loadMoments, SCOPE_LABEL, untokened, type InstructionFile } from '../instructionFiles'
import { fileDetail, Resource, Section, type TabProps } from '../shared'
import styles from '../drawer.module.css'
import css from '../steer.module.css'

/** How a file was loaded, one colour each: the legend above the rows says which. */
const HOW_COLOUR: Record<string, string> = {
  system_prompt: 'var(--color-series-1)', custom_agent: 'var(--color-series-3)', skill: 'var(--color-series-7)',
}
const howColour = (how: string) => HOW_COLOUR[how] ?? 'var(--color-series-other)'
const plural = (n: number, noun: string) => `${fmtN(n)} ${n === 1 ? noun : `${noun}s`}`

/** The sentence over the files: how many of each kind, how many were loaded, and their share of the system prompt. */
export function filesLead(files: readonly InstructionFile[], systemTokens?: number) {
  const kinds = FILE_KINDS.map(kind => [kind, files.filter(file => file.kind === kind).length] as const).filter(([, n]) => n)
  const loaded = files.filter(file => file.loads.length).length
  const loads = files.reduce((sum, file) => sum + file.loads.length, 0)
  const tokens = files.reduce((sum, file) => sum + (file.tokens ?? 0), 0)
  return {
    kinds: kinds.map(([kind, n]) => `${fmtN(n)} ${n === 1 ? KIND_LABEL[kind].toLowerCase().replace(/s$/, '') : KIND_LABEL[kind].toLowerCase()}`).join(', '),
    loaded: `${fmtN(loaded)} of ${fmtN(files.length)} loaded, ${plural(loads, 'load')} in all`,
    tokens: tokens ? `${fmtNum(tokens)}${systemTokens ? ` of the ${fmtNum(systemTokens)}` : ''} tokens of the last request's system prompt` : undefined,
  }
}

/**
 * The files that steer this agent, by what they are: instruction files, custom agents, skills, prompt files. Each row
 * names the file (a link to it), where it lives, when the session loaded it along its span, and what it took of the
 * last request's context.
 */
export default function Instructions(props: TabProps) {
  const [query, setQuery] = createSignal('')
  return <Resource read={props.detail}>{data => {
    const model = createMemo(() => instructionFiles(data(), props.agent()))
    const shown = createMemo(() => {
      const needle = query().trim().toLowerCase()
      return needle ? model().files.filter(file => `${file.name} ${file.path}`.toLowerCase().includes(needle)) : model().files
    })
    const lead = () => filesLead(model().files, model().systemTokens)
    const biggest = () => Math.max(1, ...model().files.map(file => file.tokens ?? 0))
    // The ways of loading drawn: a mark needs the session's span, so without it the legend names none.
    const hows = () => model().span ? [...new Set(model().files.flatMap(file => file.loads.map(load => load.how)))] : []
    const open = (file: InstructionFile) => props.shell.open(fileDetail(props.shell.ctx, file.path, props.entry.id, 1))
    const at = (ts: number) => {
      const span = model().span
      return span ? `${Math.min(100, Math.max(0, (ts - span[0]) / (span[1] - span[0]) * 100))}%` : '0%'
    }
    return <Section title="Files that steer this agent">
      <Show when={model().files.length} fallback={<PanelState state={data().context_files?.read ? 'empty' : 'unavailable'}
        message="No instruction file, custom agent, skill or prompt file is recorded for this session." />}>
        <p class={css.lead} data-files-lead>{lead().kinds}. <strong>{lead().loaded}</strong>.
          <Show when={lead().tokens}>{text => <> They took <strong>{text()}</strong>.</>}</Show></p>
        <Show when={hows().length}>
          <ul class={css.legend} aria-label="How a file was loaded">
            <For each={hows()}>{how => <li><i class={css.swatch} style={{ '--swatch': howColour(how) }} />{howText(how)}</li>}</For>
            <Show when={model().span}>{span => <li class={css.note}>marks along the session, {stamp(span()[0], true)} to {stamp(span()[1], true)}</li>}</Show>
          </ul>
        </Show>
        <Show when={model().files.length > 12}>
          <label class={styles.field}>Filter by name or folder
            <input type="search" value={query()} onInput={event => setQuery(event.currentTarget.value)} />
          </label>
        </Show>
        <For each={FILE_KINDS.filter(kind => shown().some(file => file.kind === kind))}>{kind => {
          const files = () => shown().filter(file => file.kind === kind)
          const tokens = () => files().reduce((sum, file) => sum + (file.tokens ?? 0), 0)
          return <div class={css.group} data-file-kind={kind}>
            <div class={css.groupHead}>
              <h4>{KIND_LABEL[kind]}</h4>
              <span class={css.count}>{plural(files().length, 'file')} · {fmtN(files().filter(file => file.loads.length).length)} loaded
                {tokens() ? ` · ${fmtNum(tokens())} tokens` : ''}</span>
              <span class={css.note}>{KIND_WHEN[kind]}</span>
            </div>
            <ul class={css.files}>
              <li aria-hidden="true"><span class={css.colHead}>Name</span><span class={css.colHead}>Where</span>
                <span class={css.colHead}>Loaded</span><span class={css.colHead}>In the last request</span></li>
              <For each={files()}>{file => <li data-loaded={file.loads.length ? 'true' : 'false'} data-file={file.name}>
                <span><button type="button" class={css.name} title={`Open ${file.path}`} onClick={() => open(file)}>{file.name}</button>
                  <Show when={file.uses}>{uses => <span class={css.chip} title={`The session used the skill ${plural(uses(), 'time')}`}>{plural(uses(), 'use')}</span>}</Show>
                </span>
                <span title={file.path}><span class={css.chip}>{SCOPE_LABEL[file.scope]}</span><span class={css.folder}>{file.folder}</span></span>
                <span>
                  <Show when={file.loads.length} fallback={<span class={css.count}>not loaded</span>}>
                    <Show when={model().span}>
                      <span class={css.track} role="img" aria-label={`Loaded ${plural(file.loads.length, 'time')}`}>
                        <For each={file.loads}>{load => <i class={css.mark} style={{ 'inset-inline-start': at(load.ts), '--swatch': howColour(load.how),
                          '--band': String(hows().indexOf(load.how)), '--bands': String(hows().length) }}
                          title={`${howText(load.how)} · ${stamp(load.ts, true)}${load.lines != null ? ` · ${fmtN(load.lines)} lines` : ''}`} />}</For>
                      </span>
                    </Show>
                    <span class={css.count} title={file.loads.map(load => `${stamp(load.ts, true)} ${howText(load.how)}`).join('\n')}>
                      {loadMoments(file.loads).length === 1 ? stamp(file.loads[0].ts, true) : `${fmtN(loadMoments(file.loads).length)} loads`}</span>
                  </Show>
                </span>
                <span>
                  <Show when={file.tokens} fallback={<span class={css.count} title={untokened(file).title}>{file.lines != null ? `${fmtN(file.lines)} lines · ` : ''}{untokened(file).text}</span>}>{value => <>
                    <span class={css.size}><i class={css.fill} style={{ 'inline-size': `${value() / biggest() * 100}%` }} /></span>
                    <span class={css.value} title={`${file.estimated ? 'Estimated from the size of its section' : 'Measured'}${file.lines != null ? `; ${fmtN(file.lines)} lines` : ''}`}>
                      {file.estimated ? '≈' : ''}{fmtNum(value())}</span>
                  </>}</Show>
                </span>
              </li>}</For>
            </ul>
          </div>
        }}</For>
        <Show when={!shown().length}><p class={css.note}>No file matches this filter.</p></Show>
        <Show when={data().context_files?.read && data().context_files!.files.length < data().context_files!.total}>
          <p class={css.note}>Showing {fmtN(data().context_files!.files.length)} of {fmtN(data().context_files!.total)} files in scope.</p>
        </Show>
      </Show>
    </Section>
  }}</Resource>
}
