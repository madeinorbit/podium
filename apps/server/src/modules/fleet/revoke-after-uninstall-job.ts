/**
 * THE MACHINE LEAVES THE WORKSPACE AFTER ITS UNINSTALL: THE HANDLER (POD-8116).
 *
 * A `machine.uninstall` command succeeded: the machine has undone Podium's edits and scheduled
 * its own removal. This background job revokes the machine, in ONE transaction with the job's
 * finish, database only: its grant edges go, its row is marked revoked, its other machine
 * commands end `machine-deleted` (`endCommandsOfDeletedMachine`), and the settings audit records
 * the member who asked, as the old route did (`actorKind: 'user'`, the record's actor and the
 * command's `onBehalfOf`, read from the rows by the command id).
 *
 * The write goes through the store's machine record compare, so the revoked machine reaches the
 * change log in the same transaction. The machine process learns of it from that row: its local
 * refresh of the machine records retires the machine's connections and closes the daemon's link
 * (`MachinesService.applyMachineWrite`). Nothing here reads a link or emits on a bus.
 *
 * SAFE TO REPEAT: a machine already revoked, or gone, is success. A command row that is not a
 * succeeded uninstall of this machine is a broken invariant: nothing is revoked, and it is logged.
 */
import { createLogger } from '@podium/logger'
import { asMachineId } from '@podium/model'
import type { SessionStore } from '../../store'
import { type JobKinds, jobKinds } from '../jobs/kinds'
import { effectIdOfCommand, endCommandsOfDeletedMachine } from '../machine-commands'
import { type RevokeAttribution, type RevokeOutcome, revokeMachineRows } from '../machines/revoke'
import {
  MACHINE_REVOKE_AFTER_UNINSTALL,
  type RevokeAfterUninstallPayload,
} from './revoke-after-uninstall-refs'
import { MACHINE_UNINSTALL_KIND } from './uninstall-command'

export {
  MACHINE_REVOKE_AFTER_UNINSTALL,
  RevokeAfterUninstallPayload,
  scheduleRevokeAfterUninstall,
} from './revoke-after-uninstall-refs'

const log = createLogger('server:fleet')

/** Who the audit names: the person who asked, else the system. */
async function attributionOf(
  store: SessionStore,
  commandId: string,
  onBehalfOf: string | null,
): Promise<RevokeAttribution> {
  const effectId = effectIdOfCommand(commandId)
  const record = effectId === undefined ? undefined : await store.effects.get(effectId)
  const asker = onBehalfOf ?? record?.createdBy ?? null
  const actor = record?.actor ?? asker
  if (actor === null) {
    return { actorKind: 'system', actorId: 'system:machine-uninstall', onBehalfOf: null }
  }
  return { actorKind: 'user', actorId: actor, onBehalfOf: asker }
}

export type RevokeAfterUninstallOutcome = RevokeOutcome | 'not-an-uninstall'

/** Revoke the machine of `payload`, in the current transaction (the job's finish). */
export async function revokeAfterUninstall(
  store: SessionStore,
  payload: RevokeAfterUninstallPayload,
  now: () => number = Date.now,
): Promise<RevokeAfterUninstallOutcome> {
  const machineId = asMachineId(payload.machineId)
  const command = await store.machineCommands.get(payload.commandId)
  if (
    command !== undefined &&
    (command.kind !== MACHINE_UNINSTALL_KIND ||
      command.machineId !== machineId ||
      command.state !== 'succeeded')
  ) {
    log.error('machine revoke after uninstall: the command is not a succeeded uninstall', {
      commandId: payload.commandId,
      machineId,
      kind: command.kind,
      state: command.state,
    })
    return 'not-an-uninstall'
  }
  const attribution = await attributionOf(store, payload.commandId, command?.onBehalfOf ?? null)
  return await store.grants.machineRecordWrites.compare(
    async () =>
      await revokeMachineRows(store, machineId, {
        attribution,
        onRevoked: async (id) => await endCommandsOfDeletedMachine(store, id, now()),
        now: () => new Date(now()).toISOString(),
      }),
  )
}

/** Declare the kind with `registry`; tests pass their own registry and clock. */
export function defineRevokeAfterUninstallJob(
  registry: JobKinds = jobKinds,
  now: () => number = Date.now,
) {
  return registry.define({
    ...MACHINE_REVOKE_AFTER_UNINSTALL,
    maxItems: 1,
    run: async (ctx) => {
      const store = ctx.store
      if (store === undefined) throw new Error(`${ctx.kind} is a workspace's job`)
      return await ctx.commit(
        async () => await revokeAfterUninstall(store, ctx.payload, now),
        'done',
      )
    },
  })
}

export const REVOKE_AFTER_UNINSTALL_JOB = defineRevokeAfterUninstallJob()
