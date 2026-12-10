/**
 * REVOKING A MACHINE, AS ROWS (POD-8116).
 *
 * The one transaction that removes a machine from the workspace: its grant edges go, its row is
 * marked revoked, the caller's hook ends what hangs on the machine (its machine commands), and the
 * settings audit records who did it. Database only, so it runs in any process: the machines
 * service of a serving process (`MachinesService.revokeMachine`, inside its machine record
 * compare) and the background worker's revoke after an uninstall
 * (`fleet/revoke-after-uninstall-job.ts`).
 *
 * The process that holds the machine's link learns of it from the rows: its local refresh of the
 * machine records reads the revoked row and retires the machine's connections
 * (`MachinesService.applyMachineWrite`), whichever process wrote it.
 *
 * SAFE TO REPEAT: a machine already revoked, or gone, changes nothing and is answered as such.
 */
import type { MachineId } from '@podium/model'
import type { SessionStore } from '../../store'
import type { SettingsAuditRow } from '../../store/settings-audit'

export type RevokeAttribution = Pick<SettingsAuditRow, 'actorKind' | 'actorId' | 'onBehalfOf'>

export type RevokeOutcome = 'revoked' | 'already-revoked' | 'absent'

export async function revokeMachineRows(
  store: SessionStore,
  id: MachineId,
  opts: {
    readonly attribution: RevokeAttribution
    /** In the revoking transaction, after the row is marked: what ends with the machine. */
    readonly onRevoked?: (id: MachineId) => Promise<void>
    readonly now?: () => string
  },
): Promise<RevokeOutcome> {
  return await store.transact(async (): Promise<RevokeOutcome> => {
    const row = await store.machines.getMachine(id)
    if (!row) return 'absent'
    if (row.revokedAt) return 'already-revoked'
    await store.grants.removeAllForResource('machine', id, true)
    await store.machines.revokeMachine(id)
    await opts.onRevoked?.(id)
    await store.settingsAudit.append({
      command: 'machines.revoke',
      outcome: 'applied',
      ...opts.attribution,
      detail: { machineId: id },
      redactedPaths: [],
      createdAt: (opts.now ?? (() => new Date().toISOString()))(),
    })
    return 'revoked'
  })
}
