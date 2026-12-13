/**
 * The existing shell upload route asks for `upload.place`, then waits on its database record
 * for at most 35 s. This adapter holds no daemon request, session object or effect runner.
 * Its caller supplies the sync entry point; only that submit leaves a plain command scope.
 */
import { asMutationId, mintDeviceId } from '@podium/model'
import { withMachine } from '@podium/protocol/command-status'
import type { Refusal } from '@podium/protocol/daemon'
import { isMachineCommandEnded, UploadPlaceCommandResult } from '@podium/protocol/daemon'
import type { CommandPrincipal } from '../../command-principal'
import { asSyncCommand, asSystemWrite } from '../../plain-command-scope'
import { LimitsUnavailable, PlanLimitReached } from '../../plan-limits'
import type { SessionStore } from '../../store'
import type { EffectRow } from '../../store/effects'
import { awaitEffectSettled } from '../effects/await'
import { localRefreshOf } from '../local-refresh'
import { abandonMachineCommand, commandIdOfEffect, getMachineCommand } from '../machine-commands'
import type { DetailedSubmit, SyncWriteEntry } from '../sync-write/entry'
import { type ShellImageUploadInput, UPLOAD_PLACE_KIND, uploadPlaceTarget } from './upload-command'

export const UPLOAD_PLACE_WAIT_MS = 35_000
export type ShellImageUploadAnswer = { path: string } | { refusal: Refusal }
export type ShellImageUploadPort = (input: ShellImageUploadInput) => Promise<ShellImageUploadAnswer>

const refused = (detail: string): ShellImageUploadAnswer => ({
  refusal: { reason: 'unsupported', detail },
})

/** At the wait bound, inspect the stored hand-over fact and free a lost command's partition. */
export async function shellImageUploadAnswer(
  store: SessionStore,
  id: string,
  record: EffectRow | undefined,
): Promise<ShellImageUploadAnswer> {
  return await asSystemWrite(
    async () =>
      await store.transact(async () => {
        const command = await getMachineCommand(store, commandIdOfEffect(id))
        const current = (await store.effects.get(id)) ?? record
        if (current?.status === 'succeeded') {
          const result = UploadPlaceCommandResult.safeParse(current.result)
          if (result.success) return result.data
          return refused('The machine did not confirm an image path; the image was not uploaded.')
        }
        if (command === undefined)
          return refused('The image was not recorded; try attaching it again.')
        if (!command.handedOver && (command.state === 'waiting' || command.state === 'expired')) {
          const machine = await store.machines.getMachine(command.machineId)
          return refused(
            `${machine?.name ?? command.machineId} is offline; the image was not uploaded`,
          )
        }
        if (command.handedOver && !isMachineCommandEnded(command.state)) {
          // The request bound is a server-owned end, not a second caller-input write.
          // A late report cannot reopen this end; every staged file is removed by the mechanism.
          await abandonMachineCommand(store, command.id, 'not-uploaded')
          return refused('The image was not uploaded. Try attaching it again.')
        }
        const machine = await store.machines.getMachine(command.machineId)
        return refused(
          withMachine(
            current?.error?.message ?? 'The image was not uploaded. Try attaching it again.',
            machine?.name ?? command.machineId,
          ),
        )
      }),
  )
}

/** A shell's image, placed on its machine by a machine command the request waits on. */
export interface ShellImageUploads {
  place(principal: CommandPrincipal, input: ShellImageUploadInput): Promise<ShellImageUploadAnswer>
}

export function shellImageUploads(deps: {
  readonly store: SessionStore
  readonly submit: (
    principal: CommandPrincipal,
    input: Parameters<SyncWriteEntry['submitDetailed']>[0],
  ) => Promise<DetailedSubmit>
  readonly waitMs?: number
}): ShellImageUploads {
  return {
    place: async (principal, input) => {
      const target = await uploadPlaceTarget(deps.store, input)
      if ('message' in target || !('id' in target))
        return refused(
          'message' in target && target.message
            ? target.message
            : 'The image could not be uploaded.',
        )
      const id = mintDeviceId('eff_')
      const { reply, cause } = await asSyncCommand(
        async () =>
          await deps.submit(principal, {
            mutationId: asMutationId(mintDeviceId('mut_')),
            command: 'effects.create',
            version: 1,
            input: { id, kind: UPLOAD_PLACE_KIND, target, input },
          }),
      )
      if (reply.outcome !== 'applied') {
        if (cause instanceof PlanLimitReached || cause instanceof LimitsUnavailable) throw cause
        return refused(
          'message' in reply.refusal && reply.refusal.message
            ? reply.refusal.message
            : 'The image could not be uploaded.',
        )
      }
      const row = await awaitEffectSettled(
        { repo: deps.store.effects, localRefresh: localRefreshOf(deps.store) },
        id,
        deps.waitMs ?? UPLOAD_PLACE_WAIT_MS,
      )
      return await shellImageUploadAnswer(deps.store, id, row)
    },
  }
}
