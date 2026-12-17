/** Explicit payload repair through the coordinator's ordinary update-grant path. */
import { asMachineId, type MachineId } from '@podium/model'
import { stateDir } from '@podium/runtime/config'
import { readMachineState } from '@podium/runtime/local-machine'
import { operatorIssueClient } from './operator-client'

interface RepairClient {
  updates: {
    repairPayload: {
      mutate(input?: { id?: MachineId }): Promise<{
        outcome: { result: string; version?: string }
      }>
    }
  }
}

/**
 * A paired daemon's identity is coordinator-owned and already durable in machine.json.
 * Repair must name that identity; reading must not mint a new identity.
 */
export function readPairedMachineId(at: string = stateDir()): MachineId {
  let value: unknown
  try {
    value = readMachineState(at)
  } catch (error) {
    throw new Error(`cannot read paired machine identity: ${(error as Error).message}`)
  }
  const id = (value as { machineId?: unknown } | undefined)?.machineId
  if (typeof id !== 'string' || id.trim() === '') {
    throw new Error('paired machine identity is missing from machine.json')
  }
  return asMachineId(id)
}

export async function runPayloadRepair(options: {
  serverUrl: string
  pairedDaemon: boolean
  client?: RepairClient
  stateDir?: string
}): Promise<void> {
  // The same server and credential every other verb uses (POD-9037): on a paired
  // daemon that is the server `serverUrl` names, with the sign-in kept for it.
  const client = options.client ?? (operatorIssueClient() as unknown as RepairClient)
  const machineId = options.pairedDaemon ? readPairedMachineId(options.stateDir) : undefined
  const result = await client.updates.repairPayload.mutate(
    machineId === undefined ? undefined : { id: machineId },
  )
  const version = result.outcome.version ? ` ${result.outcome.version}` : ''
  console.log(
    result.outcome.result === 'in-flight'
      ? 'podium payload repair: an update is already in flight'
      : `podium payload repair: grant issued${version}; restart follows verification`,
  )
}
