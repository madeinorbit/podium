/**
 * Tests only: a person typed into a session. Since POD-7679 the daemon's keeper sees the
 * keystrokes and reports the session's `sessionActivity` value; the server counts no input of its
 * own, so a test that needs "a touched session" sends that report the way the daemon would.
 */
import { asSessionId, type SessionId } from '@podium/model'
import type { SessionRegistry } from '../live/relay'
import { reportToServer } from './machine-reports'

export async function reportPersonTyped(
  registry: SessionRegistry,
  sessionId: SessionId | string,
  options: { at?: string; submitted?: boolean } = {},
): Promise<void> {
  const at = options.at ?? new Date().toISOString()
  const session = registry.live.sessions.sessions.get(asSessionId(String(sessionId)))
  await reportToServer(registry, registry.sessionStore.hostMachine!.id, 'sessionActivity', {
    sessionId: asSessionId(String(sessionId)),
    active: true,
    // The shell rule: a command line a person submits makes a shell busy.
    busy: options.submitted === true && session?.agentKind === 'shell',
    lastInputAt: at,
    lastHumanInputAt: at,
    lastOutputAt: null,
    activityAt: null,
    submittedAt: null,
    personSubmittedAt: null,
    // The daemon's value store stamps a strictly increasing time (POD-8050); a test report is
    // as new as the input it reports.
    observedAt: at,
  })
}
