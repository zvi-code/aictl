/**
 * What a failed Insights read says on its card: the kind of failure in plain words. The store's own text (the
 * endpoint, the request id, the engine's message) is for a disclosure under it, never the card's message.
 */
const KINDS: [RegExp, string][] = [
  [/timed? ?out|timeout|took too long|E_QUERY_TIMEOUT|\b504\b|deadline/i, 'The store took too long to answer.'],
  [/memory|E_LOW_MEMORY|E_RUNAWAY_QUERY|too many rows|result set too large|E_QUERY_RESULT_SET_TOO_LARGE/i,
    'The question needed more memory than the store gave it.'],
  [/throttl|too many requests|\b429\b|E_CONCURRENT|rate limit|capacity/i, 'The store is busy with other questions.'],
  [/incomplete|continuation/i, 'The store gave an incomplete answer.'],
  [/network|connect|unreachable|ECONN|ENOTFOUND|fetch failed|failed to fetch|name resolution|DNS|socket|SSL|TLS/i,
    'The store could not be reached.'],
  [/unauthori[sz]ed|forbidden|\b401\b|\b403\b|credential|token|sign in|login|AADSTS/i, 'The store refused the sign-in.'],
  [/semantic|syntax|SEM\d+|SYN\d+|BadRequest|\b400\b/i, 'The store could not run this question.'],
]

export function failureText(message: string | undefined): string {
  const text = message ?? ''
  return KINDS.find(([pattern]) => pattern.test(text))?.[1] ?? 'The request failed.'
}
