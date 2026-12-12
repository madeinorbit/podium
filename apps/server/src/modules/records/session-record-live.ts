/**
 * WHAT `records.session.*` STILL DOES THROUGH THE REGISTRY (POD-8158): kill
 * (`records.session.remove`, POD-8066). The `archived` and `workState` labels are row writes
 * (POD-8156). Installed into the api services' {@link SessionRecordLiveSlot} by the registry of a
 * process with the machine role.
 */
import type { MachineId, SessionId } from '@podium/model'
import type { SessionLifecycle } from '../sessions/lifecycle'
import type { SessionRecordLive } from './session-lifecycle-record'

/** The live half of the session record, read per call (composed after the entry). */
export function sessionRecordLiveFor(
  sessions: () => Pick<SessionLifecycle, 'killSession'>,
  linkedHere: (machineId: MachineId) => boolean,
): SessionRecordLive {
  return {
    linkedHere,
    kill: async (ctx, sessionId: SessionId) => {
      await sessions().killSession(ctx.ledger, { sessionId })
    },
  }
}
