/** Checkout discovery uses the workspace's query service in every server process. */
import {
  HOST_REPOS,
  type MachineId,
  machineRejectionMessage,
  structuralEligibility,
} from '@podium/model'
import {
  MACHINE_QUERY_KINDS,
  type MachineQueryReason,
  type QueryAnswer,
  type QueryRequest,
} from '@podium/protocol'
import { defineQueryKind } from '../machine-queries/kinds'
import { MachineQueryRefused } from '../machine-queries/refusal'
import type { AskOptions, MachineQueryService } from '../machine-queries/service'

const kind = MACHINE_QUERY_KINDS.checkoutScan
export type ScanReposResult = QueryAnswer<typeof kind>
export type CheckoutScanUnavailable = { reason: MachineQueryReason; message: string }
export type CheckoutScanResult = ScanReposResult | CheckoutScanUnavailable

defineQueryKind({
  kind,
  // mayAsk checks members only. This server-only kind checks the same structural
  // HOST_REPOS requirement from stored facts, including in the background worker.
  forMachine: async (request, { machineId, store }) => {
    const machine = await store.machines.getMachine(machineId)
    // Unknown machines are left to the route, which answers machine-offline.
    if (machine) {
      const rejection = structuralEligibility(
        {
          id: machine.id,
          revokedAt: machine.revokedAt,
          serviceAssignment: machine.serviceAssignment,
          online: false,
        },
        HOST_REPOS,
      )
      if (rejection) {
        throw new MachineQueryRefused(
          'forbidden',
          machineRejectionMessage(machine.name, rejection, 'scan for repositories'),
        )
      }
    }
    return request
  },
})

/** Refusals are values: each caller keeps its own fallback or failed outcome. */
export async function scanCheckouts(
  queries: Pick<MachineQueryService, 'ask'>,
  machineId: MachineId,
  request: QueryRequest<typeof kind>,
  options?: AskOptions,
): Promise<CheckoutScanResult> {
  try {
    return await queries.ask(kind, machineId, request, options)
  } catch (error) {
    if (!(error instanceof MachineQueryRefused)) throw error
    return {
      reason: error.reason,
      message: error.reason === 'timeout' ? 'repos scan timed out' : error.message,
    }
  }
}
