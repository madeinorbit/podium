import { asSessionId, type SessionId } from '@podium/model'
import { isShortSessionIdentifier } from '@podium/protocol'
import type { Href } from 'expo-router'
import { useEffect } from 'react'
import { Platform } from 'react-native'
import {
  useSessionContextExit,
  useSessionContextSession,
  useSessionContextSpawnPending,
} from '../client/use-session-context'
import { type ProblemAction, ProblemPage } from '../components/ProblemPage'
import { EmptyState } from '../components/ui'
import { WorkingMark } from '../components/WorkingMark'
import { useRootScreenRouter } from '../navigation/use-root-screen-router'
import {
  type SessionAbsence,
  type SessionLinkState,
  sessionAbsence,
  sessionAbsenceShowsLoader,
  sessionLinkAbsence,
} from './session-absence'
import { useSessionLink } from './session-link'

/**
 * THE SESSION AN ADDRESS NAMES, for every screen under `/session/<id>`: the
 * chat, its terminal and its folder's shell. A short id or birth ref is answered
 * by the server (POD-4637), and `hrefFor` is the address the route should have
 * named; the screen goes there.
 */
export function useAddressedSession(raw: string | undefined, hrefFor: (id: SessionId) => Href) {
  const router = useRootScreenRouter()
  // Route params are raw URL values: the brand is applied here, once (POD-362).
  const sessionId = raw ? asSessionId(raw) : undefined
  const session = useSessionContextSession(sessionId)
  const spawnPending = useSessionContextSpawnPending(sessionId)
  const exitKind = useSessionContextExit(sessionId)
  const { link, retry } = useSessionLink(raw, { present: session !== undefined, spawnPending })
  const named = link.kind === 'session' ? link.sessionId : undefined
  useEffect(() => {
    if (named && named !== sessionId) router.replace(hrefFor(named))
  }, [hrefFor, named, router, sessionId])

  const short = raw !== undefined && isShortSessionIdentifier(raw)
  const absence = sessionLinkAbsence(
    sessionAbsence(sessionId, session, () => exitKind),
    link,
    short,
  )
  return {
    sessionId,
    session,
    spawnPending,
    absence,
    link,
    askAgain: retry,
    /** Nothing can open under this address, or not before the server has named
     *  it. A full id that is merely not here yet may still be on its way. */
    missing: !session && !spawnPending && (short || absence.state !== 'pending'),
  }
}

/** Why an address shows no session, and a way on. */
export function SessionNotHere({
  absence,
  link,
  spawnPending = false,
  askAgain,
  leave,
}: {
  absence: SessionAbsence
  link: SessionLinkState
  spawnPending?: boolean
  askAgain: () => void
  leave: ProblemAction
}) {
  if (Platform.OS === 'web' && absence.state !== 'resolving' && !spawnPending)
    return (
      <ProblemPage
        // The shared copy is a sentence; a page's title takes no full stop.
        title={absence.title.replace(/\.$/, '')}
        detail={absence.body}
        {...(absence.state === 'pending' && link.kind === 'unanswered'
          ? { primary: { label: 'Try again', onPress: askAgain }, secondary: leave }
          : { primary: leave })}
      />
    )
  return (
    <EmptyState
      title={absence.title}
      body={absence.body}
      icon={
        sessionAbsenceShowsLoader(absence, spawnPending) ? (
          <WorkingMark size={24} label="Waiting for session" />
        ) : undefined
      }
    />
  )
}
