/**
 * ASK THE SERVER WHAT A SESSION ROUTE NAMES (POD-4637).
 *
 * The phone looks a session up by exact id. A short id (`/session/214a3887`)
 * or a birth ref can never match that way, so the screen used to say "not here
 * yet" about a live session. When the replica does not hold the id, this asks
 * `sessions.resolve` — the server's one rule, the same the CLI uses — rather
 * than matching prefixes on the phone.
 *
 * NOT ASKED while the row is present, or while an optimistic spawn is arriving
 * (the server has not confirmed that id yet, and "absent" would be a lie).
 * A failed request answers `unanswered`: the replica's own copy stands, and the
 * screen can offer to ask again.
 */
import { useCallback, useEffect, useState } from 'react'
import { useTrpc } from '../client/hooks'
import type { SessionLinkState } from './session-absence'

export function useSessionLink(
  identifier: string | undefined,
  opts: { present: boolean; spawnPending: boolean },
): { link: SessionLinkState; retry: () => void } {
  const trpc = useTrpc()
  const ask = identifier !== undefined && !opts.present && !opts.spawnPending
  const [answer, setAnswer] = useState<{ identifier: string; state: SessionLinkState } | null>(null)
  const [attempt, setAttempt] = useState(0)
  const retry = useCallback(() => setAttempt((count) => count + 1), [])
  // biome-ignore lint/correctness/useExhaustiveDependencies: `attempt` asks again.
  useEffect(() => {
    if (!ask || identifier === undefined) return
    let live = true
    setAnswer({ identifier, state: { kind: 'resolving' } })
    const question = async () => trpc.sessions.resolve.query({ identifier })
    question().then(
      (state) => {
        if (live) setAnswer({ identifier, state })
      },
      () => {
        if (live) setAnswer({ identifier, state: { kind: 'unanswered' } })
      },
    )
    return () => {
      live = false
    }
  }, [ask, attempt, identifier, trpc])
  if (!ask || !answer || answer.identifier !== identifier) {
    return { link: ask ? { kind: 'resolving' } : { kind: 'idle' }, retry }
  }
  return { link: answer.state, retry }
}
