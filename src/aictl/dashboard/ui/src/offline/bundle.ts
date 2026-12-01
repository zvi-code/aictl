import type { OfflineMeta } from './mode'

/** One saved answer: what the server sent for a GET. */
export interface SavedAnswer { status: number; type: string; body: string }
/** The answers of an offline copy, by answerKey. */
export type Answers = Record<string, SavedAnswer>

/** Where the saved data goes in the offline page (offline.html): the first occurrence, before the inlined script. */
export const DATA_MARK = '<!--aictl-offline-data-->'
export const DATA_ID = 'aictl-offline'

async function piped(bytes: Uint8Array, transform: CompressionStream | DecompressionStream) {
  const stream = new Blob([bytes as BlobPart]).stream().pipeThrough(transform)
  return new Uint8Array(await new Response(stream).arrayBuffer())
}

export function toBase64(bytes: Uint8Array) {
  let text = ''
  for (let at = 0; at < bytes.length; at += 0x8000) text += String.fromCharCode(...bytes.subarray(at, at + 0x8000))
  return btoa(text)
}

export function fromBase64(text: string) {
  const raw = atob(text)
  const bytes = new Uint8Array(raw.length)
  for (let at = 0; at < raw.length; at++) bytes[at] = raw.charCodeAt(at)
  return bytes
}

/** The answers as gzip in base64: the form they take inside the page. */
export async function packAnswers(answers: Answers) {
  return toBase64(await piped(new TextEncoder().encode(JSON.stringify(answers)), new CompressionStream('gzip')))
}

export async function unpackAnswers(packed: string): Promise<Answers> {
  return JSON.parse(new TextDecoder().decode(await piped(fromBase64(packed), new DecompressionStream('gzip'))))
}

/** JSON that cannot end the script element it is written in. */
const scriptJson = (value: unknown) => JSON.stringify(value).replace(/</g, '\\u003c')

/** The offline page with the saved copy in it. */
export function offlinePage(template: string, meta: OfflineMeta, packed: string) {
  const at = template.indexOf(DATA_MARK)
  if (at < 0) throw new Error('The offline page from the server has no place for the saved data.')
  const data = `<script type="application/json" id="${DATA_ID}">${scriptJson({ meta, answers: packed })}</script>`
  const title = `<title>${meta.title.replace(/[<>&"]/g, ch => `&#${ch.charCodeAt(0)};`)} · aictl offline copy</title>`
  return (template.slice(0, at) + data + template.slice(at + DATA_MARK.length)).replace(/<title>[^<]*<\/title>/, () => title)
}

/** The saved copy of this page, when it is an offline copy. */
export async function readOfflineCopy(doc: Document): Promise<{ meta: OfflineMeta; answers: Answers } | undefined> {
  const element = doc.getElementById(DATA_ID)
  if (!element?.textContent) return
  const { meta, answers } = JSON.parse(element.textContent) as { meta: OfflineMeta; answers: string }
  return { meta, answers: await unpackAnswers(answers) }
}
