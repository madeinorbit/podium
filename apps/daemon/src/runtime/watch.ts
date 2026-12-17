/**
 * THE FINE-WATCH LIFECYCLE (POD-2293).
 *
 * ---------------------------------------------------------------------------
 * WHY THIS IS A LIFECYCLE AND NOT TWO LINES IN A HANDLER
 * ---------------------------------------------------------------------------
 *
 * `handle.watch(level)` hands back a RELEASE FUNCTION, and the contract is
 * explicit about why: "a viewer disconnecting cannot leak a fine watch — an
 * always-on token stream with nobody reading it is the exact cost the two levels
 * exist to avoid." That release has to be held by something with the same
 * lifetime as the session, and dropped when the session goes — which is exactly
 * the state a per-frame handler cannot keep.
 *
 * Three things live here, and each is a leak the naive version has:
 *
 *   1. ONE WATCH PER SESSION, however many frames arrive. The server sends a
 *      DESIRED LEVEL, not an increment, so a repeated `fine` is a no-op rather
 *      than a second refcount nobody will ever release.
 *   2. A RELEASE DEBOUNCE. A viewer navigating between two sessions, or a socket
 *      reclaim, takes the subscriber count to zero and back within a second or
 *      two. Releasing immediately would tear a fine watch down and build it back
 *      up, flushing whatever preview the viewer was mid-way through reading for
 *      no reason they can see. (Until POD-2745 a codex round trip was also a
 *      reconnect each way, which made this a process cost rather than only a
 *      flicker; the flicker is reason enough on its own.)
 *   3. CAPABILITY GATING. A driver that declares only `coarse` produces no
 *      fragments, so a fine watch on it is a refcount that buys nothing. The PTY
 *      family declares exactly that, and the point of gating here is that a
 *      degraded or terminal session takes NO new code path at all.
 *
 * WHAT THIS DOES NOT DO IS WAIT. `watch('fine')` resolves when the refcount
 * moves, and every driver that declares `fine` now gates its fragments on that
 * same count — so the level is live when the promise settles, mid-turn or not
 * (POD-2745; codex used to need a reconnect and declined while a turn was open,
 * which is exactly why the first turn a viewer joined never streamed). There is
 * still nothing to await beyond the call itself and nothing to report: the
 * contract exposes no "which level is live now", and frames arriving is the
 * answer.
 */

import type { AgentSessionHandle, DriverCapabilities } from '@podium/harness/driver/host'
import { createLogger } from '@podium/logger'
import type { SessionId } from '@podium/model'
import type { RuntimeWatchLevel } from '@podium/protocol/daemon'

const log = createLogger('daemon:runtime-watch')

/** How long a session keeps its fine watch after the last viewer leaves. Sized
 *  for navigation and socket reclaim, not for idling: a viewer who left for good
 *  costs at most this much of a token stream nobody reads. */
export const FINE_WATCH_RELEASE_DELAY_MS = 30_000

export interface RuntimeWatchLifecycle {
  /** Reconcile one session's desired level. Idempotent and last-write-wins;
   *  a `fine` for a watch already held only resends the text in progress. */
  want(sessionId: SessionId, level: RuntimeWatchLevel): void
  /** Drop this session's watch NOW, debounce and all — the session is going
   *  away, or its binding was replaced and the release function belongs to a
   *  handle that no longer exists. */
  forget(sessionId: SessionId): void
  /**
   * Ask every session holding a fine watch to send its text still being written
   * again (POD-9051). Called once a new link has replayed the outbox: the
   * fragments sent while the link was down are gone, and the viewer's row has
   * to be made whole again from a snapshot.
   */
  resendInProgress(): void
  dispose(): void
  /** Sessions currently holding a fine watch. Test seam and diagnostics. */
  held(): readonly SessionId[]
}

export interface RuntimeWatchLifecycleDeps {
  handleFor(sessionId: SessionId): AgentSessionHandle | undefined
  /** The driver's declaration for this session, or undefined when it cannot be
   *  resolved — which is treated as "not capable", because acquiring a watch on
   *  a driver whose declaration we cannot read is the one case where guessing
   *  costs a stream nobody asked for. */
  capabilitiesFor(sessionId: SessionId): DriverCapabilities | undefined
  releaseDelayMs?: number
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>
  clearTimer?: (handle: ReturnType<typeof setTimeout>) => void
}

interface Entry {
  release?: () => void
  acquiring: boolean
  /** The level the server last asked for. Re-read after every await, because a
   *  viewer can leave while `watch()` is still resolving. */
  wanted: RuntimeWatchLevel
  releaseTimer?: ReturnType<typeof setTimeout>
}

export function createRuntimeWatchLifecycle(
  deps: RuntimeWatchLifecycleDeps,
): RuntimeWatchLifecycle {
  const entries = new Map<SessionId, Entry>()
  const delay = deps.releaseDelayMs ?? FINE_WATCH_RELEASE_DELAY_MS
  const setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms))
  const clearTimer = deps.clearTimer ?? ((handle) => clearTimeout(handle))

  const supportsFine = (sessionId: SessionId): boolean =>
    deps.capabilitiesFor(sessionId)?.observation.watchLevels.includes('fine') === true

  const resend = (sessionId: SessionId, handle: AgentSessionHandle | undefined): void => {
    try {
      handle?.resendInProgress?.()
    } catch (err) {
      // Liveness only: the next snapshot makes the row whole.
      log.warn('in-progress text resend failed', { err, sessionId })
    }
  }

  const cancelPendingRelease = (entry: Entry): void => {
    if (entry.releaseTimer === undefined) return
    clearTimer(entry.releaseTimer)
    entry.releaseTimer = undefined
  }

  const releaseNow = (sessionId: SessionId, entry: Entry): void => {
    cancelPendingRelease(entry)
    const release = entry.release
    entry.release = undefined
    if (release) {
      try {
        release()
        log.debug('fine watch released', { sessionId })
      } catch (err) {
        // A release that throws must not take the daemon with it. The refcount
        // is the driver's, and a driver that failed to decrement it has a bug
        // this frame cannot fix.
        log.warn('fine watch release failed', { err, sessionId })
      }
    }
    if (!entry.acquiring) entries.delete(sessionId)
  }

  return {
    want(sessionId, level) {
      if (level === 'fine' && !supportsFine(sessionId)) {
        // A coarse-only driver. Not an error and not worth a log line per
        // subscribe: the chat renders complete items, which is the documented
        // degradation for a family that cannot produce a token stream.
        return
      }
      const entry = entries.get(sessionId) ?? { acquiring: false, wanted: level }
      entry.wanted = level
      entries.set(sessionId, entry)

      if (level === 'coarse') {
        if (!entry.release && !entry.acquiring) {
          entries.delete(sessionId)
          return
        }
        if (entry.releaseTimer !== undefined) return
        entry.releaseTimer = setTimer(() => {
          const live = entries.get(sessionId)
          // RE-READ, never remembered: a viewer that came back during the
          // debounce has already set `wanted` to fine, and tearing the watch
          // down now would be acting on a decision that has been reversed.
          if (!live || live.wanted !== 'coarse') return
          releaseNow(sessionId, live)
        }, delay)
        return
      }

      cancelPendingRelease(entry)
      if (entry.acquiring) return
      if (entry.release) {
        // ASKED AGAIN WHILE HELD (POD-9051): a new server process, or a viewer
        // that came back, is starting its rows from nothing. The watch is
        // unchanged; the text written so far is sent again.
        resend(sessionId, deps.handleFor(sessionId))
        return
      }
      const handle = deps.handleFor(sessionId)
      if (!handle) {
        entries.delete(sessionId)
        return
      }
      entry.acquiring = true
      void handle
        .watch('fine')
        .then((release) => {
          const live = entries.get(sessionId)
          if (live) live.acquiring = false
          // THE WINDOW THIS CLOSES. `watch()` is async, and everything can have
          // changed while it resolved: the session may have been forgotten, or
          // the last viewer may have left. Releasing immediately in either case
          // is the difference between a watch and a leak.
          if (!live || live.wanted !== 'fine') {
            try {
              release()
            } catch (err) {
              log.warn('fine watch release failed', { err, sessionId })
            }
            if (live && !live.release) entries.delete(sessionId)
            return
          }
          live.release = release
          // THE TEXT WRITTEN BEFORE THE WATCH (POD-9051). Nothing was sent
          // while nobody watched, so a viewer who opened the chat mid-answer
          // starts from a snapshot of all of it.
          resend(sessionId, handle)
          // THE INVARIANT'S ONE OBSERVABLE. "Fine must not stay on with nobody
          // watching" is not checkable from outside this file otherwise: the
          // frames it gates are the driver's, and their absence looks exactly
          // like an idle agent. Debug rather than info — one pair per chat
          // open/close is noise on a busy machine and evidence on a quiet one.
          log.debug('fine watch acquired', { sessionId })
        })
        .catch((err: unknown) => {
          const live = entries.get(sessionId)
          if (live) {
            live.acquiring = false
            if (!live.release) entries.delete(sessionId)
          }
          // Best-effort by contract: a watch that could not be acquired means
          // the chat renders complete items. Logged, never escalated.
          log.warn('fine watch acquire failed', { err, sessionId })
        })
    },

    forget(sessionId) {
      const entry = entries.get(sessionId)
      if (!entry) return
      entry.wanted = 'coarse'
      releaseNow(sessionId, entry)
      entries.delete(sessionId)
    },

    dispose() {
      for (const [sessionId, entry] of [...entries]) {
        entry.wanted = 'coarse'
        releaseNow(sessionId, entry)
      }
      entries.clear()
    },

    resendInProgress() {
      for (const [sessionId, entry] of entries) {
        if (entry.release !== undefined) resend(sessionId, deps.handleFor(sessionId))
      }
    },

    held: () => [...entries].filter(([, e]) => e.release !== undefined).map(([id]) => id),
  }
}
