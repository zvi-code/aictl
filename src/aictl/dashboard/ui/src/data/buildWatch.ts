/** A new dashboard build on the server reloads the page at the same address; a server-only change does not.
 *
 * The server names its build in the live capabilities (`build`: the commit it runs and a hash of the built
 * index.html). The first build the page sees is the one it was loaded with. A later one with another `dist`
 * means `aictl update` brought a new dashboard: the page reloads itself, and since every view's state is in
 * the address, the user lands where they were, with the notice "Updated to <commit>". A new `commit` with
 * the same `dist` changed only the Python side: the page keeps running. */

export interface BuildIdentity {
  commit?: string | null
  commit_time?: number | null
  dist?: string | null
}

export const UPDATED_KEY = 'aictl-updated'
export const BUILD_POLL_MS = 60_000

type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

function identity(value: unknown): BuildIdentity | undefined {
  return value && typeof value === 'object' ? value as BuildIdentity : undefined
}

export function createBuildWatch({ reload = () => location.reload(), storage = sessionStorage as Store | undefined } = {}) {
  let first: BuildIdentity | undefined
  let reloading = false
  return {
    /** Compare a build the server reports; true when the page reloads for it. */
    see(value: unknown): boolean {
      const build = identity(value)
      if (!build || reloading) return false
      if (!first) { first = build; return false }
      if (!build.dist || !first.dist || build.dist === first.dist) return false
      reloading = true
      try { storage?.setItem(UPDATED_KEY, build.commit ?? '') } catch { /* the notice is optional */ }
      reload()
      return true
    },
    get baseline() { return first },
  }
}

export type BuildWatch = ReturnType<typeof createBuildWatch>

/** Ask the server for its build: the check for scopes that hold no live stream open. */
export async function checkBuild(watch: BuildWatch, fetcher: typeof fetch = (input, init) => globalThis.fetch(input, init)) {
  try {
    const answer = await fetcher('/api/live/capabilities', { cache: 'no-store' })
    if (answer.ok) watch.see((await answer.json() as { build?: unknown }).build)
  } catch { /* the server is restarting: the next check sees it */ }
}

/** Check now, every BUILD_POLL_MS while the page is visible, and when it is shown again. */
export function pollBuild(watch: BuildWatch, fetcher?: typeof fetch, intervalMs = BUILD_POLL_MS) {
  const visible = () => typeof document === 'undefined' || document.visibilityState !== 'hidden'
  const tick = () => { if (visible()) void checkBuild(watch, fetcher) }
  tick()
  const timer = setInterval(tick, intervalMs)
  const shown = () => { if (visible()) tick() }
  document.addEventListener('visibilitychange', shown)
  return () => { clearInterval(timer); document.removeEventListener('visibilitychange', shown) }
}

/** The notice of the reload that brought this page, once. */
export function takeUpdatedNotice(storage: Store | undefined = sessionStorage): string | undefined {
  let value: string | null = null
  try {
    value = storage?.getItem(UPDATED_KEY) ?? null
    storage?.removeItem(UPDATED_KEY)
  } catch { return undefined }
  if (value === null) return undefined
  return value ? `Updated to ${value.slice(0, 9)}` : 'Updated to a new dashboard build'
}
