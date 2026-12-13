/**
 * A MACHINE OF A SUSPENDED OR DELETED WORKSPACE PROVES ITSELF BEFORE IT IS TOLD (POD-8491).
 *
 * No host loads a suspended workspace, so no live composition can run its machines' handshake.
 * A machine link to one is still admitted at upgrade, as to any workspace, and its handshake
 * runs as far as the key proof: the same challenge and the same signature check
 * (`prepareDaemonFrame`), verify-only, over this authenticator. It reads the machine's one row
 * (`proveMachineHello`, one statement) and writes nothing. A proven machine is then closed with
 * 4451 `workspace_suspended` (deleted: 4410), so its daemon learns it authentically and keeps
 * its binding; anything else gets the refusal an unknown machine gets, so a stranger learns
 * nothing about the workspace's state. A pairing code is never redeemed here.
 */

import type { MachineId } from '@podium/model'
import { HELLO_DENIED_REASON } from '../modules/machines/enrollment'
import type { MachineAuthenticator } from './machine-directory'

/** A hello's proof: its key's signature over the transcript, or its token. */
export type MachineHelloProof =
  | { readonly token: string }
  | { readonly transcript: string; readonly signature: string }

export interface SuspendedMachineProofOptions {
  /** This installation's id: the challenge names it, as the live handshake's does. */
  readonly installationId: string | undefined
  /** The machine's row proves the hello (one statement): its name, or undefined. */
  readonly prove: (
    machineId: MachineId,
    proof: MachineHelloProof,
  ) => Promise<{ readonly name: string | null } | undefined>
}

/** The authenticator of a suspended workspace's machine links: proves, never enrolls. */
export function suspendedMachineAuthenticator(
  options: SuspendedMachineProofOptions,
): MachineAuthenticator {
  return {
    ...(options.installationId === undefined ? {} : { installationId: options.installationId }),
    async authenticateDaemon(frame) {
      if (frame.type !== 'hello') return { ok: false, reason: HELLO_DENIED_REASON }
      const proof: MachineHelloProof = frame.keyProof
        ? { transcript: frame.keyProof.transcript, signature: frame.keyProof.signature }
        : { token: frame.token ?? '' }
      const proven = await options.prove(frame.machineId, proof)
      if (proven === undefined) return { ok: false, reason: HELLO_DENIED_REASON }
      return { ok: true, machineId: frame.machineId, name: proven.name ?? frame.hostname }
    },
  }
}
