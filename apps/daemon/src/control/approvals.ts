import type { ApprovalOp } from '@podium/protocol'

/**
 * Approval broker (#410): an operator-APPROVED management op runs by spawning the podium
 * binary, as a machine command (`machine-commands/machine-operations.ts`, POD-8076). The op
 * catalog is closed (ApprovalOp) and each op maps to a FIXED argv — nothing agent-controlled
 * reaches the command line except the validated, UI-displayed op params.
 */

/** Closed op → argv map. */
export function approvalArgv(op: ApprovalOp): string[] {
  switch (op.kind) {
    case 'update':
      return ['update']
    case 'channel':
      return ['channel', op.target]
    case 'stop':
      return ['stop']
    case 'set-server':
      return ['set-server', op.target]
    case 'workflow-publish':
    case 'workflow-set-default':
    case 'automation-schedule':
      throw new Error(`${op.kind} is a server-owned approval operation`)
  }
}

/** The binary to spawn: an installed daemon IS the podium binary; a source/dev
 *  daemon (bun) falls back to `podium` on PATH. */
export function podiumBin(): string {
  const installed = !!process.env.PODIUM_HOME || /(?:^|[\\/])podium$/.test(process.execPath)
  return installed ? process.execPath : 'podium'
}
