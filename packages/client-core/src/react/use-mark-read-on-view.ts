import type { SessionId } from '@podium/model'
import { useEffect, useRef } from 'react'
import { MARK_READ_ON_VIEW_MS } from '../runtime-root/services/mark-read-service'
import type { SessionView } from '../session-values'

// The debounce constant lives with the engine (whose mark-read reaction is the
// store's live path, #262); re-exported here for existing hook consumers.
export { MARK_READ_ON_VIEW_MS }

const tabIsVisible = (): boolean =>
  typeof document === 'undefined' || document.visibilityState === 'visible'

/**
 * Mark the session the operator is LOOKING AT (the focused, visible pane) read
 * on view (#138). The explicit switch handlers (selectPanel / tab-click / …)
 * only fire on a *change* of pane, so a session that's already the open pane —
 * e.g. the coordinator session the user keeps returning to — never gets marked
 * read and stays bold forever. Re-arm on focus or a newly finished turn.
 * Re-check visibility and unread at fire time so a manual unread mark alone
 * cannot trigger another acknowledgement.
 */
export function useMarkReadOnView({
  session,
  markSessionRead,
  delayMs = MARK_READ_ON_VIEW_MS,
  isVisible = tabIsVisible,
}: {
  /** The focused + visible session, if any. */
  session: SessionView | undefined
  markSessionRead: (sessionId: SessionId) => void
  delayMs?: number
  isVisible?: () => boolean
}): void {
  const sessionId = session?.sessionId
  const turnFinishedAt = session?.turnFinishedAt
  // Latest session read at fire time — so a mid-flight manual mark-unread (which
  // flips `unread` without new activity) is respected, and a session that went
  // read some other way isn't needlessly re-stamped.
  const sessionRef = useRef<SessionView | undefined>(session)
  sessionRef.current = session
  useEffect(() => {
    if (!sessionId || !turnFinishedAt) return
    const timer = setTimeout(() => {
      const s = sessionRef.current
      if (s?.sessionId === sessionId && s.unread === true && isVisible()) {
        markSessionRead(sessionId)
      }
    }, delayMs)
    return () => clearTimeout(timer)
  }, [sessionId, turnFinishedAt, markSessionRead, delayMs, isVisible])
}
