/**
 * HOW AN `on-machine` CALL REACHES THE MACHINE THAT HOLDS THE LOGIN (POD-4750; machine query
 * POD-8028).
 *
 * Built in any server process from its store and its machine query service: the live composition
 * of an `api` or `machine` process (`relay.ts`), or a background worker's job
 * (`ctx.machineQueries`). Everything it reads is stored: the machine rows, and whether a server
 * process holds a machine's link (this one, or the one its `machine_links` row names). The call
 * itself is one `codex.complete` query, asked once; a refusal is thrown as
 * `MachineQueryRefused` and `complete.ts` reports it as its own error. Nothing is retried and
 * nothing of the call is written.
 */
import type { MachineId } from '@podium/model'
import { MACHINE_QUERY_KINDS } from '@podium/protocol'
import type { CodexLoginMachineSource } from '../../codex-machine'
import type { SessionStore } from '../../store'
import type { MachineQueryService } from '../machine-queries/service'
import type { OnMachineTransport } from './complete'
import './codex-query'

export interface OnMachineDeps {
  readonly store: {
    readonly machines: Pick<SessionStore['machines'], 'listMachines'>
    readonly machineLinks: Pick<SessionStore['machineLinks'], 'of'>
  }
  readonly queries: Pick<MachineQueryService, 'ask'>
  /** This process holds the machine's link; absent in a process that holds none. */
  readonly linked?: (machineId: MachineId) => boolean
  /** Ends the query when the caller goes away (a job's signal). */
  readonly signal?: AbortSignal
}

export function onMachineTransport(deps: OnMachineDeps): OnMachineTransport {
  const isOnline = async (machineId: MachineId): Promise<boolean> =>
    deps.linked?.(machineId) === true ||
    (await deps.store.machineLinks.of(machineId)) !== undefined
  return {
    listMachines: async (): Promise<readonly CodexLoginMachineSource[]> =>
      await deps.store.machines.listMachines(),
    isOnline,
    // The fleet default: the first unrevoked machine assigned to run agents whose link is held.
    defaultMachineId: async () => {
      for (const machine of await deps.store.machines.listMachines()) {
        if (machine.revokedAt || !machine.serviceAssignment.agentExecution) continue
        if (await isOnline(machine.id)) return machine.id
      }
      return undefined
    },
    codexComplete: async (machineId, input) =>
      await deps.queries.ask(
        MACHINE_QUERY_KINDS.codexComplete,
        machineId,
        input,
        deps.signal ? { signal: deps.signal } : {},
      ),
  }
}
