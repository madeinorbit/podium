/**
 * The first route's reveal, as a promise for work that draws nothing on the
 * first screen (POD-2666). Pool attachments that the launch screen does not
 * read wait for it, so they no longer share the JS thread with the attachments
 * and layout the first frame needs. Slow startup must not turn a timer into
 * permission for offscreen work to interrupt that frame. A departed principal
 * cancels its own wait; sign-in, pairing and recovery routes reveal normally.
 */
let reached = false
const waiting = new Set<() => void>()

/** Called once by the launch boundary after its overlay is removed. */
export function markFirstRoute(): void {
  if (reached) return
  reached = true
  for (const resolve of [...waiting]) resolve()
  waiting.clear()
}

/** For React readers (useSyncExternalStore): whether the first route has laid out. */
export function firstRouteReached(): boolean {
  return reached
}

export function subscribeFirstRoute(listener: () => void): () => void {
  if (reached) return () => {}
  waiting.add(listener)
  return () => waiting.delete(listener)
}

interface FirstRouteOwner {
  readonly isDisposed: boolean
  onDispose?(run: () => void): () => void
}

/** True after reveal; false if this principal leaves before it. */
export function afterFirstRoute(owner?: FirstRouteOwner): Promise<boolean> {
  if (owner?.isDisposed) return Promise.resolve(false)
  if (reached) return Promise.resolve(true)
  return new Promise((resolve) => {
    let settled = false
    let unsubscribe: (() => void) | undefined
    const finish = (revealed: boolean) => {
      if (settled) return
      settled = true
      waiting.delete(done)
      unsubscribe?.()
      resolve(revealed)
    }
    const done = () => finish(true)
    waiting.add(done)
    unsubscribe = owner?.onDispose?.(() => finish(false))
    // Runtime owners can report disposal synchronously during registration.
    if (settled) unsubscribe?.()
  })
}
