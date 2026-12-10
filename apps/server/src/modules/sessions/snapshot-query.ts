import type { MachineId, SessionId } from '@podium/model'
import { MACHINE_QUERY_KINDS as K, type QueryAnswer } from '@podium/protocol'
import { MachineQueryRefused, type MachineQueryService } from '../machine-queries'
import { defineQueryKind } from '../machine-queries/kinds'

defineQueryKind({ kind: K.sessionSnapshot })

/** A refused read is no bootstrap, just as a timed-out snapshot was. */
export async function sessionSnapshot(
  queries: Pick<MachineQueryService, 'ask'>,
  sessionId: SessionId,
  machineId: MachineId,
): Promise<QueryAnswer<typeof K.sessionSnapshot>> {
  try {
    return await queries.ask(K.sessionSnapshot, machineId, { sessionId })
  } catch (error) {
    if (!(error instanceof MachineQueryRefused)) throw error
    return { sessionId, result: { reason: 'not_running' } }
  }
}
