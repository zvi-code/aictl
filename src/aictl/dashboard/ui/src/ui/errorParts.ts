// A read error in a few words, and the rest for a hover and an expand. A store error carries the whole client
// message and the Kusto client request ID (reader.py: "Kusto view V failed: ... (client request ID: X)"); the
// panel shows which read failed and how, and keeps the full text and the ID one step away.

export type ErrorParts = { summary: string; full: string; requestId?: string }

const REQUEST_ID = /\s*\(client request ID: ([^)]+)\)/i
const VIEW = /Kusto view (\S+) failed: /
// A message longer than this is cut at its first sentence.
const SHORT = 160

function how(text: string) {
  if (/timed?\s*out|timeout/i.test(text)) return 'timed out'
  const status = /\b(?:HTTP|status(?: code)?)\D{0,3}([45]\d\d)\b/i.exec(text)?.[1] ?? /\b(50[0-4]|429)\b/.exec(text)?.[1]
  return status ? `HTTP ${status}` : undefined
}

/** The parts of an error message: a short summary, the full text and the client request ID when it names one. */
export function errorParts(message: string): ErrorParts {
  const full = message.replace(/^Error: /, '').trim()
  const requestId = REQUEST_ID.exec(full)?.[1]?.trim()
  const text = full.replace(REQUEST_ID, '')
  const view = VIEW.exec(text)
  if (view) {
    const kind = how(text.slice(view.index + view[0].length))
    return { summary: `${text.slice(0, view.index)}The ${view[1]} read failed${kind ? ` (${kind})` : ''}.`, full, requestId }
  }
  if (text.length <= SHORT) return { summary: text, full, requestId }
  const end = text.slice(0, SHORT).search(/[.:;](\s|$)[^.:;]*$/)
  return { summary: `${(end > 0 ? text.slice(0, end) : text.slice(0, SHORT)).trim()}…`, full, requestId }
}
