/**
 * WHAT A MOVE KNOWS OF ONE MACHINE (POD-9201), from its row and its daemon's link here.
 *
 * `online` is the DAEMON's link and nothing else: a move drives both machines through their
 * daemons. A machine also counts as online in the machine list by its update supervisor's link,
 * which after a restart of the server is back earlier, so that is no answer here. Nor is the
 * daemon's readiness: it is about its sessions, and stays pending while a machine runs a newer
 * version than its server.
 *
 * The facts a move reads after that (version, capabilities, the kind of link) are saved before a
 * daemon's link counts as up, so once `online` holds they are this daemon's own.
 */

import type { MachineWire } from '@podium/model'
import { SERVER_MOVE_VAULT_KEY_CAPABILITY, wireSchemaDigest } from '@podium/protocol'
import type { MachineTargetState } from './machine-target'

export function machineMoveState(
  machine: MachineWire | undefined,
  daemonLinked: boolean,
): MachineTargetState {
  return {
    exists: machine !== undefined && !machine.revokedAt,
    ...(machine ? { name: machine.name } : {}),
    // Its role, not its link: a machine that has a daemon and is away has one all the same.
    runsDaemon: machine?.serviceAssignment?.agentExecution === true,
    online: daemonLinked,
    capable:
      machine?.wireSchemaDigest === wireSchemaDigest() &&
      machine.serverMoveEligibility?.eligible === true,
    vaultKeyHandover: machine?.deliveryCaps?.includes(SERVER_MOVE_VAULT_KEY_CAPABILITY) === true,
  }
}

/** The one answer for a machine that is only on its way back. */
export const notConnectedYet = (name: string): string =>
  `the machine ${name} is not connected yet. Nothing was moved; try again in a moment.`
