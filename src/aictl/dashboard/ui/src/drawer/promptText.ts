/**
 * The words of a prompt for a one- or two-line preview, without the markup a harness wraps them in. A session driven by
 * a channel, a scheduled wake or a project router receives its prompts as `<channel source="…">words</channel>`,
 * `<wake …>`, `<project …>`; Claude Code adds `<system-reminder>` blocks and slash-command tags. A preview shows the
 * words; the full text, markup and all, stays on expand.
 */

/** Blocks the harness adds beside the prompt: dropped with their content. */
const DROPPED = ['system-reminder', 'local-command-stdout', 'local-command-stderr', 'local-command-caveat', 'bash-stdout', 'bash-stderr']
/** Wrappers around the user's words, or naming a command: the tags go, their content stays. */
const WRAPPERS = ['channel', 'wake', 'project', 'cross-session-message', 'side-sessions-event', 'teammate-message',
  'task-notification', 'command-name', 'command-args', 'bash-input', 'user-prompt-submit-hook']

const names = (list: readonly string[]) => list.map(name => name.replace(/[-]/g, '\\-')).join('|')
const DROP = new RegExp(`<(${names(DROPPED)})\\b[^>]*>[\\s\\S]*?</\\1\\s*>`, 'gi')
const DROP_OPEN = new RegExp(`<(${names(DROPPED)})\\b[^>]*>[\\s\\S]*$`, 'i')
const TAG = new RegExp(`</?(?:${names(WRAPPERS)})\\b[^>]*?/?>`, 'gi')
const COMMAND_MESSAGE = /<command-message\b[^>]*>[\s\S]*?<\/command-message\s*>/gi
const FIRST_TAG = new RegExp(`<(${names(WRAPPERS)})\\b([^>]*?)/?>`, 'i')

/** The prompt's words with the known harness markup taken out, its spaces folded and empty lines dropped; '' for no text. */
export function promptPreview(text: string | null | undefined): string {
  if (!text) return ''
  // A block cut off by a clipped preview drops to the end: what follows its opening tag is the harness's, not the user's.
  let words = text.replace(DROP, ' ').replace(DROP_OPEN, ' ')
  // "<command-message>review</command-message><command-name>/review</command-name>": the command name says it.
  if (/<command-name\b/i.test(words)) words = words.replace(COMMAND_MESSAGE, ' ')
  // Lines stay (a one-line preview takes the first); spaces fold within each line.
  words = words.replace(/<\/?command-message\b[^>]*>/gi, ' ').replace(TAG, ' ')
    .split(/\r?\n/).map(line => line.replace(/[ \t\f\v]+/g, ' ').trim()).filter(Boolean).join('\n')
  if (words) return words
  // A wrapper with no words inside (a bare wake): name it and its attributes, never show nothing.
  const tag = FIRST_TAG.exec(text)
  return tag ? `${tag[1]}${tag[2].trim() ? ` ${tag[2].trim()}` : ''}` : text.replace(/\s+/g, ' ').trim()
}
