/** Test reader for assertions about what a client sees after S6. Raw session
 * assertions still call the server directly; this joins the actual feed homes. */
import { firstAdminMemberId, type SessionMeta } from '@podium/model'
import { asCapabilityRef, asDeviceId } from '@podium/protocol'
import { sessionViews } from '../../../../packages/client-core/src/session-values'
import type { SessionRegistry } from '../live/relay'
import { worldSnapshot } from './bootstrap-snapshot'

export async function clientSessionViews(registry: SessionRegistry, rows?: SessionMeta[]) {
  const userId = await firstAdminMemberId(registry.sessionStore)
  const snapshot = await worldSnapshot(
    registry,
    {
      kind: 'user',
      user: userId,
      device: asDeviceId('test-session-view'),
      capability: asCapabilityRef('test-session-view'),
    },
    ['sessionUserState', 'machine', 'repo'],
  )
  const records = rows ?? (await registry.live.sessions.listSessions(undefined, 'rpc'))
  const views = sessionViews(records, {
    userId,
    userStates: snapshot.sessionUserStates ?? [],
    machines: snapshot.machines ?? [],
    repos: snapshot.repos ?? [],
  })
  // The apps no longer read the record's old state; a server test still asserts on it (POD-9453).
  return views.map((view, at) => {
    const { agentState } = records[at] as SessionMeta
    return { ...view, agentState }
  })
}
